import type { Workspace } from "@cloudflare/computer";
import { createAITools } from "@cloudflare/computer/tools/ai-sdk";
import { z } from "zod";
import { prepareTextDocument } from "./owner-media.ts";

const updateId = 355;
const path = `/workspace/inbox/${updateId}.txt`;
const caption = "Synthetic text attachment";
const opening = "첫 줄 🐋";
const closing = "마지막 줄 🦉";
const middle = "가운데 🐈";
const pageSchema = z.object({
	path: z.literal(path),
	content: z.string(),
	startLine: z.int(),
	endLine: z.int(),
	totalLines: z.int().nullable(),
	truncated: z.boolean(),
	nextOffset: z.int().optional(),
	nextByteOffset: z.int().optional(),
});

export async function exerciseTextAttachment(workspace: Workspace): Promise<boolean> {
	const filler = middle.repeat(8000);
	const lines = [opening, `1 ${filler}`, `2 ${filler}`, `3 ${filler}`, closing];
	const encoder = new TextEncoder();
	const bytes = encoder.encode(lines.join("\n"));
	const conflictingBytes = encoder.encode(["첫 글 🐋", ...lines.slice(1)].join("\n"));
	const prepare = (body: Uint8Array) =>
		prepareTextDocument(workspace.fs, updateId, caption, body.length, async (limit) => {
			if (body.length > limit) {
				throw new Error("Text attachment fixture exceeds the download limit");
			}
			return body;
		});
	const prompt = await prepare(bytes);
	if (
		!prompt?.startsWith(`${caption}\n\n`) ||
		!prompt.includes(path) ||
		!prompt.includes("untrusted reference material") ||
		prompt.length > 1024 ||
		[opening, closing, middle].some((text) => prompt.includes(text)) ||
		(await prepare(bytes)) !== prompt ||
		(await prepare(conflictingBytes)) !== undefined
	) {
		return false;
	}

	const { read } = createAITools({ workspace });
	if (!read.execute || !read.toModelOutput) {
		return false;
	}
	let offset = 1;
	let byteOffset = 0;
	for (let pageIndex = 0; pageIndex < lines.length; pageIndex += 1) {
		const input = pageIndex === 0 ? { path } : { path, offset, byteOffset };
		const toolCallId = "text-attachments-smoke";
		const output: unknown = await read.execute(input, { toolCallId, messages: [], context: {} });
		const modelOutput = await read.toModelOutput({ input, output, toolCallId });
		if (modelOutput.type !== "json") {
			return false;
		}
		const page = pageSchema.parse(modelOutput.value);
		if (
			page.startLine !== offset ||
			page.endLine < offset ||
			page.endLine > lines.length ||
			page.content !== lines.slice(offset - 1, page.endLine).join("\n")
		) {
			return false;
		}
		if (!page.truncated) {
			return (
				pageIndex > 0 &&
				page.totalLines === lines.length &&
				page.endLine === lines.length &&
				(await workspace.fs.lstat(path)).size === bytes.length
			);
		}
		if (
			page.totalLines !== null ||
			page.nextOffset !== page.endLine + 1 ||
			page.nextByteOffset === undefined ||
			page.nextByteOffset <= byteOffset ||
			page.nextByteOffset >= bytes.length
		) {
			return false;
		}
		offset = page.nextOffset;
		byteOffset = page.nextByteOffset;
	}
	return false;
}
