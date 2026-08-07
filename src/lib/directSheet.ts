// src/lib/directSheet.ts
// Đọc Google Sheet trực tiếp qua Sheets API (service account), không qua backend.
import { getAccessToken } from './googleServiceAuth'

const READONLY_SCOPE = 'https://www.googleapis.com/auth/spreadsheets.readonly'
const WRITE_SCOPE = 'https://www.googleapis.com/auth/spreadsheets'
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

// ── Bài Viết column — nhiều bullet, mỗi bullet có [linkPost: url] ──────────

const POST_TEXT_COLUMN = 'bài viết'
const ENTITY_URN_COLUMN = 'entityurn'
const NAME_COLUMN = 'fullname' // Hoặc 'name' fallback
const MESSAGE_COLUMN = 'message'
const ACTIVITY_ID_BRACKET_RE = /\[activityId:\s*(urn:li:(activity|ugcPost|share):(\d+))\]/
const LINK_POST_RE = /\[linkPost:\s*(https?:\/\/[^\]\s]+)\]/
const ACTIVITY_ID_URL_RE = /urn:li:(activity|ugcPost|share):(\d+)/

export interface LikeableItem {
  rowIndex: number // 0-based data row (header đã bị loại)
  entityUrn: string
  snippet: string
  url: string
  activityId: string
  urnType: 'activity' | 'ugcPost' | 'share'
  name?: string    // Tên người đăng bài
  message?: string // Nội dung comment (từ cột "message")
}

/** Đọc rows, tách từng bullet trong cột "Bài Viết" có [activityId: urn:li:TYPE:ID]. */
export async function readLikeableItems(opts: {
  spreadsheetId: string
  gid?: number | null
}): Promise<LikeableItem[]> {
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
  const postIdx = header.indexOf(POST_TEXT_COLUMN)
  const entityIdx = header.indexOf(ENTITY_URN_COLUMN)
  const nameIdx = header.indexOf(NAME_COLUMN) >= 0 ? header.indexOf(NAME_COLUMN) : header.indexOf('name')
  const messageIdx = header.indexOf(MESSAGE_COLUMN)
  if (postIdx === -1) {
    throw new Error(`Không tìm thấy cột "Bài Viết" trong header: ${rows[0].join(', ')}`)
  }

  const items: LikeableItem[] = []
  for (let i = 1; i < rows.length; i++) {
    const cell = (rows[i][postIdx] ?? '').trim()
    if (!cell) continue
    const entityUrn = entityIdx >= 0 ? (rows[i][entityIdx] ?? '').trim() : ''
    const name = nameIdx >= 0 ? (rows[i][nameIdx] ?? '').trim() : ''
    const message = messageIdx >= 0 ? (rows[i][messageIdx] ?? '').trim() : ''

    // Split theo bullet • — mỗi phần là 1 bài viết
    const bullets = cell.split(/(?=•\s)/).map(s => s.trim()).filter(Boolean)

    for (const bullet of bullets) {
      // Ưu tiên [activityId: urn:li:TYPE:ID] nếu có
      const activityBracket = bullet.match(ACTIVITY_ID_BRACKET_RE)
      const linkPostMatch = bullet.match(LINK_POST_RE)
      const postUrl = linkPostMatch ? linkPostMatch[1] : ''

      let urnType: LikeableItem['urnType']
      let activityId: string

      if (activityBracket) {
        urnType = activityBracket[2] as LikeableItem['urnType']
        activityId = activityBracket[3]
      } else if (postUrl) {
        // Fallback: parse từ URL (format cũ)
        const urlMatch = postUrl.match(ACTIVITY_ID_URL_RE)
        if (!urlMatch) continue
        urnType = urlMatch[1] as LikeableItem['urnType']
        activityId = urlMatch[2]
      } else {
        continue
      }

      // Snippet: lấy text sau [linkPost: ...], bỏ các bracket metadata
      const rawSnippet = bullet
        .replace(/\[type:[^\]]*\]/g, '')
        .replace(/\[activityId:[^\]]*\]/g, '')
        .replace(/\[linkPost:[^\]]*\]/g, '')
        .replace(/^•\s*/, '')
        .trim()
      const snippet = rawSnippet.slice(0, 140) || postUrl

      items.push({
        rowIndex: i - 1,
        entityUrn,
        snippet,
        url: postUrl,
        activityId,
        urnType,
        name: name || undefined,
        message: message || undefined,
      })
    }
  }
  return items
}

// ── Connect V2 rows ───────────────────────────────────────────────────────────

export interface ConnectRow {
  index: number       // 1-based (row 0 = header)
  name: string
  firstName: string
  entityUrn: string
  connectStatus: string
  message: string
}

/** Đọc sheet và trả về các row cần connect (giống readLikeableItems nhưng cho Auto Connect V2). */
export async function readConnectRows(opts: {
  spreadsheetId: string
  gid?: number | null
  limit?: number | null
  colLinkedin?: string
  colMessage?: string
}): Promise<ConnectRow[]> {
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
  const allRows = data.values ?? []
  if (allRows.length < 2) return []

  const header = allRows[0].map(h => h.trim().toLowerCase())
  const colMsg  = (opts.colMessage  ?? 'connectmsg').toLowerCase()
  const idxEntityUrn     = header.indexOf('entityurn')
  const idxConnectStatus = header.indexOf('connect_status')
  const idxName          = header.indexOf('fullname') >= 0 ? header.indexOf('fullname') : header.indexOf('name')
  const idxFirstName     = header.indexOf('firstname')
  const idxMessage       = header.indexOf(colMsg)

  const limit = opts.limit ?? null
  const dataRows = allRows.slice(1, limit ? 1 + limit : undefined)

  return dataRows.map((row, i) => ({
    index: i + 1,
    name:          (idxName >= 0          ? row[idxName]          : '') ?? '',
    firstName:     (idxFirstName >= 0     ? row[idxFirstName]     : '') ?? '',
    entityUrn:     (idxEntityUrn >= 0     ? row[idxEntityUrn]     : '') ?? '',
    connectStatus: (idxConnectStatus >= 0 ? row[idxConnectStatus] : '') ?? '',
    message:       (idxMessage >= 0       ? row[idxMessage]       : '') ?? '',
  }))
}

// ── Ghi trực tiếp qua Sheets API (service account), không qua backend ─────────

function _colIndexToLetter(idx: number): string {
  let n = idx + 1
  let s = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    s = String.fromCharCode(65 + rem) + s
    n = Math.floor((n - 1) / 26)
  }
  return s
}

interface HeaderInfo {
  sheetName: string | null
  header: string[]
}

const _headerCache = new Map<string, HeaderInfo>()

async function _getHeaderInfo(spreadsheetId: string, gid: number | null | undefined, token: string): Promise<HeaderInfo> {
  const key = `${spreadsheetId}:${gid ?? ''}`
  const cached = _headerCache.get(key)
  if (cached) return cached

  const sheetName = gid ? await _sheetNameForGid(spreadsheetId, gid, token) : null
  const range = sheetName ? `'${sheetName}'!1:1` : '1:1'
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${spreadsheetId}/values/${encodeURIComponent(range)}`
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Sheets API HTTP ${res.status} — ${body.slice(0, 200)}`)
  }
  const data = await res.json() as { values?: string[][] }
  const header = (data.values?.[0] ?? []).map(h => (h ?? '').trim())
  const info: HeaderInfo = { sheetName, header }
  _headerCache.set(key, info)
  return info
}

/**
 * Ghi 1 hoặc nhiều cell của 1 dòng trực tiếp qua Sheets API (batchUpdate).
 * Tự tạo cột mới (thêm header) nếu `header` chưa tồn tại trong sheet.
 * `rowIndex` dùng cùng convention với ConnectRow.index (1-based, row 1 = header).
 */
export async function writeSheetCells(opts: {
  spreadsheetId: string
  gid?: number | null
  rowIndex: number
  cells: Array<{ header: string; value: string }>
}): Promise<void> {
  const token = await getAccessToken([WRITE_SCOPE])
  const key = `${opts.spreadsheetId}:${opts.gid ?? ''}`
  const info = await _getHeaderInfo(opts.spreadsheetId, opts.gid, token)
  const prefix = info.sheetName ? `'${info.sheetName}'!` : ''
  const sheetRow = opts.rowIndex + 1 // +1 vì row 1 là header

  const data: Array<{ range: string; values: string[][] }> = []

  for (const cell of opts.cells) {
    let colIdx = info.header.findIndex(h => h.toLowerCase() === cell.header.toLowerCase())
    if (colIdx === -1) {
      colIdx = info.header.length
      info.header.push(cell.header)
      _headerCache.set(key, info)
      data.push({ range: `${prefix}${_colIndexToLetter(colIdx)}1`, values: [[cell.header]] })
    }
    data.push({ range: `${prefix}${_colIndexToLetter(colIdx)}${sheetRow}`, values: [[cell.value]] })
  }

  const url = `https://sheets.googleapis.com/v4/spreadsheets/${opts.spreadsheetId}/values:batchUpdate`
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ valueInputOption: 'USER_ENTERED', data }),
  })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Sheets API HTTP ${res.status} — ${body.slice(0, 200)}`)
  }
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
