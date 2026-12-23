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

run "without_optional_secrets" {
  command = plan
  # A mock can't give a list of Secrets Stores.
  expect_failures = [cloudflare_ai_gateway.agent]

  assert {
    condition     = toset(local.unset_secrets) == toset(["OWNER_EVENT_SECRET", "OWNER_CLIENT_SECRET"])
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
