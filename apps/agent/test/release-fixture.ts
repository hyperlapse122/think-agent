import { choiceModel } from "./tool-choice-provider.ts";

export function fixtureResponse(
	answer: string,
	tool?: string | { name: string; input: object; id?: string },
	inputTokens = 120,
) {
	const call = typeof tool === "string" ? { name: "web_fetch", input: { url: tool } } : tool;
	const usage = { input_tokens: inputTokens, output_tokens: 16 };
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_fixture",
				type: "message",
				role: "assistant",
				model: choiceModel,
				content: [],
				usage,
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: call
				? { type: "tool_use", id: call.id ?? "toolu_fixture", name: call.name, input: {} }
				: { type: "text", text: "" },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: call
				? { type: "input_json_delta", partial_json: JSON.stringify(call.input) }
				: { type: "text_delta", text: answer },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: { stop_reason: call ? "tool_use" : "end_turn", stop_sequence: null },
			usage,
		},
		{ type: "message_stop" },
	];
	return new Response(
		events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

export function hasProvider(
	bindings: object,
): bindings is { TOOL_CHOICE_PROVIDER: Pick<Fetcher, "fetch"> } {
	if (!("TOOL_CHOICE_PROVIDER" in bindings)) {
		return false;
	}
	const binding = bindings.TOOL_CHOICE_PROVIDER;
	return (
		typeof binding === "object" &&
		binding !== null &&
		"fetch" in binding &&
		typeof binding.fetch === "function"
	);
}
