import { secretsMatch } from "./telegram.ts";

export const CLIENT_PATH = "/owner/chat";

/**
 * Connects the owner's own client to Think's chat protocol. The connection can read,
 * continue, stop and clear the conversation, and approve nothing. A new secret needs a deployment, which also closes every open connection.
 */
export async function clientSocket(
	request: Request,
	secret: string | undefined,
	connect: (upgrade: Request) => Promise<Response>,
) {
	if (!secret || request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
		return new Response(null, { status: 404 });
	}
	if (!(await secretsMatch(request.headers.get("authorization") ?? "", `Bearer ${secret}`))) {
		return new Response(null, { status: 401 });
	}
	// The agent routes by the URL and keeps the headers, so it gets neither from the client.
	return connect(
		new Request(new URL(CLIENT_PATH, request.url), { headers: { upgrade: "websocket" } }),
	);
}
