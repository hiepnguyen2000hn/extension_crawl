// src/lib/directSheet.ts
// Đọc Google Sheet trực tiếp qua Sheets API (service account), không qua backend.
import { getAccessToken } from './googleServiceAuth'

const READONLY_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly'
const POST_COLUMNS = ['urlpost1', 'urlpost2', 'urlpost3']

export interface SheetPostRow {
  index: number // 0-based data row index (header đã bị loại)
  urls: string[]
}

/** Đọc rows của 1 spreadsheet và tách url từ cột urlPost1/urlPost2/urlPost3. */
export async function readPostUrls(opts: {
  spreadsheetId: string
  gid?: number | null
}): Promise<SheetPostRow[]> {
  const token = await getAccessToken([READONLY_SCOPE])

  const sheetName = opts.gid ? await _sheetNameForGid(opts.spreadsheetId, opts.gid, token) : null
  const range = sheetName ? `'${sheetName}'` : 'A:ZZ'

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${opts.spreadsheetId}/values/${encodeURIComponent(range)}`
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Sheets API HTTP ${res.status} — ${body.slice(0, 200)}`)
  }
  const data = await res.json() as { values?: string[][] }
  const rows = data.values ?? []
  if (rows.length < 2) return []

  const header = rows[0].map(h => h.trim().toLowerCase())
  const colIdx = POST_COLUMNS.map(name => header.indexOf(name))
  if (colIdx.every(i => i === -1)) {
    throw new Error(`Không tìm thấy cột urlPost1/urlPost2/urlPost3 trong header: ${rows[0].join(', ')}`)
  }

  const result: SheetPostRow[] = []
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i]
    const urls = colIdx
      .map(idx => (idx >= 0 ? (row[idx] ?? '').trim() : ''))
      .filter(v => v.length > 0)
    if (urls.length > 0) result.push({ index: i - 1, urls })
  }
  return result
}

async function _sheetNameForGid(spreadsheetId: string, gid: number, token: string): Promise<string | null> {
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}?fields=sheets.properties`,
    { headers: { Authorization: `Bearer ${token}` } },
  )
  if (!res.ok) return null
  const data = await res.json() as { sheets?: Array<{ properties: { sheetId: number; title: string } }> }
  return data.sheets?.find(s => s.properties.sheetId === gid)?.properties.title ?? null
}
