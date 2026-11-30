import { strToU8, zipSync } from 'fflate';

/**
 * A small writer for .xlsx workbooks (Office Open XML), enough for the
 * Financial Log: several sheets, inline strings, numbers, dates, formulas with
 * their computed values cached, a fixed set of styles, column widths, a frozen
 * header row, one AutoFilter per sheet and external hyperlinks.
 *
 * Hand-rolled over fflate rather than pulling in a spreadsheet library: the
 * format needed here is small, and every new dependency is supply-chain
 * surface.
 *
 * Formulas carry the value the server computed, so the file reads correctly in
 * viewers that never recalculate (previews, mail clients); Excel recalculates
 * everything on open anyway (`fullCalcOnLoad`).
 */

export type XlsxStyle =
  | 'text'
  | 'header'
  | 'money'
  | 'moneyTotal'
  | 'int'
  | 'intTotal'
  | 'hours'
  | 'hoursTotal'
  | 'pct'
  | 'pctTotal'
  | 'date'
  | 'title'
  | 'note'
  | 'bold'
  | 'link'
  | 'totalLabel'
  | 'good'
  | 'bad'
  | 'section'
  | 'wrap';

const STYLE_INDEX: Record<XlsxStyle, number> = {
  text: 0,
  header: 1,
  money: 2,
  moneyTotal: 3,
  int: 4,
  intTotal: 5,
  hours: 6,
  hoursTotal: 7,
  pct: 8,
  pctTotal: 9,
  date: 10,
  title: 11,
  note: 12,
  bold: 13,
  link: 14,
  totalLabel: 15,
  good: 16,
  bad: 17,
  section: 18,
  wrap: 19,
};

export type XlsxValue = string | number | boolean | Date | null | undefined;

export interface XlsxCellObject {
  /** The value, or for a formula the value it computes to. */
  v?: XlsxValue;
  /** Formula without the leading "=". */
  f?: string;
  s?: XlsxStyle;
  /** External link opened from this cell. */
  link?: string;
}

export type XlsxCell = XlsxValue | XlsxCellObject;

export interface XlsxSheet {
  name: string;
  /** Column widths in characters, from column A. */
  widths?: number[];
  rows: XlsxCell[][];
  /** Rows above this 1-based row stay in view while scrolling. */
  freezeBelowRow?: number;
  /** AutoFilter range, e.g. "A4:K120". */
  autoFilter?: string;
}

const isCellObject = (c: XlsxCell): c is XlsxCellObject =>
  c !== null && typeof c === 'object' && !(c instanceof Date);

/** "A", "B", … "Z", "AA", … for a 0-based column index. */
export function colName(index: number): string {
  let n = index + 1;
  let name = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    name = String.fromCharCode(65 + r) + name;
    n = Math.floor((n - 1) / 26);
  }
  return name;
}

/** A1-style reference for a 0-based column and 1-based row. */
export const ref = (col: number, row: number) => `${colName(col)}${row}`;

/** A sheet name quoted for use inside a formula. */
export const sheetRef = (name: string) => `'${name.replace(/'/g, "''")}'`;

/** A string literal inside a formula. */
export const fStr = (s: string) => `"${s.replace(/"/g, '""')}"`;

const MS_PER_DAY = 86_400_000;

/**
 * Excel's serial date for a JS date, read in the server's local time — the
 * same calendar the Financial Summary's year boundaries use.
 */
export function excelDate(d: Date): number {
  const local = Date.UTC(
    d.getFullYear(),
    d.getMonth(),
    d.getDate(),
    d.getHours(),
    d.getMinutes(),
    d.getSeconds(),
  );
  return local / MS_PER_DAY + 25569;
}

const escapeXml = (s: string) =>
  s
    // Characters XML 1.0 cannot carry at all.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F￾￿]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

/** Excel caps a cell at 32,767 characters. */
const cellText = (s: string) =>
  escapeXml(s.length > 32_000 ? s.slice(0, 32_000) : s);

function cellXml(cell: XlsxCell, r: string): string {
  const obj = isCellObject(cell) ? cell : { v: cell };
  const value = obj.v;
  const s = obj.s ?? (value instanceof Date ? 'date' : undefined);
  const sAttr = s && STYLE_INDEX[s] ? ` s="${STYLE_INDEX[s]}"` : '';

  if (obj.f) {
    const f = `<f>${escapeXml(obj.f)}</f>`;
    if (typeof value === 'string') {
      return `<c r="${r}"${sAttr} t="str">${f}<v>${cellText(value)}</v></c>`;
    }
    if (typeof value === 'boolean') {
      return `<c r="${r}"${sAttr} t="b">${f}<v>${value ? 1 : 0}</v></c>`;
    }
    const num = value instanceof Date ? excelDate(value) : value;
    return typeof num === 'number' && Number.isFinite(num)
      ? `<c r="${r}"${sAttr}>${f}<v>${num}</v></c>`
      : `<c r="${r}"${sAttr}>${f}</c>`;
  }

  if (value === null || value === undefined || value === '') {
    return sAttr ? `<c r="${r}"${sAttr}/>` : '';
  }
  if (value instanceof Date) {
    return `<c r="${r}"${sAttr}><v>${excelDate(value)}</v></c>`;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
      ? `<c r="${r}"${sAttr}><v>${value}</v></c>`
      : '';
  }
  if (typeof value === 'boolean') {
    return `<c r="${r}"${sAttr} t="b"><v>${value ? 1 : 0}</v></c>`;
  }
  return `<c r="${r}"${sAttr} t="inlineStr"><is><t xml:space="preserve">${cellText(value)}</t></is></c>`;
}

function sheetXml(sheet: XlsxSheet, selected: boolean) {
  const links: { ref: string; target: string }[] = [];
  let maxCol = 0;

  const rowsXml = sheet.rows
    .map((row, ri) => {
      const r = ri + 1;
      maxCol = Math.max(maxCol, row.length);
      const cells = row
        .map((cell, ci) => {
          const at = ref(ci, r);
          if (isCellObject(cell) && cell.link)
            links.push({ ref: at, target: cell.link });
          return cellXml(cell, at);
        })
        .join('');
      return cells ? `<row r="${r}">${cells}</row>` : '';
    })
    .join('');

  const lastRef = ref(Math.max(maxCol - 1, 0), Math.max(sheet.rows.length, 1));
  const freeze = sheet.freezeBelowRow
    ? `<pane ySplit="${sheet.freezeBelowRow - 1}" topLeftCell="A${sheet.freezeBelowRow}" activePane="bottomLeft" state="frozen"/>` +
      `<selection pane="bottomLeft" activeCell="A${sheet.freezeBelowRow}" sqref="A${sheet.freezeBelowRow}"/>`
    : '';
  const cols = sheet.widths?.length
    ? `<cols>${sheet.widths
        .map(
          (w, i) =>
            `<col min="${i + 1}" max="${i + 1}" width="${w}" customWidth="1"/>`,
        )
        .join('')}</cols>`
    : '';
  const hyperlinks = links.length
    ? `<hyperlinks>${links
        .map((l, i) => `<hyperlink ref="${l.ref}" r:id="rId${i + 1}"/>`)
        .join('')}</hyperlinks>`
    : '';

  const xml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
    '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    `<dimension ref="A1:${lastRef}"/>` +
    `<sheetViews><sheetView workbookViewId="0"${selected ? ' tabSelected="1"' : ''}>${freeze}</sheetView></sheetViews>` +
    '<sheetFormatPr defaultRowHeight="15"/>' +
    cols +
    `<sheetData>${rowsXml}</sheetData>` +
    (sheet.autoFilter ? `<autoFilter ref="${sheet.autoFilter}"/>` : '') +
    hyperlinks +
    '<pageMargins left="0.5" right="0.5" top="0.75" bottom="0.75" header="0.3" footer="0.3"/>' +
    '<pageSetup orientation="landscape" fitToWidth="1" fitToHeight="0"/>' +
    '</worksheet>';

  const rels = links.length
    ? '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      links
        .map(
          (l, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink" Target="${escapeXml(l.target)}" TargetMode="External"/>`,
        )
        .join('') +
      '</Relationships>'
    : null;

  return { xml, rels };
}

const MONEY = '&quot;$&quot;#,##0.00;-&quot;$&quot;#,##0.00';

const STYLES_XML =
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
  '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
  '<numFmts count="4">' +
  `<numFmt numFmtId="164" formatCode="${MONEY}"/>` +
  '<numFmt numFmtId="165" formatCode="yyyy-mm-dd"/>' +
  '<numFmt numFmtId="166" formatCode="#,##0.00"/>' +
  '<numFmt numFmtId="167" formatCode="0.0%"/>' +
  '</numFmts>' +
  '<fonts count="8">' +
  '<font><sz val="11"/><name val="Calibri"/><family val="2"/></font>' + // 0 regular
  '<font><b/><sz val="11"/><name val="Calibri"/><family val="2"/></font>' + // 1 bold
  '<font><b/><sz val="14"/><name val="Calibri"/><family val="2"/></font>' + // 2 title
  '<font><i/><sz val="10"/><color rgb="FF6B7280"/><name val="Calibri"/><family val="2"/></font>' + // 3 note
  '<font><u/><sz val="11"/><color rgb="FF0563C1"/><name val="Calibri"/><family val="2"/></font>' + // 4 link
  '<font><b/><sz val="11"/><color rgb="FFFFFFFF"/><name val="Calibri"/><family val="2"/></font>' + // 5 header
  '<font><b/><sz val="11"/><color rgb="FF15803D"/><name val="Calibri"/><family val="2"/></font>' + // 6 good
  '<font><b/><sz val="11"/><color rgb="FFB91C1C"/><name val="Calibri"/><family val="2"/></font>' + // 7 bad
  '</fonts>' +
  '<fills count="4">' +
  '<fill><patternFill patternType="none"/></fill>' +
  '<fill><patternFill patternType="gray125"/></fill>' +
  '<fill><patternFill patternType="solid"><fgColor rgb="FF1F2937"/><bgColor indexed="64"/></patternFill></fill>' + // 2 header
  '<fill><patternFill patternType="solid"><fgColor rgb="FFF3F4F6"/><bgColor indexed="64"/></patternFill></fill>' + // 3 total
  '</fills>' +
  '<borders count="2">' +
  '<border><left/><right/><top/><bottom/><diagonal/></border>' +
  '<border><left/><right/><top style="thin"><color rgb="FF9CA3AF"/></top><bottom/><diagonal/></border>' +
  '</borders>' +
  '<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>' +
  '<cellXfs count="20">' +
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>' + // 0 text
  '<xf numFmtId="0" fontId="5" fillId="2" borderId="0" xfId="0" applyFont="1" applyFill="1" applyAlignment="1"><alignment vertical="center" wrapText="1"/></xf>' + // 1 header
  '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' + // 2 money
  '<xf numFmtId="164" fontId="1" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>' + // 3 moneyTotal
  '<xf numFmtId="1" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' + // 4 int
  '<xf numFmtId="1" fontId="1" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>' + // 5 intTotal
  '<xf numFmtId="166" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' + // 6 hours
  '<xf numFmtId="166" fontId="1" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>' + // 7 hoursTotal
  '<xf numFmtId="167" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>' + // 8 pct
  '<xf numFmtId="167" fontId="1" fillId="3" borderId="1" xfId="0" applyNumberFormat="1" applyFont="1" applyFill="1" applyBorder="1"/>' + // 9 pctTotal
  '<xf numFmtId="165" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1" applyAlignment="1"><alignment horizontal="left"/></xf>' + // 10 date
  '<xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1"/>' + // 11 title
  '<xf numFmtId="0" fontId="3" fillId="0" borderId="0" xfId="0" applyFont="1"/>' + // 12 note
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' + // 13 bold
  '<xf numFmtId="0" fontId="4" fillId="0" borderId="0" xfId="0" applyFont="1"/>' + // 14 link
  '<xf numFmtId="0" fontId="1" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>' + // 15 totalLabel
  '<xf numFmtId="0" fontId="6" fillId="0" borderId="0" xfId="0" applyFont="1"/>' + // 16 good
  '<xf numFmtId="0" fontId="7" fillId="0" borderId="0" xfId="0" applyFont="1"/>' + // 17 bad
  '<xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1"/>' + // 18 section
  '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0" applyAlignment="1"><alignment vertical="top" wrapText="1"/></xf>' + // 19 wrap
  '</cellXfs>' +
  '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>' +
  '</styleSheet>';

/** Builds the .xlsx file for the given sheets. */
export function buildXlsx(sheets: XlsxSheet[]): Uint8Array {
  const files: Record<string, Uint8Array> = {};
  const n = sheets.length;

  files['[Content_Types].xml'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      sheets
        .map(
          (_, i) =>
            `<Override PartName="/xl/worksheets/sheet${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
        )
        .join('') +
      '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
      '</Types>',
  );

  files['_rels/.rels'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>',
  );

  // Excel keeps an AutoFilter's range in a hidden name as well as on the sheet.
  const filterNames = sheets
    .map((s, i) => {
      if (!s.autoFilter) return '';
      const [a, b] = s.autoFilter.split(':');
      const abs = (r: string) => r.replace(/^([A-Z]+)(\d+)$/, '$$$1$$$2');
      return `<definedName name="_xlnm._FilterDatabase" localSheetId="${i}" hidden="1">${escapeXml(
        `${sheetRef(s.name)}!${abs(a)}:${abs(b)}`,
      )}</definedName>`;
    })
    .join('');

  files['xl/workbook.xml'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<bookViews><workbookView activeTab="0"/></bookViews>' +
      `<sheets>${sheets
        .map(
          (s, i) =>
            `<sheet name="${escapeXml(s.name.slice(0, 31))}" sheetId="${i + 1}" r:id="rId${i + 1}"/>`,
        )
        .join('')}</sheets>` +
      (filterNames ? `<definedNames>${filterNames}</definedNames>` : '') +
      '<calcPr calcId="191029" fullCalcOnLoad="1"/>' +
      '</workbook>',
  );

  files['xl/_rels/workbook.xml.rels'] = strToU8(
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      sheets
        .map(
          (_, i) =>
            `<Relationship Id="rId${i + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${i + 1}.xml"/>`,
        )
        .join('') +
      `<Relationship Id="rId${n + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
      '</Relationships>',
  );

  files['xl/styles.xml'] = strToU8(STYLES_XML);

  sheets.forEach((sheet, i) => {
    const { xml, rels } = sheetXml(sheet, i === 0);
    files[`xl/worksheets/sheet${i + 1}.xml`] = strToU8(xml);
    if (rels)
      files[`xl/worksheets/_rels/sheet${i + 1}.xml.rels`] = strToU8(rels);
  });

  return zipSync(files, { level: 6 });
}
