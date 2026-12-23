import { createElevenLabs } from "@ai-sdk/elevenlabs";
import { createAI } from "agents/models/ai-sdk";
import { generateSpeech, transcribe } from "ai";

const elevenlabs = createElevenLabs({
	apiKey: "cloudflare",
	// The gateway adds its stored key only when this header is absent. The Agents SDK removes the
	// placeholder of other providers, but not this one.
	// @ts-expect-error -- An undefined value leaves the header out, which the type doesn't allow.
	headers: { "xi-api-key": undefined },
});

function gateway(env: Env) {
	return createAI({ binding: env.AI, gateway: env.AI_GATEWAY_ID });
}

/** The words in a recording, or an empty string when nobody speaks. */
export async function hear(env: Env, audio: Uint8Array) {
	const { text } = await transcribe({
		model: gateway(env).routed(elevenlabs.transcription(env.TRANSCRIPTION_MODEL)),
		audio,
		// Sounds such as (laughter) would read as the owner's words.
		providerOptions: { elevenlabs: { tagAudioEvents: false, timestampsGranularity: "none" } },
	});
	return text.trim();
}

/** The text as spoken MP3 audio. */
export async function speak(env: Env, text: string) {
	const { audio } = await generateSpeech({
		model: gateway(env).routed(elevenlabs.speech(env.SPEECH_MODEL)),
		voice: env.SPEECH_VOICE,
		text,
	});
	return audio.uint8Array;
}
