import { Buffer } from "node:buffer";
import { crc32, deflateRawSync } from "node:zlib";

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";
const RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const DOC = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";

type Part = {
	name: string;
	text: string;
	flags?: number;
	stored?: boolean;
	truncate?: boolean;
	expanded?: number;
	crc?: number;
};

export function article(body: string) {
	return `<w:document xmlns:w="${WORD}"><w:body>${body}</w:body></w:document>`;
}

export function para(text: string) {
	return `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
}

export function docx(
	xml = article(para("Hello 안녕하세요")),
	{
		type = DOC,
		main = {},
		extra = [],
	}: { type?: string; main?: Partial<Part>; extra?: Array<Part> } = {},
) {
	const parts: Array<Part> = [
		{
			name: "[Content_Types].xml",
			text: `<Types xmlns="${TYPES}"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Override PartName="/word/document.xml" ContentType="${type}"/></Types>`,
		},
		{
			name: "_rels/.rels",
			text: `<Relationships xmlns="${RELS}"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
		},
		{ name: "word/document.xml", text: xml, ...main },
		...extra,
	];
	const locals: Array<Buffer> = [];
	const directory: Array<Buffer> = [];
	let offset = 0;
	for (const part of parts) {
		const payload = Buffer.from(part.text);
		const name = Buffer.from(part.name);
		const data = part.stored ? payload : deflateRawSync(payload);
		const compressed = part.truncate ? data.subarray(0, -2) : data;
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04_03_4b_50);
		local.writeUInt16LE(20, 4);
		local.writeUInt16LE(part.flags ?? 0, 6);
		local.writeUInt16LE(part.stored ? 0 : 8, 8);
		local.writeUInt32LE(part.crc ?? crc32(payload), 14);
		local.writeUInt32LE(compressed.length, 18);
		local.writeUInt32LE(part.expanded ?? payload.length, 22);
		local.writeUInt16LE(name.length, 26);
		locals.push(local, name, compressed);
		const central = Buffer.alloc(46);
		central.writeUInt32LE(0x02_01_4b_50);
		central.writeUInt16LE(20, 4);
		local.copy(central, 6, 4, 28);
		central.writeUInt32LE(offset, 42);
		directory.push(central, name);
		offset += local.length + name.length + compressed.length;
	}
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06_05_4b_50);
	end.writeUInt16LE(parts.length, 8);
	end.writeUInt16LE(parts.length, 10);
	end.writeUInt32LE(
		directory.reduce((size, bytes) => size + bytes.length, 0),
		12,
	);
	end.writeUInt32LE(offset, 16);
	return Buffer.concat([...locals, ...directory, end]);
}
