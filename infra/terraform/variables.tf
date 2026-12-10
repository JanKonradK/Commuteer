variable "aws_region" {
  description = "AWS region. Must be the AWS project's selected Region (eu-north-1, Stockholm)."
  type        = string
  default     = "eu-north-1"
}

variable "project" {
  description = "Name prefix for every resource."
  type        = string
  default     = "commuteer"
}

variable "alert_email" {
  description = "Email address for alarms and budget warnings. AWS sends a confirmation link first."
  type        = string
}

variable "monthly_budget_usd" {
  description = "Monthly AWS spend that triggers a budget email (at 80% actual and 100% forecast)."
  type        = number
  default     = 10
}

variable "log_retention_days" {
  description = "How long Lambda logs are kept."
  type        = number
  default     = 30
}

variable "bus_live_reserved_concurrency" {
  description = <<-EOT
    Reserved concurrency for the public bus_live function (#102). null = none. Before setting
    10, run `aws lambda get-account-settings --region eu-north-1` and check that
    ConcurrentExecutions - already reserved - 10 >= 100 (AWS keeps 100 unreserved).
  EOT
  type        = number
  default     = null

  validation {
    condition     = var.bus_live_reserved_concurrency == null ? true : var.bus_live_reserved_concurrency >= 1
    error_message = "Use null for no reservation; 0 would disable bus_live completely."
  }
}

variable "bus_live_invocations_alarm" {
  description = "bus_live invocations per 5 minutes above which an abuse/cost alarm fires (#102)."
  type        = number
  default     = 2000
}

variable "enable_budget_alarm" {
  description = <<-EOT
    Create the expected-cost AWS Budgets alert (#102). Off until `aws freetier
    get-account-plan-state` confirms the project's plan supports AWS Budgets.
  EOT
  type        = bool
  default     = false
}

variable "expected_monthly_cost_usd" {
  description = "Expected monthly spend (docs/ops.md); the optional budget alerts at 80% of it."
  type        = number
  default     = 3
}

variable "github_repository" {
  description = "owner/name of the GitHub repo whose pack workflow may publish app data (#095). null = no role."
  type        = string
  default     = null
}

variable "github_oidc_provider_arn" {
  description = <<-EOT
    ARN of an existing token.actions.githubusercontent.com OIDC provider in this project.
    null = create one (a project can only have one per URL).
  EOT
  type        = string
  default     = null
}

variable "github_environment" {
  description = "GitHub environment (with required reviewers) the pack workflow must run in to assume the role."
  type        = string
  default     = "production-data"
}
