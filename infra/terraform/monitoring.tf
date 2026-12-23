resource "aws_sns_topic" "alerts" {
  name = "${var.project}-alerts"
}

resource "aws_sns_topic_subscription" "email" {
  topic_arn = aws_sns_topic.alerts.arn
  protocol  = "email"
  endpoint  = var.alert_email
}

# Only `poller_silent` also mails when it is over: the rest would double the mail for nothing.
locals {
  alarm_actions = [aws_sns_topic.alerts.arn]
  poller_name   = aws_lambda_function.collector["poller"].function_name
}

# The poller stopped running at all (schedule disabled, deploy broke it, account issue).
resource "aws_cloudwatch_metric_alarm" "poller_silent" {
  alarm_name          = "${var.project}-poller-silent"
  alarm_description   = "No poller invocations for 10 minutes: data collection has stopped."
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = local.poller_name }
  statistic           = "Sum"
  period              = 600
  evaluation_periods  = 1
  comparison_operator = "LessThanThreshold"
  threshold           = 1
  treat_missing_data  = "breaching"
  alarm_actions       = local.alarm_actions
  ok_actions          = local.alarm_actions
}

# Every source failed in several windows (the function raises in that case).
resource "aws_cloudwatch_metric_alarm" "poller_errors" {
  alarm_name          = "${var.project}-poller-errors"
  alarm_description   = "The poller failed completely in 3+ windows within 10 minutes."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = local.poller_name }
  statistic           = "Sum"
  period              = 600
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 3
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}

# One feed keeps failing while others work (e.g. NTA key expired, Irish Rail down).
resource "aws_cloudwatch_log_metric_filter" "poll_errors" {
  name           = "${var.project}-poll-errors"
  log_group_name = aws_cloudwatch_log_group.collector["poller"].name
  pattern        = "{ $.event = \"poll_error\" }"

  metric_transformation {
    name          = "PollErrors"
    namespace     = var.project
    value         = "1"
    default_value = "0"
  }
}

resource "aws_cloudwatch_metric_alarm" "feed_failing" {
  alarm_name          = "${var.project}-feed-failing"
  alarm_description   = "A realtime feed has kept failing for 30 minutes."
  namespace           = var.project
  metric_name         = "PollErrors"
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 2
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 10
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}

resource "aws_cloudwatch_metric_alarm" "nightly_job_failed" {
  for_each = toset(["rail_movements", "gtfs_snapshot", "bus_history", "app_data", "app_timetable"])

  alarm_name          = "${var.project}-${each.key}-failed"
  alarm_description   = "The ${each.key} job failed (after retries)."
  namespace           = "AWS/Lambda"
  metric_name         = "Errors"
  dimensions          = { FunctionName = aws_lambda_function.collector[each.key].function_name }
  statistic           = "Sum"
  period              = 86400
  evaluation_periods  = 1
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}

resource "aws_budgets_budget" "monthly" {
  name         = "${var.project}-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.monthly_budget_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 100
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}

# --- #102: bound the cost of the public bus_live URL -----------------------------------------

# Normal use is a few phones polling every ~15-30 s while a bus view is open; 2,000 calls in
# 5 minutes (~6.7/s sustained) means abuse or a client stuck in a loop.
resource "aws_cloudwatch_metric_alarm" "bus_live_invocations" {
  alarm_name          = "${var.project}-bus-live-invocations"
  alarm_description   = "bus_live got more than ${var.bus_live_invocations_alarm} calls in 5 minutes: possible abuse or a runaway client (cost)."
  namespace           = "AWS/Lambda"
  metric_name         = "Invocations"
  dimensions          = { FunctionName = aws_lambda_function.bus_live.function_name }
  statistic           = "Sum"
  period              = 300
  evaluation_periods  = 1
  comparison_operator = "GreaterThanThreshold"
  threshold           = var.bus_live_invocations_alarm
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}

# Requests turned away (429): the reserved concurrency cap, or the project-wide limit (10), was
# hit. A burst is harmless, as the app asks again, so only an hour of it is worth an email.
resource "aws_cloudwatch_metric_alarm" "bus_live_throttles" {
  alarm_name          = "${var.project}-bus-live-throttles"
  alarm_description   = "bus_live has been turning requests away for an hour: phones show no live buses. Check traffic and the concurrency settings (docs/ops.md)."
  namespace           = "AWS/Lambda"
  metric_name         = "Throttles"
  dimensions          = { FunctionName = aws_lambda_function.bus_live.function_name }
  statistic           = "Sum"
  period              = 900
  evaluation_periods  = 4
  comparison_operator = "GreaterThanThreshold"
  threshold           = 20
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.alarm_actions
}

# A tighter budget than `monthly` above, sized to the expected cost in docs/ops.md, so drift
# is noticed long before the spend limit could pause the project. Optional because AWS
# Budgets availability depends on the project's plan.
resource "aws_budgets_budget" "expected" {
  count = var.enable_budget_alarm ? 1 : 0

  name         = "${var.project}-expected-monthly"
  budget_type  = "COST"
  limit_amount = tostring(var.expected_monthly_cost_usd)
  limit_unit   = "USD"
  time_unit    = "MONTHLY"

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "ACTUAL"
    subscriber_email_addresses = [var.alert_email]
  }

  notification {
    comparison_operator        = "GREATER_THAN"
    threshold                  = 80
    threshold_type             = "PERCENTAGE"
    notification_type          = "FORECASTED"
    subscriber_email_addresses = [var.alert_email]
  }
}
