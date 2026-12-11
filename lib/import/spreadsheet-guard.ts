/**
 * Server-side file-type check for the Excel import routes (Secure Coding
 * Standard, File Upload Security: "accept only explicitly allowed file types
 * and validate file extensions and content types").
 *
 * The upload screens restrict the picker to .xlsx/.xls, but that is only a
 * browser hint -- a direct POST can send anything, and SheetJS will happily
 * parse CSV, HTML, SYLK and other text formats. So the route checks both the
 * extension and the file's leading bytes before handing it to XLSX.read:
 *   .xlsx -> a ZIP container, starts with "PK\x03\x04"
 *   .xls  -> an OLE2 compound file, starts with D0 CF 11 E0 A1 B1 1A E1
 */

const ZIP_MAGIC = [0x50, 0x4b, 0x03, 0x04]
const OLE2_MAGIC = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]

function startsWith(bytes: Uint8Array, magic: number[]): boolean {
  if (bytes.length < magic.length) return false
  return magic.every((b, i) => bytes[i] === b)
}

export const SPREADSHEET_TYPE_MESSAGE = 'Only Excel files (.xlsx or .xls) can be imported here.'

/**
 * Null when `fileName` + `bytes` look like a real Excel workbook, otherwise a
 * plain-English message for the user.
 */
export function spreadsheetFileProblem(fileName: string, bytes: Uint8Array): string | null {
  const name = fileName.trim().toLowerCase()
  if (name.endsWith('.xlsx')) {
    return startsWith(bytes, ZIP_MAGIC) ? null : SPREADSHEET_TYPE_MESSAGE
  }
  if (name.endsWith('.xls')) {
    return startsWith(bytes, OLE2_MAGIC) ? null : SPREADSHEET_TYPE_MESSAGE
  }
  return SPREADSHEET_TYPE_MESSAGE
}
