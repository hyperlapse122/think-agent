import { zipFixture } from "./zip-fixture.ts";
import type { Part } from "./zip-fixture.ts";

const NS = "http://schemas.openxmlformats.org/spreadsheetml/2006/main";
const OFFICE = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const TYPES = "http://schemas.openxmlformats.org/package/2006/content-types";
const MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.";

export function worksheet(rows: string, extra = "") {
	return `<worksheet xmlns="${NS}"><dimension ref="A1:XFD1048576"/><sheetData>${rows}</sheetData>${extra}</worksheet>`;
}

export function xlsx({
	sheet = worksheet('<row r="1"><c r="A1" t="inlineStr"><is><t>Hello 안녕</t></is></c></row>'),
	sheetPart = {},
	shared = '<si><r><t>Hello &amp; </t></r><r><t>안녕</t></r><rPh sb="0" eb="1"><t>phonetic</t></rPh></si>',
	visibleTarget = "worksheets/sheet1.xml",
	visibleMode = "",
	workbookType = `${MIME}sheet.main+xml`,
	extra = [],
}: {
	sheet?: string;
	sheetPart?: Partial<Part>;
	shared?: string;
	visibleTarget?: string;
	visibleMode?: string;
	workbookType?: string;
	extra?: Array<Part>;
} = {}) {
	return zipFixture([
		{
			name: "[Content_Types].xml",
			text: `<Types xmlns="${TYPES}">
<Override PartName="/xl/workbook.xml" ContentType="${workbookType}"/>
<Override PartName="/xl/worksheets/sheet1.xml" ContentType="${MIME}worksheet+xml"/>
<Override PartName="/xl/worksheets/sheet2.xml" ContentType="${MIME}worksheet+xml"/>
<Override PartName="/xl/strings.xml" ContentType="${MIME}sharedStrings+xml"/>
</Types>`,
		},
		{
			name: "_rels/.rels",
			text: `<Relationships xmlns="${RELS}"><Relationship Id="book" Type="${OFFICE}/officeDocument" Target="/xl/workbook.xml"/></Relationships>`,
		},
		{
			name: "xl/workbook.xml",
			text: `<workbook xmlns="${NS}" xmlns:r="${OFFICE}"><sheets>
<sheet name="Summary 요약" sheetId="1" r:id="visible"/>
<sheet name="Secret income" sheetId="2" r:id="hidden" state="hidden"/>
<sheet name="Secret payroll" sheetId="3" r:id="veryHidden" state="veryHidden"/>
</sheets></workbook>`,
		},
		{
			name: "xl/_rels/workbook.xml.rels",
			text: `<Relationships xmlns="${RELS}">
<Relationship Id="visible" Type="${OFFICE}/worksheet" Target="${visibleTarget}" ${visibleMode}/>
<Relationship Id="hidden" Type="${OFFICE}/worksheet" Target="/xl/worksheets/sheet2.xml"/>
<Relationship Id="veryHidden" Type="${OFFICE}/worksheet" Target="worksheets/sheet3.xml"/>
<Relationship Id="strings" Type="${OFFICE}/sharedStrings" Target="/xl/strings.xml"/>
<Relationship Id="outside" Type="${OFFICE}/externalLink" Target="https://external.test/" TargetMode="External"/>
</Relationships>`,
		},
		{ name: "xl/worksheets/sheet1.xml", text: sheet, ...sheetPart },
		{
			name: "xl/worksheets/sheet2.xml",
			text: worksheet('<row r="1"><c r="A1" t="inlineStr"><is><t>Secret amount</t></is></c></row>'),
		},
		{ name: "xl/worksheets/sheet3.xml", text: "Hidden worksheet is never opened" },
		{ name: "xl/strings.xml", text: `<sst xmlns="${NS}" count="987654321">${shared}</sst>` },
		...extra,
	]);
}
