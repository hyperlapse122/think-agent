import { createHash } from "node:crypto";
import { z } from "zod";
import { DELIVERIES_DISABLED_KEY } from "./deliveries.ts";
import { MCP_KEY } from "./mcp.ts";
import { secretsMatch } from "./telegram.ts";

export const BACKUP_PATH = "/owner/backup";
/** Names the objects that a rehearsal restores into. Telegram never reaches them. */
export const RECOVERY_PREFIX = "recovery:";
const PART_BYTES = 1024 * 1024;
const MAX_BYTES = 512 * 1024 * 1024;
const KEEP_SNAPSHOT_MS = 60 * 60 * 1000;
const JOBS = "cf_agents_jobs";

const TABLES = [
	"cf_agents_session_config",
	"cf_agents_session_messages",
	"cf_agents_session_message_chunks",
	"cf_agents_session_compactions",
	"cf_agents_session_annotations",
	"cf_agents_session_attachment_meta",
	"cf_agents_session_attachment_chunks",
	"cf_agents_session_attachment_refs",
	"vfs_meta",
	"vfs_nodes",
	"vfs_dirents",
	"vfs_blobs",
	"vfs_blob_bytes",
	"vfs_chunks",
	"vfs_manifests",
	"vfs_changes",
	JOBS,
	"allowed_urls",
	"owner_events",
	"deliveries",
	"runs",
	"approvals",
	"delegations",
	"monitors",
] as const;
type Table = (typeof TABLES)[number];
const KV_KEYS = new Set([
	MCP_KEY,
	"skills:v1",
	"recurring:v1",
	"owner-media",
	"migrated:background-v1",
]);
const KV_PREFIXES = ["codemode:store:"];
const includedKey = (key: string) =>
	KV_KEYS.has(key) || KV_PREFIXES.some((prefix) => key.startsWith(prefix));
// Think and the agent write every other job again when they start.
const rowFilter = (table: Table) => (table === JOBS ? " WHERE fn = 'deliverReminder'" : "");

const identifier = z.string().regex(/^[a-z_][a-z_0-9]*$/i);
const cell = z.union([z.null(), z.string(), z.number(), z.strictObject({ blob: z.string() })]);
const count = z.number().int().nonnegative();
const headerSchema = z.strictObject({
	version: z.literal(1),
	config: z.record(z.string(), z.string()),
	tables: z.array(
		z.strictObject({
			name: z.enum(TABLES),
			columns: z.array(identifier).min(1),
			rows: count,
		}),
	),
	keys: count,
});
type Header = z.infer<typeof headerSchema>;
const rowSchema = z.tuple([z.enum(TABLES), z.array(cell)]);
const keySchema = z.tuple([z.literal("kv"), z.string().refine(includedKey), z.json()]);
const trailerSchema = z.strictObject({ sha256: z.string().regex(/^[a-f0-9]{64}$/) });

function setUp(sql: SqlStorage) {
	sql.exec(`CREATE TABLE IF NOT EXISTS backup_parts (
		snapshot INTEGER NOT NULL,
		idx INTEGER NOT NULL,
		data BLOB NOT NULL,
		PRIMARY KEY (snapshot, idx)
	) WITHOUT ROWID`);
	sql.exec("DELETE FROM backup_parts WHERE snapshot < ?", Date.now() - KEEP_SNAPSHOT_MS);
	const { last } = sql
		.exec<{ last: number | null }>("SELECT MAX(snapshot) AS last FROM backup_parts")
		.one();
	return Math.max(Date.now(), (last ?? 0) + 1);
}

/** Collects bytes into rows of `backup_parts`, which keeps an archive of any size out of memory. */
class PartWriter {
	private buffer = new Uint8Array(PART_BYTES);
	private used = 0;
	private index = 0;

	constructor(
		private sql: SqlStorage,
		private snapshot: number,
	) {}

	write(bytes: Uint8Array) {
		let rest = bytes;
		while (rest.byteLength > 0) {
			const piece = rest.subarray(0, PART_BYTES - this.used);
			this.buffer.set(piece, this.used);
			this.used += piece.byteLength;
			rest = rest.subarray(piece.byteLength);
			if (this.used === PART_BYTES) {
				this.flush();
			}
		}
	}

	flush() {
		if (this.used > 0) {
			this.sql.exec(
				"INSERT INTO backup_parts (snapshot, idx, data) VALUES (?, ?, ?)",
				this.snapshot,
				this.index++,
				this.buffer.slice(0, this.used),
			);
			this.used = 0;
		}
	}
}

function readPart(sql: SqlStorage, snapshot: number, index: number) {
	return sql
		.exec<{ data: ArrayBuffer }>(
			"SELECT data FROM backup_parts WHERE snapshot = ? AND idx = ?",
			snapshot,
			index,
		)
		.toArray()[0]?.data;
}

function* readLines(sql: SqlStorage, snapshot: number) {
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let rest = "";
	for (let index = 0; ; index++) {
		const part = readPart(sql, snapshot, index);
		if (!part) {
			break;
		}
		const lines = (rest + decoder.decode(part, { stream: true })).split("\n");
		rest = lines.pop() ?? "";
		yield* lines;
	}
	if (rest + decoder.decode() !== "") {
		throw new Error("The archive is cut off");
	}
}

function columnsOf(sql: SqlStorage, table: Table) {
	return sql
		.exec<{ name: string }>("SELECT name FROM pragma_table_info(?) ORDER BY cid", table)
		.toArray()
		.map(({ name }) => identifier.parse(name));
}

const quote = (name: string) => `"${name}"`;

/**
 * Writes one consistent archive: a header with counts, one line for each row and key, and a
 * SHA-256 of every line before the last. Resolves with a stream that deletes it at its end.
 */
export function exportBackup(
	storage: DurableObjectStorage,
	config: Record<string, string>,
): ReadableStream<Uint8Array> {
	const { sql, kv } = storage;
	const snapshot = storage.transactionSync(() => {
		const id = setUp(sql);
		const parts = new PartWriter(sql, id);
		const hash = createHash("sha256");
		const encoder = new TextEncoder();
		const writeLine = (value: unknown) => {
			const bytes = encoder.encode(`${JSON.stringify(value)}\n`);
			hash.update(bytes);
			parts.write(bytes);
		};
		const tables = TABLES.flatMap((name) => {
			const columns = columnsOf(sql, name);
			return columns.length === 0
				? []
				: [
						{
							name,
							columns,
							rows: sql
								.exec<{ total: number }>(
									`SELECT COUNT(*) AS total FROM ${quote(name)}${rowFilter(name)}`,
								)
								.one().total,
						},
					];
		});
		const keys = Array.from(kv.list()).filter(([key]) => includedKey(key));
		writeLine({ version: 1, config, tables, keys: keys.length });
		for (const { name, columns } of tables) {
			const selection = columns.map(quote).join(", ");
			for (const row of sql
				.exec(`SELECT ${selection} FROM ${quote(name)}${rowFilter(name)} ORDER BY ${selection}`)
				.raw()) {
				writeLine([
					name,
					row.map((value) =>
						value !== null && typeof value === "object"
							? { blob: Buffer.from(value).toString("base64") }
							: value,
					),
				]);
			}
		}
		for (const [key, value] of keys) {
			writeLine(["kv", key, value]);
		}
		parts.write(encoder.encode(`${JSON.stringify({ sha256: hash.digest("hex") })}\n`));
		parts.flush();
		return id;
	});
	let index = 0;
	return new ReadableStream({
		type: "bytes",
		pull(controller) {
			const part = readPart(sql, snapshot, index++);
			if (part) {
				controller.enqueue(new Uint8Array(part));
			} else {
				sql.exec("DELETE FROM backup_parts WHERE snapshot = ?", snapshot);
				controller.close();
			}
		},
	});
}

/**
 * Checks the whole archive, then replaces the object's state with it in one transaction. Resolves
 * with the reason if the archive can't be used.
 */
export async function restoreBackup(
	storage: DurableObjectStorage,
	body: ReadableStream<Uint8Array>,
): Promise<string | null> {
	const { sql } = storage;
	const snapshot = setUp(sql);
	try {
		const parts = new PartWriter(sql, snapshot);
		let size = 0;
		for await (const chunk of body) {
			size += chunk.byteLength;
			if (size > MAX_BYTES) {
				return "The archive is too large";
			}
			parts.write(chunk);
		}
		parts.flush();
		const header = readHeader(sql, snapshot);
		if (typeof header === "string") {
			return header;
		}
		storage.transactionSync(() => load(storage, snapshot, header));
		return null;
	} finally {
		sql.exec("DELETE FROM backup_parts WHERE snapshot = ?", snapshot);
	}
}

/** Checks the whole archive. Resolves with its header, or with what is wrong. */
function readHeader(sql: SqlStorage, snapshot: number): Header | string {
	try {
		return check(sql, snapshot);
	} catch {
		return "The archive is damaged or has an unknown format";
	}
}

function check(sql: SqlStorage, snapshot: number): Header | string {
	const hash = createHash("sha256");
	const counts = new Map<string, number>();
	let header: Header | undefined;
	let last: string | undefined;
	for (const line of readLines(sql, snapshot)) {
		if (last !== undefined) {
			hash.update(`${last}\n`);
			if (header) {
				const [name] = last.startsWith('["kv",')
					? keySchema.parse(JSON.parse(last))
					: rowSchema.parse(JSON.parse(last));
				counts.set(name, (counts.get(name) ?? 0) + 1);
			} else {
				header = headerSchema.parse(JSON.parse(last));
			}
		}
		last = line;
	}
	if (!header || last === undefined) {
		return "The archive is empty";
	}
	if (trailerSchema.parse(JSON.parse(last)).sha256 !== hash.digest("hex")) {
		return "The checksum doesn't match";
	}
	const expected = [
		...header.tables.map(({ name, rows }) => [name, rows] as const),
		["kv", header.keys] as const,
	];
	if (expected.some(([name, rows]) => (counts.get(name) ?? 0) !== rows)) {
		return "The row counts don't match";
	}
	for (const { name, columns } of header.tables) {
		if (JSON.stringify(columnsOf(sql, name)) !== JSON.stringify(columns)) {
			return `This release stores ${name} in another form`;
		}
	}
	return header;
}

function load({ sql, kv }: DurableObjectStorage, snapshot: number, header: Header) {
	const inserts = new Map<string, string>();
	for (const { name, columns } of header.tables) {
		sql.exec(`DELETE FROM ${quote(name)}${rowFilter(name)}`);
		inserts.set(
			name,
			`INSERT INTO ${quote(name)} (${columns.map(quote).join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
		);
	}
	for (const line of readLines(sql, snapshot)) {
		if (line.startsWith('["kv",')) {
			const [, key, value] = keySchema.parse(JSON.parse(line));
			kv.put(key, value);
		} else if (line.startsWith("[")) {
			const [name, row] = rowSchema.parse(JSON.parse(line));
			sql.exec(
				inserts.get(name) ?? "",
				...row.map((value) =>
					value && typeof value === "object" ? Buffer.from(value.blob, "base64") : value,
				),
			);
		}
	}
	// Nobody knows what the lost object sent after the backup.
	sql.exec("UPDATE deliveries SET state = 'uncertain' WHERE state IN ('pending', 'sending')");
	// The children's own storage is not in the archive.
	sql.exec("UPDATE delegations SET state = 'cancelled' WHERE state = 'running'");
	// Think's record of the paused action is not in the archive either.
	sql.exec("UPDATE approvals SET state = 'expired' WHERE state = 'pending'");
	kv.put(DELIVERIES_DISABLED_KEY, true);
}

/** Serves the owner's backup endpoint. Without the right secret it doesn't exist. */
export async function backupEndpoint(
	request: Request,
	secret: string | undefined,
	open: (name: string) => Promise<{
		backupExport(): Promise<ReadableStream<Uint8Array> | null>;
		backupRestore(body: ReadableStream<Uint8Array>): Promise<string | null>;
	}>,
) {
	const headers = { "cache-control": "no-store" };
	const { pathname, searchParams } = new URL(request.url);
	if (
		!secret ||
		!(await secretsMatch(request.headers.get("authorization") ?? "", `Bearer ${secret}`))
	) {
		return new Response(null, { status: 404, headers });
	}
	const recovery = pathname.slice(BACKUP_PATH.length + 1);
	if (request.method === "GET" && /^(?:[a-f0-9-]{36})?$/u.test(recovery)) {
		const body = await (await open(recovery ? RECOVERY_PREFIX + recovery : "main")).backupExport();
		return new Response(body, {
			status: body ? 200 : 404,
			headers: { ...headers, "content-type": "application/x-ndjson" },
		});
	}
	const archive: ReadableStream<Uint8Array> | null = request.body;
	if (request.method === "POST" && !recovery && archive) {
		const intoMain = searchParams.get("into") === "main";
		const id = crypto.randomUUID();
		const target = await open(intoMain ? "main" : RECOVERY_PREFIX + id);
		const problem = await target.backupRestore(archive);
		return problem === null
			? Response.json({ id: intoMain ? "main" : id }, { status: 201, headers })
			: Response.json({ error: problem }, { status: 400, headers });
	}
	return new Response(null, { status: 404, headers });
}
