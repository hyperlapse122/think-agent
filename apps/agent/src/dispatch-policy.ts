export type TurnAccess = "owner" | "browser" | "none";

const ownerOnly = {
	soul: "Only a run that the owner started can change SOUL.md.",
	reminders: "Only a turn started by the owner can change reminders.",
	monitors: "Only a turn started by the owner can change monitors.",
} as const;

export function ownerRefusal(access: TurnAccess, change: keyof typeof ownerOnly) {
	return access === "owner" ? undefined : ownerOnly[change];
}
