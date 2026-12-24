import { z } from "zod";
import { KEEP_RUNS_MS } from "./runs.ts";

const toolNames = z.array(z.string().regex(/^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,164}$/u)).max(40);
export const REPORT_TOOL_DENIED = "This tool is not allowed for this scheduled report.";
export type ReportToolScope = Array<string> | null;

export function parseReportTools(names: Array<string>) {
	const parsed = toolNames.min(1).safeParse(names);
	return parsed.success ? [...new Set(parsed.data)].sort() : undefined;
}

export function usesReportTools(run: string | undefined): run is string {
	return run !== undefined && /^(?:schedule|delegate|decision-continue):/u.test(run);
}

export function allowsReportTool(scope: ReportToolScope, name: string) {
	return scope === null || scope.includes(name);
}

function intersect(scope: ReportToolScope, restriction: Array<string>) {
	return scope === null ? restriction : scope.filter((name) => restriction.includes(name));
}

function decode(value: string | null): ReportToolScope {
	if (value === null) {
		return null;
	}
	try {
		const parsed = toolNames.safeParse(JSON.parse(value));
		return parsed.success ? parsed.data : [];
	} catch {
		return [];
	}
}

export class ReportTools {
	constructor(private readonly sql: SqlStorage) {}

	setUp() {
		this.sql.exec(`CREATE TABLE IF NOT EXISTS report_tool_settings (
			id TEXT PRIMARY KEY, tools TEXT, legacy TEXT
		)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS report_tool_runs (
			run TEXT PRIMARY KEY, id TEXT NOT NULL, tools TEXT, created INTEGER NOT NULL
		)`);
		this.sql.exec(`CREATE TABLE IF NOT EXISTS report_tool_children (
			conversation TEXT NOT NULL, run TEXT NOT NULL, report TEXT NOT NULL,
			PRIMARY KEY (conversation, run)
		)`);
		this.sql.exec("CREATE INDEX IF NOT EXISTS report_tool_runs_id ON report_tool_runs(id)");
		this.sql.exec(
			"CREATE INDEX IF NOT EXISTS report_tool_runs_created ON report_tool_runs(created)",
		);
	}

	setting(id: string) {
		return decode(this.settingRow(id)?.tools ?? null);
	}

	private settingRow(id: string) {
		return this.sql
			.exec<{ tools: string | null; legacy: string | null }>(
				"SELECT tools, legacy FROM report_tool_settings WHERE id = ?",
				id,
			)
			.toArray()[0];
	}

	// The caller commits this change and the Telegram sequence together.
	set(id: string, tools: ReportToolScope) {
		if (tools === null) {
			this.sql.exec("UPDATE report_tool_settings SET tools = NULL WHERE id = ?", id);
			return;
		}
		const encoded = JSON.stringify(tools);
		const legacy = intersect(decode(this.settingRow(id)?.legacy ?? null), tools);
		this.sql.exec(
			"INSERT OR REPLACE INTO report_tool_settings (id, tools, legacy) VALUES (?, ?, ?)",
			id,
			encoded,
			JSON.stringify(legacy),
		);
		this.sql.exec(
			`UPDATE report_tool_runs
			 SET tools = CASE WHEN tools IS NULL THEN ?2 ELSE COALESCE((
			   SELECT json_group_array(value) FROM json_each(report_tool_runs.tools)
			   WHERE value IN (SELECT value FROM json_each(?2))
			 ), '[]') END
			 WHERE id = ?1`,
			id,
			encoded,
		);
	}

	snapshot(id: string, run: string) {
		const now = Date.now();
		this.sql.exec("DELETE FROM report_tool_runs WHERE created < ?", now - KEEP_RUNS_MS);
		const tools = this.setting(id);
		this.sql.exec(
			`INSERT INTO report_tool_runs (run, id, tools, created) VALUES (?, ?, ?, ?)
			 ON CONFLICT (run) DO NOTHING`,
			run,
			id,
			tools === null ? null : JSON.stringify(tools),
			now,
		);
	}

	linkChild(conversation: string, run: string, report: string) {
		this.sql.exec(
			`INSERT INTO report_tool_children (conversation, run, report) VALUES (?, ?, ?)
			 ON CONFLICT DO NOTHING`,
			conversation,
			run,
			report,
		);
	}

	parent(conversation: string, run: string) {
		return this.sql
			.exec<{ report: string }>(
				"SELECT report FROM report_tool_children WHERE conversation = ? AND run = ?",
				conversation,
				run,
			)
			.toArray()[0]?.report;
	}

	scope(run: string | undefined): ReportToolScope {
		const id = run && /^schedule:([\w-]+):(?:manual:)?\d+$/u.exec(run)?.[1];
		if (!id) {
			return null;
		}
		const row = this.sql
			.exec<{ tools: string | null }>(
				"SELECT tools FROM report_tool_runs WHERE run = ? AND id = ?",
				run,
				id,
			)
			.toArray()[0];
		// Older submissions and expired snapshots can never gain a tool that was removed.
		return decode(row ? row.tools : (this.settingRow(id)?.legacy ?? null));
	}
}
