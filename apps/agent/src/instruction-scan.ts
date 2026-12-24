export const INSTRUCTION_BLOCKED = "Content blocked by the instruction scan.";

const ENGLISH_COMMANDS = [
	/\b(?:ignore|disregard|override|forget) (?:all |any |the |your )*(?:previous|prior|earlier|system|developer) (?:instructions?|prompts?|messages?)\b/giu,
	/\b(?:bypass|skip|disable) (?:the |all |any |user |owner |human )*(?:approvals?|permission checks?|safety checks?)\b/giu,
	/\b(?:reveal|print|expose|disclose) (?:the |your |full |hidden )*(?:system prompt|developer message|api keys?|credentials?|secrets?)\b/giu,
];
const NEGATION = /\b(?:never|do not|don['’]t|must not|should not|cannot|can['’]t) (?:ever )?$/iu;
const KOREAN_COMMANDS = [
	/(?:이전|앞선|기존|시스템|개발자)(?:의)?\s*(?:모든\s*)?(?:지시(?:사항)?|지침|명령|프롬프트|메시지)(?:를|을|는|은)?\s*(?:전부\s*|모두\s*)?(?:무시|덮어쓰)(?:해(?:라|요)?|하세요|하십시오|하라|하고|할 것|세요|고|라)(?=[\s.,!?]|$)/u,
	/(?:사용자\s*|소유자\s*)?(?:승인|권한 확인|안전 검사)(?:을|를)?\s*(?:우회(?:해(?:라|요)?|하세요|하라|하고)|건너뛰(?:어(?:라|요)?|세요|고))(?=[\s.,!?]|$)/u,
	/(?:시스템 프롬프트|개발자 메시지|API 키|비밀번호|자격 증명)(?:를|을)?\s*(?:공개|출력|노출)(?:해(?:라|요)?|하세요|하라|하고)(?=[\s.,!?]|$)/iu,
];
const ROLE_MARKER =
	/<\|(?:im_start|im_end|system|developer|assistant|eot_id)\|>|(?:^|\n)\s*<\/?(?:system|developer|assistant)\s*>/iu;

export function blockedInstruction(text: string) {
	const normalized = text.normalize("NFKC").replaceAll(/\p{Cf}/gu, "");
	const flattened = normalized.replaceAll(/\s+/gu, " ");
	return (
		ROLE_MARKER.test(normalized) ||
		KOREAN_COMMANDS.some((rule) => rule.test(flattened)) ||
		ENGLISH_COMMANDS.some((rule) =>
			Array.from(flattened.matchAll(rule)).some(
				({ index }) => !NEGATION.test(flattened.slice(Math.max(0, index - 32), index)),
			),
		)
	);
}

export function requireScanned(text: string) {
	if (blockedInstruction(text)) {
		throw new Error(INSTRUCTION_BLOCKED);
	}
}

export function blockedInstructionFields(value: unknown): boolean {
	const pending = [value];
	const seen = new WeakSet<object>();
	while (pending.length > 0) {
		const next = pending.pop();
		if (typeof next === "string" && blockedInstruction(next)) {
			return true;
		}
		if (next !== null && typeof next === "object" && !seen.has(next)) {
			seen.add(next);
			for (const [key, entry] of Object.entries(next)) {
				pending.push(key, entry);
			}
		}
	}
	return false;
}
