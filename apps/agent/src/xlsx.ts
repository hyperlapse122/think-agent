import type { SaxesTagNS } from "saxes";
import {
	invalid,
	OFFICE_RELS_NS,
	PACKAGE_RELS_NS,
	parseXml,
	readOfficeArchive,
	STRICT_OFFICE_RELS_NS,
	TYPES_NS,
} from "./ooxml.ts";

const MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.";
const SPREADSHEET = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const STRICT_SPREADSHEET = "http://purl.oclc.org/ooxml/spreadsheetml/main";

export const XLSX_TYPE = `${MIME}sheet`;
export const XLSX_BYTES = 2 * 1024 * 1024;
export const XLSX_INPUT_BYTES = 8192;
const MAX_SHEETS = 32;
const MAX_STRINGS = 4096;
const MAX_ROW = 1_048_576;
const MAX_COLUMN = 16_384;
const encoder = new TextEncoder();

type Relationship = { type: string; target: string; mode?: string };
type Sheet = { id: string; name: string; visible: boolean };
type Cell = { address: string; type: string; formula: boolean; value: string };

function relationshipType(type: string, name: string) {
	return type === `${OFFICE_RELS_NS}/${name}` || type === `${STRICT_OFFICE_RELS_NS}/${name}`;
}

function partPath(relationship: Relationship, directory: string) {
	const { target, mode } = relationship;
	if (mode !== undefined && mode !== "Internal") {
		invalid();
	}
	const part = (target.startsWith("/") ? target.slice(1) : directory + target).split("/");
	if (part.some((segment) => !/^[\w.-]+$/u.test(segment) || segment === "." || segment === "..")) {
		invalid();
	}
	return part.join("/");
}

function relationships(bytes: Uint8Array) {
	const parts = new Map<string, Relationship>();
	parseXml(bytes, ({ uri, local, attributes }, depth) => {
		if (depth === 1 && (uri !== PACKAGE_RELS_NS || local !== "Relationships")) {
			invalid();
		}
		if (depth === 2 && uri === PACKAGE_RELS_NS && local === "Relationship") {
			const id = attributes.Id?.value;
			const type = attributes.Type?.value;
			const target = attributes.Target?.value;
			if (!id || !type || !target || parts.has(id)) {
				invalid();
			}
			parts.set(id, { type, target, mode: attributes.TargetMode?.value });
		}
	});
	return parts;
}

function contentTypes(bytes: Uint8Array) {
	const types = new Map<string, string>();
	parseXml(bytes, ({ uri, local, attributes }, depth) => {
		if (depth === 1 && (uri !== TYPES_NS || local !== "Types")) {
			invalid();
		}
		if (depth === 2 && uri === TYPES_NS && local === "Override") {
			const name = attributes.PartName?.value;
			const type = attributes.ContentType?.value;
			if (!name?.startsWith("/") || !type || types.has(name)) {
				invalid();
			}
			types.set(name, type);
		}
	});
	return types;
}

function optionalPart(parts: Map<string, Relationship>, kind: string) {
	const matches = [...parts.values()].filter(({ type }) => relationshipType(type, kind));
	if (matches.length > 1) {
		invalid();
	}
	return matches[0];
}

function spreadsheet(
	bytes: Uint8Array,
	root: string,
	open: (path: string, tag: SaxesTagNS) => void,
	close: (path: string) => void = () => {},
	text: (path: string, value: string) => void = () => {},
) {
	let namespace: string;
	const paths: Array<string> = [];
	parseXml(
		bytes,
		(tag, depth) => {
			const { local, uri } = tag;
			if (depth === 1) {
				if (local !== root || (uri !== SPREADSHEET && uri !== STRICT_SPREADSHEET)) {
					invalid();
				}
				namespace = uri;
				paths.push("/");
				return;
			}
			const parent = paths.at(-1);
			const path = parent && uri === namespace ? `${parent}${local}/` : "";
			paths.push(path);
			if (path) {
				open(path, tag);
			}
		},
		{
			close: () => close(paths.pop() ?? ""),
			text: (value) => text(paths.at(-1) ?? "", value),
		},
	);
}

function workbookSheets(bytes: Uint8Array) {
	const sheets: Array<Sheet> = [];
	spreadsheet(bytes, "workbook", (path, { attributes }) => {
		if (path !== "/sheets/sheet/") {
			return;
		}
		const id = Object.values(attributes).find(
			({ local, uri }) =>
				local === "id" && (uri === OFFICE_RELS_NS || uri === STRICT_OFFICE_RELS_NS),
		)?.value;
		const name = attributes.name?.value;
		const state = attributes.state?.value ?? "visible";
		if (
			!id ||
			!name ||
			name.length > 31 ||
			sheets.length >= MAX_SHEETS ||
			!["visible", "hidden", "veryHidden"].includes(state)
		) {
			invalid();
		}
		sheets.push({ id, name, visible: state === "visible" });
	});
	return sheets;
}

function sharedStrings(bytes: Uint8Array) {
	const strings: Array<string> = [];
	let value = "";
	spreadsheet(
		bytes,
		"sst",
		(path) => {
			if (path === "/si/") {
				value = "";
			}
		},
		(path) => {
			if (path === "/si/") {
				if (strings.length >= MAX_STRINGS) {
					invalid();
				}
				strings.push(value);
			}
		},
		(path, text) => {
			if (path === "/si/t/" || path === "/si/r/t/") {
				value += text;
			}
		},
	);
	return strings;
}

function columnName(column: number): string {
	const letter = String.fromCharCode(65 + ((column - 1) % 26));
	return column <= 26 ? letter : columnName(Math.floor((column - 1) / 26)) + letter;
}

function renderedCell({ type, formula, value }: Cell, strings: Array<string>) {
	if (formula || !value) {
		return;
	}
	switch (type) {
		case "s": {
			const shared = /^(?:0|[1-9][0-9]{0,3})$/u.test(value) ? strings[Number(value)] : undefined;
			if (shared === undefined || shared.length > XLSX_INPUT_BYTES) {
				invalid();
			}
			return shared ? JSON.stringify(shared) : undefined;
		}
		case "inlineStr":
			return JSON.stringify(value);
		case "n":
			if (!/^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[Ee][+-]?[0-9]+)?$/u.test(value)) {
				invalid();
			}
			return value;
		case "b":
			if (value !== "0" && value !== "1") {
				invalid();
			}
			return value === "1" ? "true" : "false";
	}
}

function worksheetValues(bytes: Uint8Array, strings: Array<string>, emit: (line: string) => void) {
	const rowPath = "/sheetData/row/";
	const cellPath = `${rowPath}c/`;
	let row = 0;
	let column = 0;
	let cell: Cell | undefined;
	spreadsheet(
		bytes,
		"worksheet",
		(path, { attributes }) => {
			switch (path) {
				case rowPath: {
					const address = attributes.r?.value;
					const nextRow = address === undefined ? row + 1 : Number(address);
					if (
						(address !== undefined && !/^[1-9][0-9]{0,6}$/u.test(address)) ||
						nextRow <= row ||
						nextRow > MAX_ROW
					) {
						invalid();
					}
					row = nextRow;
					column = 0;
					break;
				}
				case cellPath: {
					const address = attributes.r?.value ?? `${columnName(column + 1)}${row}`;
					const match = /^([A-Z]{1,3})([1-9][0-9]{0,6})$/u.exec(address);
					if (!match?.[1] || Number(match[2]) !== row) {
						invalid();
					}
					let nextColumn = 0;
					for (const letter of match[1]) {
						nextColumn = nextColumn * 26 + letter.charCodeAt(0) - 64;
					}
					if (nextColumn <= column || nextColumn > MAX_COLUMN) {
						invalid();
					}
					column = nextColumn;
					cell = { address, type: attributes.t?.value ?? "n", formula: false, value: "" };
					break;
				}
				case `${cellPath}f/`:
					if (cell) {
						cell.formula = true;
					}
					break;
			}
		},
		(path) => {
			if (path === cellPath && cell) {
				const rendered = renderedCell(cell, strings);
				if (rendered !== undefined) {
					emit(`${cell.address} = ${rendered}`);
				}
				cell = undefined;
			}
		},
		(path, value) => {
			if (!cell || cell.formula) {
				return;
			}
			const inline = cell.type === "inlineStr";
			if (
				(inline && (path === `${cellPath}is/t/` || path === `${cellPath}is/r/t/`)) ||
				(!inline && path === `${cellPath}v/`)
			) {
				cell.value += value;
				if (cell.value.length > XLSX_INPUT_BYTES) {
					invalid();
				}
			}
		},
	);
}

export async function extractXlsx(bytes: Uint8Array, remaining: number) {
	return readOfficeArchive(bytes, async (readXml) => {
		const types = contentTypes(await readXml("[Content_Types].xml"));
		const book = optionalPart(relationships(await readXml("_rels/.rels")), "officeDocument");
		if (!book) {
			invalid();
		}
		const readTyped = (path: string, type: string) => {
			if (types.get(`/${path}`) !== MIME + type) {
				invalid();
			}
			return readXml(path);
		};
		const workbook = partPath(book, "");
		const sheets = workbookSheets(await readTyped(workbook, "sheet.main+xml"));
		const separator = workbook.lastIndexOf("/") + 1;
		const directory = workbook.slice(0, separator);
		const parts = relationships(
			await readXml(`${directory}_rels/${workbook.slice(separator)}.rels`),
		);
		const seen = new Set<string>();
		const visible: Array<{ name: string; part: string }> = [];
		for (const { id, name, visible: show } of sheets) {
			const relation = parts.get(id);
			if (!relation) {
				invalid();
			}
			const part = partPath(relation, directory);
			const key = part.toLowerCase();
			if (seen.has(key)) {
				invalid();
			}
			seen.add(key);
			if (show && relationshipType(relation.type, "worksheet")) {
				visible.push({ name, part });
			}
		}

		const stringsPart = optionalPart(parts, "sharedStrings");
		const strings = stringsPart
			? sharedStrings(await readTyped(partPath(stringsPart, directory), "sharedStrings+xml"))
			: [];
		const lines: Array<string> = [];
		const emit = (line: string) => {
			remaining -= encoder.encode(line).byteLength + (lines.length ? 1 : 0);
			if (remaining < 0) {
				invalid();
			}
			lines.push(line);
		};
		let hasValues = false;
		for (const { name, part } of visible) {
			emit(`Sheet ${JSON.stringify(name)}`);
			worksheetValues(await readTyped(part, "worksheet+xml"), strings, (line) => {
				hasValues = true;
				emit(line);
			});
		}
		if (!hasValues) {
			invalid();
		}
		return lines.join("\n");
	});
}
