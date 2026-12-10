# #095: the weekly pack workflow (.github/workflows/pack.yml) publishes the bus timetable
# pack + shapes into the app data bundle. GitHub Actions gets short-lived credentials
# through OIDC, so no long-lived AWS keys live in GitHub. IAM is global; nothing here is
# created outside the selected Region.
#
# Off by default: set github_repository = "owner/name" to create it. If the project already
# has a token.actions.githubusercontent.com provider (only one per URL is allowed), pass its
# ARN as github_oidc_provider_arn instead of letting this create a second one.

locals {
  github_oidc_enabled = var.github_repository != null
  create_github_oidc  = local.github_oidc_enabled && var.github_oidc_provider_arn == null
  github_oidc_arn = (
    local.create_github_oidc
    ? one(aws_iam_openid_connect_provider.github[*].arn)
    : var.github_oidc_provider_arn
  )
}

resource "aws_iam_openid_connect_provider" "github" {
  count = local.create_github_oidc ? 1 : 0

  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
  # No thumbprint_list: AWS verifies GitHub's certificate through its own trusted CAs.
}

data "aws_iam_policy_document" "github_pack_assume" {
  count = local.github_oidc_enabled ? 1 : 0

  statement {
    actions = ["sts:AssumeRoleWithWebIdentity"]
    principals {
      type        = "Federated"
      identifiers = [local.github_oidc_arn]
    }
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:aud"
      values   = ["sts.amazonaws.com"]
    }
    # Only jobs running in the approval-gated environment of this one repo. Branches, forks
    # and pull requests (different `sub`) cannot assume the role.
    condition {
      test     = "StringEquals"
      variable = "token.actions.githubusercontent.com:sub"
      values   = ["repo:${var.github_repository}:environment:${var.github_environment}"]
    }
  }
}

resource "aws_iam_role" "github_pack" {
  count = local.github_oidc_enabled ? 1 : 0

  name                 = "${var.project}-github-pack"
  description          = "GitHub Actions pack workflow: publish the bus pack + shapes app data"
  assume_role_policy   = data.aws_iam_policy_document.github_pack_assume[0].json
  max_session_duration = 3600
}

data "aws_iam_policy_document" "github_pack" {
  statement {
    sid     = "PublishAppData"
    actions = ["s3:PutObject", "s3:GetObject"]
    # gold/app-data/* already covers staging/; listed explicitly so dry runs are visible here.
    # No ListBucket or DeleteObject: the workflow can add versions, never remove them.
    resources = [
      "${aws_s3_bucket.data.arn}/gold/app-data/*",
      "${aws_s3_bucket.data.arn}/gold/app-data/staging/*",
    ]
  }
}

resource "aws_iam_role_policy" "github_pack" {
  count = local.github_oidc_enabled ? 1 : 0

  role   = aws_iam_role.github_pack[0].id
  policy = data.aws_iam_policy_document.github_pack.json
}

output "github_pack_role_arn" {
  description = "Set as the AWS_PACK_ROLE_ARN variable of the production-data GitHub environment (DATA_BUCKET = the data_bucket output)."
  value       = one(aws_iam_role.github_pack[*].arn)
}
