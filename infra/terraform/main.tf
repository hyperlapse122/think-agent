# apps/agent/cloudflare.config.ts defines the Worker. `cf build` writes it here.
locals {
  worker_dir = "${path.module}/../../apps/agent/.cloudflare/output/v1/workers/default"
  bundle_dir = "${local.worker_dir}/bundle"
  config     = jsondecode(file("${local.worker_dir}/worker.config.json"))

  # A config key that isn't listed here would be ignored, so it fails the plan.
  unsupported_keys = concat(
    [for key in keys(local.config) : key if !contains(["name", "compatibilityDate", "compatibilityFlags", "observability", "workersDev", "previewUrls", "domains", "env", "exports", "manifest"], key)],
    [for key in keys(try(local.config.observability, {})) : "observability.${key}" if !contains(["enabled", "headSamplingRate", "logs", "traces"], key)],
    [for key in keys(try(local.config.observability.logs, {})) : "observability.logs.${key}" if !contains(["enabled", "headSamplingRate", "invocationLogs"], key)],
    [for key in keys(try(local.config.observability.traces, {})) : "observability.traces.${key}" if !contains(["enabled", "headSamplingRate"], key)],
    flatten([for name, export in local.config.exports : [for key in keys(export) : "exports.${name}.${key}" if !contains(["type", "storage", "state", "renamedTo", "transferredTo", "transferFrom"], key)]]),
  )

  secrets = {
    TELEGRAM_BOT_TOKEN      = var.telegram_bot_token
    TELEGRAM_OWNER_ID       = var.telegram_owner_id
    TELEGRAM_WEBHOOK_SECRET = random_password.telegram_webhook_secret.result
    OWNER_EVENT_SECRET      = var.owner_event_secret
    OWNER_CLIENT_SECRET     = var.owner_client_secret
    MCP_OAUTH_CLIENTS       = var.mcp_oauth_clients
    GITHUB_ISSUES_TOKEN     = var.github_issues_token
  }
  # A secret that is empty gets no binding, so what needs it stays off.
  unset_secrets = nonsensitive([for name in ["OWNER_EVENT_SECRET", "OWNER_CLIENT_SECRET", "MCP_OAUTH_CLIENTS", "GITHUB_ISSUES_TOKEN"] : name if local.secrets[name] == ""])
  binding_types = {
    ai            = "ai"
    browser       = "browser"
    text          = "plain_text"
    json          = "json"
    r2            = "r2_bucket"
    secret        = "secret_text"
    worker-loader = "worker_loader"
    worker        = "service"
  }
  # Each provider's API key, by the slug AI Gateway knows the provider by.
  provider_keys = {
    anthropic  = var.anthropic_api_key
    exa        = var.exa_api_key
    elevenlabs = var.elevenlabs_api_key
  }
  # The gateway gets no entry for an optional key that is empty.
  provider_slugs = nonsensitive(toset([for slug, key in local.provider_keys : slug if key != ""]))

  unsupported_env = [for name, entry in local.config.env : "${name} (${entry.type})" if !contains(keys(local.binding_types), entry.type)]
  missing_secrets = [for name, entry in local.config.env : name if entry.type == "secret" && !contains(keys(local.secrets), name)]
  bindings = [for name, entry in local.config.env : {
    name = name
    type = lookup(local.binding_types, entry.type, "inherit")
    text = entry.type == "secret" ? lookup(local.secrets, name, null) : entry.type == "text" ? try(tostring(entry.value), null) : null
    json = entry.type == "json" ? jsonencode(entry.value) : null
    # From the resource, so that the bucket exists before the Worker that uses it.
    bucket_name = entry.type == "r2" ? cloudflare_r2_bucket.agent[name].name : null
    service     = entry.type == "worker" ? entry.worker : null
    entrypoint  = entry.type == "worker" ? try(entry.exportName, null) : null
  } if !contains(local.unset_secrets, name)]

  # A partial manifest doesn't list the .js, .mjs and .map files of the bundle, which are modules too.
  module_types = merge(
    {
      for file in fileset(local.bundle_dir, "**") : file => endswith(file, ".map") ? "sourcemap" : "esm"
      if local.config.manifest.type == "partial" && (endswith(file, ".js") || endswith(file, ".mjs") || endswith(file, ".map"))
    },
    { for name, module in local.config.manifest.modules : name => module.type },
  )
  content_types = {
    esm       = "application/javascript+module"
    sourcemap = "application/source-map"
    wasm      = "application/wasm"
  }

  gateway_id  = local.config.env.AI_GATEWAY_ID.value
  store_id    = one(data.cloudflare_secrets_stores.account.result[*].id)
  domains     = try(local.config.domains, [])
  webhook_url = "https://${try(local.domains[0], trimprefix(cloudflare_worker.agent.subdomain.url, "https://"))}/messengers/telegram/webhook"
}

resource "cloudflare_worker" "agent" {
  account_id = var.account_id
  name       = local.config.name

  observability = {
    enabled            = try(local.config.observability.enabled, null)
    head_sampling_rate = try(local.config.observability.headSamplingRate, null)
    logs = try({
      enabled            = try(local.config.observability.logs.enabled, null)
      head_sampling_rate = try(local.config.observability.logs.headSamplingRate, null)
      invocation_logs    = try(local.config.observability.logs.invocationLogs, null)
    }, null)
    traces = try({
      enabled            = try(local.config.observability.traces.enabled, null)
      head_sampling_rate = try(local.config.observability.traces.headSamplingRate, null)
    }, null)
  }

  subdomain = {
    enabled          = local.config.workersDev
    previews_enabled = local.config.previewUrls
  }

  lifecycle {
    precondition {
      condition     = length(local.unsupported_keys) == 0
      error_message = "main.tf doesn't map these keys of cloudflare.config.ts: ${join(", ", local.unsupported_keys)}"
    }
  }
}

resource "cloudflare_r2_bucket" "agent" {
  for_each = { for name, entry in local.config.env : name => entry.name if entry.type == "r2" }

  account_id = var.account_id
  name       = each.value

  # SOUL.md has no other copy.
  lifecycle {
    prevent_destroy = true
  }
}

resource "cloudflare_worker_version" "agent" {
  account_id          = var.account_id
  worker_id           = cloudflare_worker.agent.id
  compatibility_date  = local.config.compatibilityDate
  compatibility_flags = local.config.compatibilityFlags
  main_module         = local.config.manifest.mainModule
  modules = [for name, type in local.module_types : {
    name         = name
    content_type = local.content_types[type]
    content_file = "${local.bundle_dir}/${name}"
  }]
  exports = {
    for name, export in local.config.exports : name => {
      type           = export.type
      storage        = try(export.storage, null)
      state          = try(export.state, "created")
      renamed_to     = try(export.renamedTo, null)
      transferred_to = try(export.transferredTo, null)
      transfer_from  = try(export.transferFrom, null)
    }
  }
  bindings = local.bindings

  # Cloudflare applies Durable Object class changes only when one request uploads and deploys.
  deploy = true

  lifecycle {
    precondition {
      condition     = length(local.unsupported_env) == 0
      error_message = "main.tf has no binding type for these env entries of cloudflare.config.ts: ${join(", ", local.unsupported_env)}"
    }
    precondition {
      condition     = length(local.missing_secrets) == 0
      error_message = "cloudflare.config.ts declares secrets that have no value in local.secrets: ${join(", ", local.missing_secrets)}"
    }
    precondition {
      condition     = contains(keys(local.module_types), local.config.manifest.mainModule)
      error_message = "The main module is missing from the bundle. Run `cf build` in apps/agent."
    }
  }
}

# The zone of the domain must be in the same account.
resource "cloudflare_workers_custom_domain" "agent" {
  for_each = toset(local.domains)

  account_id = var.account_id
  hostname   = each.value
  service    = cloudflare_worker.agent.name

  # The domain needs a deployed Worker behind it.
  depends_on = [cloudflare_worker_version.agent]
}

# An account has one Secrets Store.
data "cloudflare_secrets_stores" "account" {
  account_id = var.account_id
}

resource "cloudflare_ai_gateway" "agent" {
  account_id                 = var.account_id
  id                         = local.gateway_id
  authentication             = true
  byok_only                  = true
  collect_logs               = false
  cache_ttl                  = 0
  cache_invalidate_on_update = false
  rate_limiting_interval     = 0
  rate_limiting_limit        = 0
  store_id                   = local.store_id

  lifecycle {
    precondition {
      condition     = local.store_id != null
      error_message = "The account has no Secrets Store. Create one in the Cloudflare dashboard."
    }
  }
}

# The gateway reads its key by name, and the naming scheme differs between accounts.
# The provider doesn't expose the scheme, so a script asks the API.
data "external" "provider_secret" {
  for_each = local.provider_slugs

  program = ["bash", "${path.module}/../scripts/provider-secret-name.sh"]
  query = {
    account_id = var.account_id
    # Unknown until the gateway exists, which defers this read to the apply.
    gateway  = cloudflare_ai_gateway.agent.internal_id
    provider = each.key
  }
}

resource "cloudflare_secrets_store_secret" "provider" {
  for_each = local.provider_slugs

  account_id = var.account_id
  store_id   = local.store_id
  name       = data.external.provider_secret[each.key].result.name
  scopes     = ["ai_gateway"]
  value      = local.provider_keys[each.key]
}

# The provider has no resource for a gateway's provider keys.
resource "terraform_data" "provider_key" {
  for_each = local.provider_slugs

  triggers_replace = [
    cloudflare_ai_gateway.agent.internal_id,
    cloudflare_secrets_store_secret.provider[each.key].id,
  ]

  provisioner "local-exec" {
    command     = "${path.module}/../scripts/register-provider-key.sh"
    interpreter = ["bash"]
    environment = {
      ACCOUNT_ID = var.account_id
      GATEWAY_ID = cloudflare_ai_gateway.agent.id
      PROVIDER   = each.key
    }
  }
}

moved {
  from = cloudflare_secrets_store_secret.anthropic
  to   = cloudflare_secrets_store_secret.provider["anthropic"]
}

moved {
  from = terraform_data.anthropic_provider_key
  to   = terraform_data.provider_key["anthropic"]
}

# random_id would print the secret as its ID.
resource "random_password" "telegram_webhook_secret" {
  length  = 64
  special = false
}

resource "terraform_data" "telegram_webhook" {
  triggers_replace = [
    local.webhook_url,
    var.telegram_bot_token,
    random_password.telegram_webhook_secret.result,
    filesha256("${path.module}/../scripts/set-telegram-webhook.sh"),
  ]

  provisioner "local-exec" {
    command     = "${path.module}/../scripts/set-telegram-webhook.sh"
    interpreter = ["bash"]
    environment = {
      TELEGRAM_BOT_TOKEN = var.telegram_bot_token
      WEBHOOK_URL        = local.webhook_url
      WEBHOOK_SECRET     = random_password.telegram_webhook_secret.result
    }
  }

  # Telegram sends updates as soon as the webhook is set, so it is set last.
  depends_on = [
    cloudflare_worker_version.agent,
    cloudflare_workers_custom_domain.agent,
    terraform_data.provider_key,
  ]
}

resource "terraform_data" "telegram_commands" {
  triggers_replace = [
    var.telegram_bot_token,
    filesha256("${path.module}/../scripts/set-telegram-commands.sh"),
    filesha256("${path.module}/../../apps/agent/src/commands.json"),
  ]

  provisioner "local-exec" {
    command     = "${path.module}/../scripts/set-telegram-commands.sh"
    interpreter = ["bash"]
    environment = {
      TELEGRAM_BOT_TOKEN = var.telegram_bot_token
    }
  }

  # The menu must not list a command that the deployed release lacks.
  depends_on = [cloudflare_worker_version.agent]
}

output "worker_origin" {
  value     = trimsuffix(local.webhook_url, "/messengers/telegram/webhook")
  sensitive = true
}
