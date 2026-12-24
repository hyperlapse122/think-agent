# Plans the real build output. `validate` doesn't evaluate what comes from worker.config.json.
mock_provider "cloudflare" {}
mock_provider "external" {}
mock_provider "random" {}

variables {
  account_id         = "00000000000000000000000000000000"
  anthropic_api_key  = "test"
  exa_api_key        = "test"
  telegram_bot_token = "test"
  telegram_owner_id  = "test"
}

# A mock leaves the workers.dev address unknown until the apply.
override_resource {
  target          = cloudflare_worker.agent
  override_during = plan
  values = {
    subdomain = {
      enabled          = true
      previews_enabled = false
      url              = "https://think-agent.test.workers.dev"
    }
  }
}

run "without_optional_secrets" {
  command = plan
  # A mock can't give a list of Secrets Stores.
  expect_failures = [cloudflare_ai_gateway.agent]

  assert {
    condition     = toset(local.unset_secrets) == toset(["OWNER_EVENT_SECRET", "OWNER_CLIENT_SECRET", "MCP_OAUTH_CLIENTS"])
    error_message = "An endpoint without a secret must stay off."
  }
  assert {
    condition     = length([for binding in local.bindings : binding if binding.name == "MODEL_PRICES" && binding.json != null]) == 1
    error_message = "MODEL_PRICES must be a JSON binding."
  }
  assert {
    condition     = [for binding in local.bindings : binding.bucket_name if binding.type == "r2_bucket"] == ["think-agent-soul"]
    error_message = "SOUL must be a binding to the bucket of its own."
  }
  assert {
    condition     = local.provider_slugs == toset(["anthropic", "exa"])
    error_message = "The gateway must get no entry for a key that is empty."
  }

  assert {
    condition = cloudflare_worker_version.agent.deploy && cloudflare_worker_version.agent.migrations == null && alltrue([
      for name in ["Assistant", "CheckpointSmoke", "TranscriptSmoke", "ConversationSmoke", "ApprovalSmoke", "EventSmoke", "ModelSmoke", "FallbackCanary", "SkillSmoke"] : try(
        cloudflare_worker_version.agent.exports[name].type == "durable-object" &&
        cloudflare_worker_version.agent.exports[name].storage == "sqlite" &&
        cloudflare_worker_version.agent.exports[name].state == "created",
        false,
      )
    ])
    error_message = "The deployed version must declare Assistant, CheckpointSmoke, TranscriptSmoke, ConversationSmoke, ApprovalSmoke, EventSmoke, ModelSmoke, FallbackCanary, and SkillSmoke as live SQLite exports on the same Worker."
  }
}

run "with_an_elevenlabs_key" {
  command = plan
  # A mock can't give a list of Secrets Stores.
  expect_failures = [cloudflare_ai_gateway.agent]

  variables {
    elevenlabs_api_key = "test"
  }
  assert {
    condition     = contains(local.provider_slugs, "elevenlabs")
    error_message = "The ElevenLabs key must reach the gateway."
  }
}

# The domain comes from the build, so this covers the build at hand: with or without PUBLIC_HOSTNAME.
run "domain_of_the_build" {
  command = plan
  # A mock can't give a list of Secrets Stores.
  expect_failures = [cloudflare_ai_gateway.agent]

  assert {
    condition     = toset(keys(cloudflare_workers_custom_domain.agent)) == toset(try(local.config.domains, []))
    error_message = "Each domain of the build must be attached to the Worker."
  }
  assert {
    condition     = local.webhook_url == "https://${try(local.config.domains[0], "think-agent.test.workers.dev")}/messengers/telegram/webhook"
    error_message = "Telegram must call the domain, and workers.dev without one."
  }
}

run "with_oauth_clients" {
  command = plan
  # A mock can't give a list of Secrets Stores.
  expect_failures = [cloudflare_ai_gateway.agent]

  variables {
    mcp_oauth_clients = "{\"https://gitlab.com\":{\"client_id\":\"test\"}}"
  }
  assert {
    condition     = length([for binding in local.bindings : binding if binding.name == "MCP_OAUTH_CLIENTS"]) == 1
    error_message = "The OAuth clients must reach the Worker."
  }
}

run "with_oauth_clients_that_are_no_object" {
  command = plan

  variables {
    mcp_oauth_clients = "[]"
  }
  expect_failures = [var.mcp_oauth_clients, cloudflare_ai_gateway.agent]
}

run "with_a_client_secret" {
  command = plan
  # A mock can't give a list of Secrets Stores.
  expect_failures = [cloudflare_ai_gateway.agent]

  variables {
    owner_client_secret = "test"
  }
  assert {
    condition     = length([for binding in local.bindings : binding if binding.name == "OWNER_CLIENT_SECRET"]) == 1
    error_message = "The client secret must reach the Worker."
  }
}
