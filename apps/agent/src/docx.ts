import { Buffer } from "node:buffer";
import { crc32 } from "node:zlib";
import { SaxesParser } from "saxes";
import type { SaxesTagNS } from "saxes";
import { fromBufferPromise } from "yauzl";
import type { Entry, ZipFile } from "yauzl";

export const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const DOCX_BYTES = 2 * 1024 * 1024;
export const DOCX_INPUT_BYTES = 8192;
const XML_BYTES = 2 * 1024 * 1024;
const ARCHIVE_EXPANDED_BYTES = 16 * 1024 * 1024;
const ARCHIVE_ENTRIES = 256;
const XML_DEPTH = 64;
const XML_ELEMENTS = 25_000;
const XML_ATTRIBUTES = 128;
// Deflate options (bits 1 and 2), a data descriptor (bit 3), and UTF-8 names (bit 11).
const ZIP_FLAGS = 0x08_0e;
const MAIN = "word/document.xml";
const MAIN_TYPE = `${DOCX_TYPE}.main+xml`;
const TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
const PACKAGE_RELS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const STRICT_WORD_NS = "http://purl.oclc.org/ooxml/wordprocessingml/main";
const OFFICE_DOCUMENT =
	"http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument";
const STRICT_OFFICE_DOCUMENT =
	"http://purl.oclc.org/ooxml/officeDocument/relationships/officeDocument";

function invalid(): never {
	throw new Error("Unsupported, malformed or oversized DOCX");
}

async function readPart(zip: ZipFile, entry: Entry, limit: number) {
	if (entry.uncompressedSize > limit) {
		invalid();
	}
	const header = await zip.readLocalFileHeaderPromise(entry);
	if (
		header.generalPurposeBitFlag !== entry.generalPurposeBitFlag ||
		header.compressionMethod !== entry.compressionMethod ||
		!header.fileName.equals(entry.fileNameRaw) ||
		(!(entry.generalPurposeBitFlag & 8) &&
			(header.crc32 !== entry.crc32 ||
				header.compressedSize !== entry.compressedSize ||
				header.uncompressedSize !== entry.uncompressedSize))
	) {
		invalid();
	}
	const stream = await zip.openReadStreamPromise(entry);
	const bytes = Buffer.alloc(entry.uncompressedSize);
	let length = 0;
	for await (const chunk of stream as AsyncIterable<Buffer>) {
		if (length + chunk.byteLength > bytes.byteLength) {
			invalid();
		}
		bytes.set(chunk, length);
		length += chunk.byteLength;
	}
	if (length !== bytes.byteLength || crc32(bytes) !== entry.crc32) {
		invalid();
	}
	return bytes;
}

function parseXml(
	bytes: Uint8Array,
	open: (tag: SaxesTagNS, depth: number) => void,
	handlers?: { close: () => void; text: (value: string) => void },
) {
	const parser = new SaxesParser({ xmlns: true });
	let depth = 0;
	let elements = 0;
	let attributes = 0;
	parser.on("doctype", invalid);
	parser.on("xmldecl", ({ encoding, version }) => {
		if (version !== "1.0" || (encoding && !/^utf-8$/iu.test(encoding))) {
			invalid();
		}
	});
	parser.on("opentagstart", () => {
		attributes = 0;
		if (++depth > XML_DEPTH || ++elements > XML_ELEMENTS) {
			invalid();
		}
	});
	parser.on("attribute", () => {
		if (++attributes > XML_ATTRIBUTES) {
			invalid();
		}
	});
	parser.on("opentag", (tag) => open(tag, depth));
	parser.on("closetag", () => {
		handlers?.close();
		depth--;
	});
	if (handlers) {
		parser.on("text", handlers.text);
		parser.on("cdata", handlers.text);
	}
	parser.write(new TextDecoder("utf-8", { fatal: true }).decode(bytes)).close();
}

function requireMainPart(
	bytes: Uint8Array,
	namespace: string,
	root: string,
	child: string,
	matches: (attributes: SaxesTagNS["attributes"]) => boolean,
) {
	let count = 0;
	parseXml(bytes, ({ uri, local, attributes }, depth) => {
		if (depth === 1 && (uri !== namespace || local !== root)) {
			invalid();
		}
		if (depth === 2 && uri === namespace && local === child && matches(attributes)) {
			count++;
		}
	});
	if (count !== 1) {
		invalid();
	}
}

const SEPARATORS = { body: "\n", p: "", tbl: "\n", tr: "\t", tc: "\n" } as const;
type Block = keyof typeof SEPARATORS;
type Context = Block | "document" | "r" | "t" | "sdt" | "ignored";
type Frame = { context: Context; content?: Array<string>; block?: Block; enclosed?: Context };

function childFrame(tag: string, parent: Frame): Frame {
	const { context, content } = parent;
	if (context === "ignored" || context === "t") {
		return { context: "ignored" };
	}
	if (tag === "sdt") {
		return { context: "sdt", content, enclosed: context };
	}
	if (context === "sdt") {
		return tag === "sdtContent" && parent.enclosed
			? { context: parent.enclosed, content }
			: { context: "ignored" };
	}
	if (["ins", "hyperlink", "smartTag", "customXml", "moveTo"].includes(tag)) {
		return { context, content };
	}

	if (
		((context === "body" || context === "tc") && (tag === "p" || tag === "tbl")) ||
		(context === "tbl" && tag === "tr") ||
		(context === "tr" && tag === "tc")
	) {
		return { context: tag, block: tag, content: [] };
	}
	if ((context === "p" && tag === "r") || (context === "r" && tag === "t")) {
		return { context: tag, content };
	}
	if (context === "r") {
		if (tag === "tab") {
			content?.push("\t");
		} else if (tag === "br" || tag === "cr") {
			content?.push("\n");
		} else if (tag === "noBreakHyphen") {
			content?.push("‑");
		}
	}
	return { context: "ignored" };
}

function documentText(bytes: Uint8Array) {
	const stack: Array<Frame> = [];
	let namespace = "";
	let textUnits = 0;
	let body: Array<string> | undefined;
	parseXml(
		bytes,
		({ local, uri }, depth) => {
			if (depth === 1) {
				if (local !== "document" || (uri !== WORD_NS && uri !== STRICT_WORD_NS)) {
					invalid();
				}
				namespace = uri;
				stack.push({ context: "document" });
			} else if (depth === 2 && namespace === uri && local === "body") {
				if (body) {
					invalid();
				}
				body = [];
				stack.push({ context: "body", content: body });
			} else {
				const parent = stack.at(-1);
				stack.push(
					parent && depth > 2 && uri === namespace
						? childFrame(local, parent)
						: { context: "ignored" },
				);
			}
		},
		{
			close: () => {
				const frame = stack.pop();
				if (frame?.block && frame.content) {
					const value = frame.content.join(SEPARATORS[frame.block]);
					if (value || frame.block === "tc") {
						stack.at(-1)?.content?.push(value);
					}
				}
			},
			text: (value) => {
				const frame = stack.at(-1);
				if (frame?.context === "t") {
					textUnits += value.length;
					if (textUnits > DOCX_INPUT_BYTES) {
						invalid();
					}
					frame.content?.push(value);
				}
			},
		},
	);
	const text = body?.join(SEPARATORS.body);
	if (!text?.trim()) {
		invalid();
	}
	return text;
}

export async function extractDocx(bytes: Uint8Array) {
	const zip = await fromBufferPromise(
		Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
		{
			autoClose: false,
			strictFileNames: true,
		},
	);
	try {
		if (zip.entryCount > ARCHIVE_ENTRIES) {
			invalid();
		}
		const entries = new Map<string, Entry>();
		let declared = 0;
		for await (const entry of zip.eachEntry()) {
			declared += entry.uncompressedSize;
			if (
				declared > ARCHIVE_EXPANDED_BYTES ||
				entries.has(entry.fileName) ||
				!entry.canDecodeFileData() ||
				(entry.generalPurposeBitFlag & ~ZIP_FLAGS) !== 0
			) {
				invalid();
			}
			entries.set(entry.fileName, entry);
		}
		let remaining = XML_BYTES;
		const readXml = async (path: string) => {
			const entry = entries.get(path);
			if (!entry) {
				invalid();
			}
			const part = await readPart(zip, entry, remaining);
			remaining -= part.byteLength;
			return part;
		};
		requireMainPart(
			await readXml("[Content_Types].xml"),
			TYPES_NS,
			"Types",
			"Override",
			(attrs) => {
				if (attrs.PartName?.value !== `/${MAIN}`) {
					return false;
				}
				if (attrs.ContentType?.value !== MAIN_TYPE) {
					invalid();
				}
				return true;
			},
		);
		requireMainPart(
			await readXml("_rels/.rels"),
			PACKAGE_RELS_NS,
			"Relationships",
			"Relationship",
			(attrs) => {
				const type = attrs.Type?.value;
				if (type !== OFFICE_DOCUMENT && type !== STRICT_OFFICE_DOCUMENT) {
					return false;
				}
				const target = attrs.Target?.value;
				const mode = attrs.TargetMode?.value;
				if (
					(mode !== undefined && mode !== "Internal") ||
					(target !== MAIN && target !== `/${MAIN}`)
				) {
					invalid();
				}
				return true;
			},
		);
		return documentText(await readXml(MAIN));
	} finally {
		zip.close();
	}
}
