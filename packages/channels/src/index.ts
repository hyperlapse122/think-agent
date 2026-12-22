export interface IncomingMessage {
	sender?: string;
	direct: boolean;
	text?: string;
	caption?: string;
}

export function routeOwnerMessage(message: IncomingMessage, owner: string) {
	if (!owner || !message.direct || message.sender !== owner) {
		return;
	}
	const content = message.text ?? message.caption ?? "";
	return {
		session: "main",
		urls: content.match(/\bhttps?:\/\/[^\s<>"]+/giu) ?? [],
	};
}
