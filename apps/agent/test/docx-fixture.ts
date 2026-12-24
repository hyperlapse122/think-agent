import { zipFixture } from "./zip-fixture.ts";
import type { Part } from "./zip-fixture.ts";

const WORD = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";
const RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const DOC = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml";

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
	return zipFixture(parts);
}
