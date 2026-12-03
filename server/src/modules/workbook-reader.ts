/** Read a validated XLSX package into ExcelJS without rewriting the source file. */
import ExcelJS from 'exceljs';
import type JSZip from 'jszip';

export interface WorkbookReadResult {
  workbook: ExcelJS.Workbook;
  compatibility?: 'mixed_shared_string_prefix';
}

async function importWorkbook(bytes: Buffer): Promise<ExcelJS.Workbook> {
  const workbook = new ExcelJS.Workbook();
  await workbook.xlsx.load(bytes as unknown as Parameters<typeof workbook.xlsx.load>[0]);
  return workbook;
}

export async function readCompatibleWorkbook(bytes: Buffer, zip: JSZip): Promise<WorkbookReadResult> {
  try {
    return { workbook: await importWorkbook(bytes) };
  } catch (error) {
    // ExcelJS 4 sets its model to a string for a direct <t>, then tries to
    // attach richText when the next <r> closes. Preserve a nonempty prefix as a run.
    const shared = zip.file('xl/sharedStrings.xml');
    if (!shared || !(error instanceof Error) || !/Cannot create property 'richText' on string/.test(error.message)) throw error;
    const xml = await shared.async('string');
    const normalized = xml.replace(/(<si\b[^>]*>\s*)(<t(?:\s[^>]*)?>([^<]*)<\/t>|<t(?:\s[^>]*)?\s*\/>)(?=\s*<r(?:\s|>))/g,
      (_match, opening: string, textNode: string, text: string | undefined) => opening + (text ? '<r>' + textNode + '</r>' : ''));
    if (normalized === xml) throw error;
    zip.file('xl/sharedStrings.xml', normalized);
    const repaired = await zip.generateAsync({ type: 'nodebuffer', compression: 'STORE' });
    return { workbook: await importWorkbook(repaired), compatibility: 'mixed_shared_string_prefix' };
  }
}
