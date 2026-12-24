import { Buffer } from "node:buffer";
import { crc32 } from "node:zlib";
import { SaxesParser } from "saxes";
import type { SaxesTagNS } from "saxes";
import { fromBufferPromise } from "yauzl";
import type { Entry, ZipFile } from "yauzl";

const XML_BYTES = 2 * 1024 * 1024;
const ARCHIVE_EXPANDED_BYTES = 16 * 1024 * 1024;
const ARCHIVE_ENTRIES = 256;
const XML_DEPTH = 64;
const XML_ELEMENTS = 25_000;
const XML_ATTRIBUTES = 128;
// Deflate options (bits 1 and 2), a data descriptor (bit 3), and UTF-8 names (bit 11).
const ZIP_FLAGS = 0x08_0e;
export const TYPES_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
export const PACKAGE_RELS_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
export const OFFICE_RELS_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
export const STRICT_OFFICE_RELS_NS = "http://purl.oclc.org/ooxml/officeDocument/relationships";

export function invalid(): never {
	throw new Error("Unsupported, malformed or oversized Office document");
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

export function parseXml(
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

export async function readOfficeArchive<T>(
	bytes: Uint8Array,
	read: (readXml: (path: string) => Promise<Uint8Array>) => Promise<T>,
): Promise<T> {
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
		return await read(readXml);
	} finally {
		zip.close();
	}
}
