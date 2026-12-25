interface SenderIdentity {
	provider?: string;
	sender?: string;
}

interface IncomingIdentity extends SenderIdentity {
	direct: boolean;
}

export interface IncomingMessage extends IncomingIdentity {
	text?: string;
	caption?: string;
}

export interface OwnerRoute {
	session: string;
	urls: Array<string>;
}

/** Use the provider from the authenticated adapter, never from the incoming payload. */
export function isDirectOwner(input: IncomingIdentity, owner: SenderIdentity | undefined): boolean {
	return (
		input.direct === true &&
		typeof owner?.provider === "string" &&
		owner.provider.trim() !== "" &&
		input.provider === owner.provider &&
		typeof owner.sender === "string" &&
		owner.sender.trim() !== "" &&
		input.sender === owner.sender
	);
}

export function routeOwnerMessage(
	message: IncomingMessage,
	owner: SenderIdentity | undefined,
): OwnerRoute | undefined {
	if (!isDirectOwner(message, owner)) {
		return;
	}
	const content = message.text ?? message.caption ?? "";
	return {
		session: "main",
		urls: content.match(/\bhttps?:\/\/[^\s<>"]+/giu) ?? [],
	};
}
