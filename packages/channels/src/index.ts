export interface IncomingMessage {
	sender?: string;
	direct: boolean;
	text?: string;
	caption?: string;
}

export interface OwnerRoute {
	session: string;
	urls: Array<string>;
}

export function routeOwnerMessage(message: IncomingMessage, owner: string): OwnerRoute | undefined {
	if (!owner || !message.direct || message.sender !== owner) {
		return;
	}
	const content = message.text ?? message.caption ?? "";
	return {
		session: "main",
		urls: content.match(/\bhttps?:\/\/[^\s<>"]+/giu) ?? [],
	};
}
