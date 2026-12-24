import type { SaxesTagNS } from "saxes";
import {
	invalid,
	readOfficeArchive,
	parseXml,
	TYPES_NS,
	PACKAGE_RELS_NS,
	OFFICE_RELS_NS,
	STRICT_OFFICE_RELS_NS,
} from "./ooxml.ts";

export const DOCX_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
export const DOCX_BYTES = 2 * 1024 * 1024;
export const DOCX_INPUT_BYTES = 8192;
const MAIN = "word/document.xml";
const MAIN_TYPE = `${DOCX_TYPE}.main+xml`;
const WORD_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";
const STRICT_WORD_NS = "http://purl.oclc.org/ooxml/wordprocessingml/main";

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
	return readOfficeArchive(bytes, async (readXml) => {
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
				if (
					type !== `${OFFICE_RELS_NS}/officeDocument` &&
					type !== `${STRICT_OFFICE_RELS_NS}/officeDocument`
				) {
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
	});
}
