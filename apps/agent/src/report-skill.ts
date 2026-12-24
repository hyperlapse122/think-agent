import { usesReportTools } from "./report-tools.ts";
import { pinReportSkillRead, skillRevisionSchema } from "./skills.ts";
import type { SkillRevision, Skills } from "./skills.ts";

type ReportMetadata = { origin?: unknown; skill?: unknown };

export const REPORT_SKILL_FAILURE = "Skipped scheduled report ";

export class ReportSkill {
	private active:
		| { run: string; schedule: string; skill: SkillRevision; instructions: string }
		| undefined;

	constructor(
		private readonly host: {
			metadata: (run: string) => Promise<ReportMetadata | undefined>;
			continuation: (run: string) => Promise<string | undefined>;
			read: (skill: SkillRevision) => Promise<ReturnType<Skills["readReportSkill"]>>;
		},
	) {}

	private async attachment(run: string) {
		const submission = run.startsWith("schedule:") ? run : await this.host.continuation(run);
		const schedule = submission && /^schedule:([\w-]+):(?:manual:)?\d+$/u.exec(submission)?.[1];
		if (!submission || !schedule) {
			return;
		}
		const metadata = await this.host.metadata(submission);
		if (metadata?.origin === "schedule" && metadata.skill !== undefined) {
			return { schedule, skill: skillRevisionSchema.parse(metadata.skill) };
		}
	}

	private async check({ schedule, skill }: { schedule: string; skill: SkillRevision }) {
		const checked = await this.host.read(skill);
		return checked.error
			? {
					error: `${REPORT_SKILL_FAILURE}${schedule}. ${checked.error} Reschedule the report with an active revision from /skills usage. If the old schedule is still listed, cancel it. To restore a skill, see /skills archived.`,
				}
			: checked;
	}

	async begin(run: string | undefined, instructions: string) {
		const attachment = usesReportTools(run) && (await this.attachment(run));
		this.active = attachment && run ? { ...attachment, run, instructions } : undefined;
	}

	async refusal(run: string) {
		if (!usesReportTools(run)) {
			return;
		}
		const attachment = this.active?.run === run ? this.active : await this.attachment(run);
		return attachment ? (await this.check(attachment)).error : undefined;
	}

	async instructions(run: string) {
		const attachment = this.active;
		if (attachment?.run !== run) {
			return;
		}
		const checked = await this.check(attachment);
		if (checked.error) {
			throw new Error(checked.error);
		}
		return [
			attachment.instructions,
			"Use this approved local skill for the scheduled report. Apply the usual tool permissions and approval requirements.",
			JSON.stringify({ ...attachment.skill, ...checked }),
			"To read a listed reference, call skills with operation read_reference and the exact name, revision, and path above.",
		].join("\n\n");
	}

	pinRead(run: string, input: unknown) {
		if (this.active?.run === run) {
			return pinReportSkillRead(input, this.active.skill);
		}
	}
}
