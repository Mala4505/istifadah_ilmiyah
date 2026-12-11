import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SPREADSHEET_TYPE_MESSAGE, spreadsheetFileProblem } from '@/lib/import/spreadsheet-guard'

const bytes = (...b: number[]) => new Uint8Array(b)
const ZIP = bytes(0x50, 0x4b, 0x03, 0x04, 0x14, 0x00)
const OLE2 = bytes(0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00)
const CSV = new TextEncoder().encode('ubbl,amount\n1,=cmd|calc\n')

describe('spreadsheetFileProblem', () => {
  it('accepts a real .xlsx fixture', () => {
    const file = readFileSync('test/budget-new.xlsx')
    expect(spreadsheetFileProblem('budget-new.xlsx', file)).toBeNull()
  })

  it('accepts .xlsx with a ZIP header and .xls with an OLE2 header, any case', () => {
    expect(spreadsheetFileProblem('Export.XLSX', ZIP)).toBeNull()
    expect(spreadsheetFileProblem('old.xls', OLE2)).toBeNull()
  })

  it('refuses a CSV or HTML file renamed to .xlsx / .xls', () => {
    expect(spreadsheetFileProblem('export.xlsx', CSV)).toBe(SPREADSHEET_TYPE_MESSAGE)
    expect(spreadsheetFileProblem('export.xls', new TextEncoder().encode('<table>'))).toBe(SPREADSHEET_TYPE_MESSAGE)
  })

  it('refuses a mismatched header (xlsx bytes named .xls and vice versa)', () => {
    expect(spreadsheetFileProblem('a.xls', ZIP)).toBe(SPREADSHEET_TYPE_MESSAGE)
    expect(spreadsheetFileProblem('a.xlsx', OLE2)).toBe(SPREADSHEET_TYPE_MESSAGE)
  })

  it('refuses other extensions and empty files', () => {
    expect(spreadsheetFileProblem('data.csv', ZIP)).toBe(SPREADSHEET_TYPE_MESSAGE)
    expect(spreadsheetFileProblem('a.xlsx', new Uint8Array())).toBe(SPREADSHEET_TYPE_MESSAGE)
  })
})
