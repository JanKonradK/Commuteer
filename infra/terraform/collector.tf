locals {
  # Each collector job: handler, how often it runs, and how much it needs.
  functions = {
    poller = {
      handler     = "commuteer.collector.handlers.poll"
      schedule    = "rate(1 minute)"
      timeout     = 75
      memory      = 256
      ephemeral   = 512
      description = "Polls realtime feeds within a 1-minute window: trains every 30 s, buses every 60 s"
    }
    rail_movements = {
      handler     = "commuteer.collector.handlers.rail_movements"
      schedule    = "cron(30 2 * * ? *)"
      timeout     = 900
      memory      = 256
      ephemeral   = 512
      description = "Nightly: stop-by-stop actual times for every train that ran yesterday"
    }
    bus_history = {
      handler     = "commuteer.collector.handlers.bus_history"
      schedule    = "cron(0 6 * * ? *)" # after gtfs_snapshot: trip IDs can change overnight
      timeout     = 900
      memory      = 3008 # a day of GPS fixes for every bus in Ireland
      ephemeral   = 2048 # national timetable zip (~200 MB)
      description = "Nightly: actual bus stop times from GPS + scored live predictions"
    }
    app_timetable = {
      handler     = "commuteer.collector.handlers.app_timetable"
      schedule    = "cron(30 5 * * ? *)" # after gtfs_snapshot, clear of app_data's manifest write
      timeout     = 900
      memory      = 3008
      ephemeral   = 2048 # national timetable zip (~200 MB)
      description = "Daily: bus and train timetable for the app (trip IDs change every few days)"
    }
    app_data = {
      handler     = "commuteer.collector.handlers.app_data"
      schedule    = "cron(0 7 * * ? *)" # after bus_history
      timeout     = 900
      memory      = 3008 # four weeks of segment times
      ephemeral   = 512
      description = "Nightly: arrival ranges and segment times for the app, from the last 28 days"
    }
    gtfs_snapshot = {
      handler     = "commuteer.collector.handlers.gtfs_snapshot"
      schedule    = "cron(0 5 * * ? *)"
      timeout     = 600
      memory      = 512
      ephemeral   = 1024 # the national timetable zip is ~200 MB
      description = "Daily: store the national GTFS timetable if it changed"
    }
  }
}

data "archive_file" "collector" {
  type        = "zip"
  source_dir  = "${path.module}/../../src"
  output_path = "${path.module}/build/collector.zip"
  excludes    = ["**/__pycache__/**", "**/*.pyc"]
}

# --- IAM: what the functions may do ---------------------------------------------------------

data "aws_iam_policy_document" "lambda_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "collector" {
  name               = "${var.project}-collector"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume.json
}

data "aws_iam_policy_document" "collector" {
  statement {
    sid     = "WriteRawData"
    actions = ["s3:PutObject", "s3:GetObject"]
    resources = [
      "${aws_s3_bucket.data.arn}/bronze/*",
      "${aws_s3_bucket.data.arn}/latest/*", # newest snapshot of each feed, read by bus_live
      "${aws_s3_bucket.data.arn}/silver/*", # derived tables (bus history)
    ]
  }
  statement {
    # #086: the nightly bus_history job republishes bands + segments into the versioned app
    # data bundle and merges them into gold/app-data/manifest.json. The role is shared by all
    # collector functions (and bus_live, which serves the bundle), so this is the narrowest
    # prefix that works; no new function or schedule is involved.
    sid       = "WriteAppData"
    actions   = ["s3:PutObject", "s3:GetObject"]
    resources = ["${aws_s3_bucket.data.arn}/gold/app-data/*"]
  }
  statement {
    sid       = "ListRawData"
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.data.arn]
  }
  statement {
    sid       = "ReadApiKey"
    actions   = ["ssm:GetParameter"]
    resources = [aws_ssm_parameter.nta_api_key.arn]
  }
  statement {
    sid     = "WriteLogs"
    actions = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = concat(
      [for lg in aws_cloudwatch_log_group.collector : "${lg.arn}:*"],
      ["${aws_cloudwatch_log_group.bus_live.arn}:*"],
    )
  }
}

resource "aws_iam_role_policy" "collector" {
  role   = aws_iam_role.collector.id
  policy = data.aws_iam_policy_document.collector.json
}

# --- Functions ------------------------------------------------------------------------------

resource "aws_cloudwatch_log_group" "collector" {
  for_each          = local.functions
  name              = "/aws/lambda/${var.project}-${each.key}"
  retention_in_days = var.log_retention_days
}

resource "aws_lambda_function" "collector" {
  for_each = local.functions

  function_name    = "${var.project}-${each.key}"
  description      = each.value.description
  role             = aws_iam_role.collector.arn
  runtime          = "python3.12"
  architectures    = ["arm64"] # Graviton: ~20% cheaper per second
  handler          = each.value.handler
  filename         = data.archive_file.collector.output_path
  source_code_hash = data.archive_file.collector.output_base64sha256
  timeout          = each.value.timeout
  memory_size      = each.value.memory

  ephemeral_storage {
    size = each.value.ephemeral
  }

  environment {
    variables = {
      DATA_BUCKET       = aws_s3_bucket.data.bucket
      NTA_API_KEY_PARAM = aws_ssm_parameter.nta_api_key.name
    }
  }

  depends_on = [aws_cloudwatch_log_group.collector, aws_iam_role_policy.collector]
}

# --- Schedules (EventBridge Scheduler, in Irish local time) ---------------------------------

data "aws_iam_policy_document" "scheduler_assume" {
  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }
    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }
  }
}

resource "aws_iam_role" "scheduler" {
  name               = "${var.project}-scheduler"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume.json
}

resource "aws_iam_role_policy" "scheduler" {
  role = aws_iam_role.scheduler.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = [for f in aws_lambda_function.collector : f.arn]
    }]
  })
}

resource "aws_scheduler_schedule" "collector" {
  for_each = local.functions

  name                         = "${var.project}-${each.key}"
  schedule_expression          = each.value.schedule
  schedule_expression_timezone = "Europe/Dublin"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.collector[each.key].arn
    role_arn = aws_iam_role.scheduler.arn

    retry_policy {
      # A retried poll would just be a stale duplicate; the nightly jobs are worth retrying.
      maximum_retry_attempts = each.key == "poller" ? 0 : 2
    }
  }
}
