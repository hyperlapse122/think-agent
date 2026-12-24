export const CREDENTIAL_BLOCKED = "Content blocked by the credential scan.";

const CREDENTIAL_FORMATS = [
	/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/u,
	/\b(?:gh[pousr]_[\da-z]{30,}|github_pat_[\da-z_]{30,}|sk-(?:proj-|ant-)?[\da-z_-]{20,}|(?:AKIA|ASIA)[A-Z0-9]{16}|xox[baprs]-[\da-z-]{15,})\b/iu,
	/\b\d{8,12}:[\da-z_-]{35}\b/iu,
	/\beyJ[\da-z_-]{8,}\.eyJ[\da-z_-]{8,}\.[\da-z_-]{8,}\b/iu,
	/\b[a-z][a-z\d+.-]*:\/\/[^\s/@:]+:[^\s/@]+@/iu,
];

const CREDENTIAL_KEY =
	/(?:^|[_-])(?:api[_-]?key|token|secret|password|(?:x-amz|x-goog)-signature)$/iu;
const ASSIGNMENT =
	/(?<![a-z\d])(?:api[_-]?key|token|secret|password|(?:x-amz|x-goog)-signature)['"`]?[ \t]*([:=])[ \t]*`?(?:"([^"\r\n]+)"|'([^'\r\n]+)'|(\$\{[^}\r\n]+\}|\{\{[^}\r\n]+\}\}|\[(?:redacted|masked)\]|<[^>\r\n]+>|[^\s&"'#<>`,;)}\]]+))/giu;
const AUTHORIZATION =
	/\bauthorization['"]?[ \t]*[:=][ \t]*['"]?(?:Bearer|Basic)[ \t]+([\da-z_./+~=-]+)/giu;
const PLACEHOLDER =
	/^(?:\$\{[^}]+\}|\$[a-z_][a-z\d_]*|\{\{[^}]+\}\}|<[^>]+>|\[(?:redacted|masked)\]|(?:your|example|dummy|placeholder|replace[_-]?me)(?:[_-][\w-]+)?|(?:api[_-]?key|(?:access|refresh|auth)[_-]?token|client[_-]?secret|password|secret|token)|x{3,}|\*+|\.{3})$/iu;

export function containsCredential(text: string): boolean {
	return (
		CREDENTIAL_FORMATS.some((format) => format.test(text)) ||
		Array.from(text.matchAll(ASSIGNMENT)).some((match) => {
			const [, separator, quoted, singleQuoted, bare] = match;
			const value = quoted ?? singleQuoted ?? bare;
			const start = match.index ?? 0;
			const linePrefix = text.slice(text.lastIndexOf("\n", start - 1) + 1, start);
			return (
				value !== undefined &&
				!PLACEHOLDER.test(value) &&
				(separator === "=" ||
					bare === undefined ||
					/[\d\W_]/u.test(value) ||
					/(?:^|:)[ \t`"-]*$/u.test(linePrefix))
			);
		}) ||
		Array.from(text.matchAll(AUTHORIZATION)).some(([, value]) => !PLACEHOLDER.test(value ?? ""))
	);
}

export function filterCredentialText(text: string): string {
	return containsCredential(text) ? CREDENTIAL_BLOCKED : text;
}

type OwnerSecrets = Partial<
	Pick<
		Env,
		"TELEGRAM_BOT_TOKEN" | "TELEGRAM_WEBHOOK_SECRET" | "OWNER_EVENT_SECRET" | "OWNER_CLIENT_SECRET"
	>
>;

export function containsOwnerCredential(text: string, env: OwnerSecrets) {
	return (
		containsCredential(text) ||
		[
			env.TELEGRAM_BOT_TOKEN,
			env.TELEGRAM_WEBHOOK_SECRET,
			env.OWNER_EVENT_SECRET,
			env.OWNER_CLIENT_SECRET,
		].some((secret) => secret && text.includes(secret))
	);
}

export function containsCredentialFields(value: unknown): boolean {
	const pending = [value];
	const seen = new WeakSet<object>();
	while (pending.length > 0) {
		const item = pending.pop();
		if (typeof item === "string" && containsCredential(item)) {
			return true;
		}
		if (item !== null && typeof item === "object" && !seen.has(item)) {
			seen.add(item);
			if (item instanceof Error) {
				pending.push(item.name, item.message, item.stack, item.cause);
			}
			for (const [key, entry] of Object.entries(item)) {
				if (typeof entry === "string") {
					const label = key.replaceAll(/([a-z\d])([A-Z])/gu, "$1_$2");
					const text = entry.trim();
					if (
						(CREDENTIAL_KEY.test(label) && text && !PLACEHOLDER.test(text)) ||
						(/^authorization$/iu.test(key) && containsCredential(`${key}: ${text}`))
					) {
						return true;
					}
				}
				pending.push(key, entry);
			}
		}
	}
	return false;
}
