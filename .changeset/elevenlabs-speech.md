---
"@h82/agent": minor
---

Voice messages use ElevenLabs instead of Workers AI: Scribe v3 transcribes recordings, and Eleven v4 Turbo speaks `/speak`. Deploying with `TELEGRAM_OWNER_MEDIA=true` now needs `ELEVENLABS_API_KEY`. `SPEECH_VOICE` picks the voice.
