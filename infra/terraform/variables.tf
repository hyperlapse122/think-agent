variable "account_id" {
  type      = string
  sensitive = true
}

variable "anthropic_api_key" {
  type      = string
  sensitive = true

  validation {
    condition     = var.anthropic_api_key != ""
    error_message = "anthropic_api_key is empty."
  }
}

variable "exa_api_key" {
  type      = string
  sensitive = true

  validation {
    condition     = var.exa_api_key != ""
    error_message = "exa_api_key is empty."
  }
}

variable "elevenlabs_api_key" {
  description = "Optional key for voice messages."
  type        = string
  sensitive   = true
  default     = ""
  nullable    = false
}

variable "telegram_bot_token" {
  type      = string
  sensitive = true

  validation {
    condition     = var.telegram_bot_token != ""
    error_message = "telegram_bot_token is empty."
  }
}

variable "telegram_owner_id" {
  type      = string
  sensitive = true

  validation {
    condition     = var.telegram_owner_id != ""
    error_message = "telegram_owner_id is empty."
  }
}

variable "owner_event_secret" {
  description = "Optional secret for the owner event webhook."
  type        = string
  sensitive   = true
  default     = ""
  nullable    = false
}

variable "owner_client_secret" {
  description = "Optional secret for the owner's own chat client."
  type        = string
  sensitive   = true
  default     = ""
  nullable    = false
}

variable "mcp_oauth_clients" {
  description = "Optional OAuth clients that the owner registered for MCP servers, as JSON by issuer."
  type        = string
  sensitive   = true
  default     = ""
  nullable    = false

  validation {
    condition     = var.mcp_oauth_clients == "" || can(keys(jsondecode(var.mcp_oauth_clients)))
    error_message = "mcp_oauth_clients must be empty or a JSON object."
  }
}

variable "github_issues_token" {
  description = "Optional token for filing capability issues in hyperlapse122/think-agent."
  type        = string
  sensitive   = true
  default     = ""
  nullable    = false
}
