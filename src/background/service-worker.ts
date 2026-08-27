// Background Service Worker — Crawl Linked
import { readPostUrls, readLikeableItems, readConnectRows, writeSheetCells } from '../lib/directSheet'

// ── Side Panel: click icon → mở panel bên phải ───────────────────────────────
chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {})


// ── Network request logging ───────────────────────────────────────────────────
chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    chrome.storage.session.get(['networkLog'], (result) => {
      const log: chrome.webRequest.WebRequestDetails[] = result.networkLog ?? []
      log.unshift(details)
      chrome.storage.session.set({ networkLog: log.slice(0, 500) })
    })
  },
  { urls: ['<all_urls>'] },
  []
)

// ── Bắt header thật từ traffic LinkedIn (không tự bịa/hardcode) ───────────────
// Các header như x-li-page-instance, x-li-track, x-li-lang, x-restli-protocol-
// version gắn với phiên render trang thật của LinkedIn — thay vì hardcode giá
// trị tĩnh, "nghe lén" (không chặn, chỉ quan sát) request thật mà chính trang
// LinkedIn tự gửi để lấy đúng giá trị đang dùng thật cho tab đó.
const TRACKED_LI_HEADERS = ['x-li-page-instance', 'x-li-track', 'x-li-lang', 'x-restli-protocol-version']
const liTrackHeadersByTab = new Map<number, { headers: Record<string, string>; capturedAt: number }>()

chrome.webRequest.onSendHeaders.addListener(
  (details) => {
    if (details.tabId < 0 || !details.requestHeaders) return
    const prev = liTrackHeadersByTab.get(details.tabId)?.headers ?? {}
    const found: Record<string, string> = { ...prev }
    let hasAny = false
    for (const h of details.requestHeaders) {
      const name = h.name.toLowerCase()
      if (TRACKED_LI_HEADERS.includes(name) && h.value) { found[name] = h.value; hasAny = true }
    }
    if (!hasAny) return
    liTrackHeadersByTab.set(details.tabId, { headers: found, capturedAt: Date.now() })
  },
  { urls: ['https://www.linkedin.com/*'] },
  ['requestHeaders'],
)

// ── Enrich Sheet SSE (runs in background, survives popup close) ───────────────
let enrichController: AbortController | null = null

type SheetPayload = {
  spreadsheet_id: string
  gid: number | null
  limit: number | null
  col_linkedin?: string
  col_name?: string
  cookies?: Array<{ name: string; value: string }>
}

async function _getLinkedInCookies(): Promise<Array<{ name: string; value: string }>> {
  return new Promise((resolve) => {
    // Dùng URL để lấy tất cả cookies accessible to linkedin.com (bao gồm www.linkedin.com, .linkedin.com)
    chrome.cookies.getAll({ url: 'https://www.linkedin.com' }, (cookies) => {
      const seen = new Set<string>()
      const result: Array<{ name: string; value: string }> = []
      for (const c of cookies) {
        if (!seen.has(c.name)) {
          seen.add(c.name)
          result.push({ name: c.name, value: c.value })
        }
      }
      resolve(result)
    })
  })
}

async function startSheetJob(endpoint: string, payload: SheetPayload) {
  return _runSSE(endpoint, payload)
}

async function startEnrichSheet(payload: SheetPayload) {
  return _runSSE('enrich-sheet', payload)
}

async function _runSSE(endpoint: string, payload: SheetPayload) {
  if (enrichController) enrichController.abort()
  enrichController = new AbortController()

  await chrome.storage.local.set({ enrichStatus: 'running', enrichLogs: [] })
  _broadcastEnrich({ type: 'ENRICH_STATUS', status: 'running' })

  const apiUrl = await _getApiUrl()
  const IDLE_MS = 90_000

  const cookies = payload.cookies ?? await _getLinkedInCookies()
  const body = { ...payload, cookies }

  try {
    const res = await fetch(`${apiUrl}/${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: enrichController.signal,
    })

    const reader = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''

    while (true) {
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SSE idle timeout')), IDLE_MS)
        ),
      ])
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split('\n\n')
      buffer = parts.pop() ?? ''

      for (const part of parts) {
        for (const raw of part.split('\n')) {
          if (!raw.startsWith('data: ')) continue
          const text = raw.slice(6).trim()
          if (!text) continue

          if (text.startsWith('__EXIT__:')) {
            const code = parseInt(text.split(':')[1] ?? '1', 10)
            const status = code === 0 ? 'done' : 'error'
            await chrome.storage.local.set({ enrichStatus: status })
            _broadcastEnrich({ type: 'ENRICH_STATUS', status })
          } else if (text.startsWith('__ERROR__:')) {
            const msg = text.slice(10)
            await _appendLog(msg)
            _broadcastEnrich({ type: 'ENRICH_LOG', line: msg })
          } else {
            await _appendLog(text)
            _broadcastEnrich({ type: 'ENRICH_LOG', line: text })
          }
        }
      }
    }
  } catch (e: unknown) {
    if ((e as Error).name === 'AbortError') return
    const msg = `✗ ${(e as Error).message ?? e}`
    await _appendLog(msg)
    await chrome.storage.local.set({ enrichStatus: 'error' })
    _broadcastEnrich({ type: 'ENRICH_LOG', line: msg })
    _broadcastEnrich({ type: 'ENRICH_STATUS', status: 'error' })
  }
}

async function _appendLog(line: string) {
  const data = await chrome.storage.local.get(['enrichLogs'])
  const logs: string[] = data.enrichLogs ?? []
  logs.push(line)
  // giữ tối đa 200 log
  await chrome.storage.local.set({ enrichLogs: logs.slice(-200) })
}

function _broadcastEnrich(msg: object) {
  chrome.runtime.sendMessage(msg).catch(() => { /* popup có thể đang đóng */ })
}

async function _getApiUrl(): Promise<string> {
  const data = await chrome.storage.local.get(['apiUrl'])
  return (data.apiUrl as string | undefined) ?? (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://10.1.4.200:3006'
}

// ── LinkedIn via Chrome Tab (Chrome handles auth automatically) ───────────────

/** Mở tab Chrome, đợi load xong, trích text bằng executeScript */
async function _crawlViaTab(url: string): Promise<string> {
  return new Promise((resolve) => {
    chrome.tabs.create({ url, active: false }, (tab) => {
      const tabId = tab.id!

      // Timeout 30s phòng tab treo
      const timer = setTimeout(() => {
        chrome.tabs.onUpdated.removeListener(onUpdated)
        chrome.tabs.remove(tabId).catch(() => {})
        resolve('')
      }, 30_000)

      const onUpdated = (id: number, info: chrome.tabs.TabChangeInfo) => {
        if (id !== tabId || info.status !== 'complete') return
        chrome.tabs.onUpdated.removeListener(onUpdated)
        clearTimeout(timer)

        // Đợi 4s cho posts lazy-load render xong
        setTimeout(() => {
          chrome.scripting.executeScript(
            { target: { tabId }, func: () => document.documentElement.outerHTML },
            (results) => {
              chrome.tabs.remove(tabId).catch(() => {})
              resolve(results?.[0]?.result ?? '')
            }
          )
        }, 4_000)
      }

      chrome.tabs.onUpdated.addListener(onUpdated)
    })
  })
}

/** Orchestrate: đọc sheet rows → crawl từng URL qua tab → extract → write */
async function startLinkedInViaTab(payload: SheetPayload) {
  if (enrichController) enrichController.abort()
  enrichController = new AbortController()

  await chrome.storage.local.set({ enrichStatus: 'running', enrichLogs: [] })
  _broadcastEnrich({ type: 'ENRICH_STATUS', status: 'running' })

  const apiUrl = await _getApiUrl()
  const log = (line: string) => {
    _appendLog(line)
    _broadcastEnrich({ type: 'ENRICH_LOG', line })
  }

  try {
    const cookies = payload.cookies ?? await _getLinkedInCookies()
    log(`Collected ${cookies.length} LinkedIn cookies`)

    // 1. Lấy danh sách rows từ sheet
    const rowsRes = await fetch(`${apiUrl}/linkedin-rows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spreadsheet_id: payload.spreadsheet_id,
        gid: payload.gid,
        limit: payload.limit,
        col_linkedin: payload.col_linkedin ?? 'linkedUrl',
        col_name: payload.col_name ?? 'fullName',
        cookies,
      }),
      signal: AbortSignal.timeout(30_000),
    })
    const { rows, total } = await rowsRes.json() as { rows: Array<{index: number; name: string; url: string; already_crawled: boolean}>; total: number }

    const toProcess = rows.filter(r => r.url && !r.already_crawled)
    log(`Found ${total} rows — processing ${toProcess.length} (skip already crawled)`)

    if (toProcess.length === 0) {
      log('Nothing to crawl.')
      await chrome.storage.local.set({ enrichStatus: 'done' })
      _broadcastEnrich({ type: 'ENRICH_STATUS', status: 'done' })
      return
    }

    // 2. Crawl từng người qua Chrome tab
    const results: Array<{index: number; name: string; url: string; post: string; crawled: boolean}> = []

    for (let i = 0; i < toProcess.length; i++) {
      if (enrichController.signal.aborted) break
      const row = toProcess[i]
      log(`[${i + 1}/${toProcess.length}] ${row.name}`)

      const profileUrl = row.url.endsWith('/') ? row.url : row.url + '/'
      log(`  Opening tab: ${profileUrl}`)

      const text = await _crawlViaTab(profileUrl)
      log(`  Extracted ${text.length} chars`)

      if (text.length < 200) {
        log(`  ⚠ Too short — skipping DeepSeek`)
        results.push({ index: row.index, name: row.name, url: row.url, post: '', crawled: false })
        continue
      }

      // 3. DeepSeek extract
      const extractRes = await fetch(`${apiUrl}/linkedin-extract`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, name: row.name }),
        signal: AbortSignal.timeout(120_000), // DeepSeek có thể chậm trên AWS
      })
      const { post, ok: extractOk } = await extractRes.json() as { post: string; ok: boolean }
      log(`  Post: ${post ? post.slice(0, 80) + '…' : '(empty)'}`)
      results.push({ index: row.index, name: row.name, url: row.url, post: post ?? '', crawled: !!post })
    }

    // 4. Ghi kết quả vào sheet
    log(`\nWriting ${results.length} results to sheet...`)
    const writeRes = await fetch(`${apiUrl}/linkedin-write`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spreadsheet_id: payload.spreadsheet_id,
        gid: payload.gid,
        col_linkedin: payload.col_linkedin ?? 'linkedUrl',
        col_name: payload.col_name ?? 'fullName',
        results,
      }),
      signal: AbortSignal.timeout(30_000),
    })
    const writeData = await writeRes.json() as { ok: boolean; url?: string; error?: string }
    if (writeData.ok) {
      log(`✓ Done! ${writeData.url ?? ''}`)
      await chrome.storage.local.set({ enrichStatus: 'done' })
      _broadcastEnrich({ type: 'ENRICH_STATUS', status: 'done' })
    } else {
      log(`✗ Write failed: ${writeData.error}`)
      await chrome.storage.local.set({ enrichStatus: 'error' })
      _broadcastEnrich({ type: 'ENRICH_STATUS', status: 'error' })
    }

  } catch (e: unknown) {
    if ((e as Error).name === 'AbortError') return
    const msg = `✗ ${(e as Error).message ?? e}`
    await _appendLog(msg)
    await chrome.storage.local.set({ enrichStatus: 'error' })
    _broadcastEnrich({ type: 'ENRICH_LOG', line: msg })
    _broadcastEnrich({ type: 'ENRICH_STATUS', status: 'error' })
  }
}

// ── Auto Like / Auto Comment — gửi job lên BE queue ─────────────────────────

type LikeableItemPayload = {
  rowIndex: number
  entityUrn: string
  snippet: string
  url: string
  activityId: string
  urnType: 'activity' | 'ugcPost' | 'share'
  name?: string
  message?: string
}

async function startAutoLikeCommentBE(
  kind: 'like' | 'comment',
  items: LikeableItemPayload[],
  delayBaseMs: number,
  delayJitterMs: number,
): Promise<void> {
  const broadcast = (msg: object) => chrome.runtime.sendMessage(msg).catch(() => {})
  const broadcastLog = (text: string, level: 'info' | 'warn' | 'error' = 'info') =>
    broadcast({ type: 'LOG_ENTRY', level, source: kind, text, ts: Date.now() })

  const apiUrl   = await _getApiUrl()
  const cookies  = await _getLinkedInCookies()
  const jsessionid = cookies.find(c => c.name === 'JSESSIONID')?.value?.replace(/"/g, '') ?? ''

  if (!jsessionid) {
    broadcastLog('✗ Không tìm thấy JSESSIONID — hãy đảm bảo đang đăng nhập LinkedIn', 'error')
    broadcast({ type: 'LIKE_COMMENT_RESULT', kind, ok: false, error: 'no jsessionid' })
    return
  }

  const liHeaders = _getBestLiHeaders()
  const jobPayload = {
    items,
    cookies,
    jsessionid,
    delay_base:   delayBaseMs / 1000,
    delay_jitter: delayJitterMs / 1000,
    ...(Object.keys(liHeaders).length ? { li_headers: liHeaders } : {}),
  }

  try {
    const res = await fetch(`${apiUrl}/queue/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ job_type: `auto-${kind}`, payload: jobPayload, run_now: false }),
      signal: AbortSignal.timeout(10_000),
    })
    const data = await res.json() as { ok: boolean; job_id?: string; error?: string }
    if (data.ok) {
      broadcastLog(`✓ Job queued — ID: ${data.job_id}`)
      broadcast({ type: 'LIKE_COMMENT_RESULT', kind, ok: true, jobId: data.job_id })
    } else {
      broadcastLog(`✗ Queue thất bại: ${data.error ?? 'unknown'}`, 'error')
      broadcast({ type: 'LIKE_COMMENT_RESULT', kind, ok: false, error: 'queue failed' })
    }
  } catch (e: unknown) {
    broadcastLog(`✗ ${(e as Error).message}`, 'error')
    broadcast({ type: 'LIKE_COMMENT_RESULT', kind, ok: false, error: String(e) })
  }
}

// ── Crawl Lead / Company via BE ───────────────────────────────────────────────

let leadCrawlController:    AbortController | null = null
let companyCrawlController: AbortController | null = null

async function _getLatestLiQuery(keyword: string): Promise<{ query: string; tabId: number } | null> {
  return new Promise((resolve) => {
    chrome.storage.session.get(['networkLog'], (result) => {
      const log: chrome.webRequest.WebRequestDetails[] = result.networkLog ?? []
      const match = log.find(e => e.url.includes(keyword))
      if (!match) { resolve(null); return }
      const m = match.url.match(/[?&]query=([^&]+)/)
      if (!m?.[1]) { resolve(null); return }
      resolve({ query: m[1], tabId: match.tabId })
    })
  })
}

function _getBestLiHeaders(): Record<string, string> {
  let best: Record<string, string> = {}
  let bestTime = 0
  for (const [, entry] of liTrackHeadersByTab) {
    if (entry.capturedAt > bestTime) {
      bestTime = entry.capturedAt
      best = entry.headers
    }
  }
  return best
}

async function startCrawlBE(
  kind: 'lead' | 'company',
  payload: {
    spreadsheet_id?: string | null
    gid?: number | null
    limit?: number | null
    run_now?: boolean
  }
) {
  const ctrl = new AbortController()
  if (kind === 'lead') { leadCrawlController?.abort(); leadCrawlController = ctrl }
  else                 { companyCrawlController?.abort(); companyCrawlController = ctrl }

  const apiUrl  = await _getApiUrl()
  const cookies = await _getLinkedInCookies()
  const jsessionid = cookies.find(c => c.name === 'JSESSIONID')?.value?.replace(/"/g, '') ?? ''
  const li_identity = cookies.find(c => c.name === 'LI_IDENTITY')?.value ?? ''

  const keyword = kind === 'lead' ? 'salesApiLeadSearch' : 'salesApiAccountSearch'
  const queryResult = await _getLatestLiQuery(keyword)
  const query = queryResult?.query ?? null
  const liHeaders = queryResult?.tabId
    ? (liTrackHeadersByTab.get(queryResult.tabId)?.headers ?? _getBestLiHeaders())
    : _getBestLiHeaders()

  const progressType = kind === 'lead' ? 'CRAWL_LEAD_PROGRESS' : 'CRAWL_COMPANY_PROGRESS'
  const csvType     = kind === 'lead' ? 'CRAWL_LEAD_CSV'      : 'CRAWL_COMPANY_CSV'
  const resultType  = kind === 'lead' ? 'CRAWL_LEAD_RESULT'   : 'CRAWL_COMPANY_RESULT'
  const source      = kind

  const broadcast = (msg: object) => chrome.runtime.sendMessage(msg).catch(() => {})

  const broadcastLog = (text: string, level: 'info' | 'warn' | 'error' = 'info') =>
    broadcast({ type: 'LOG_ENTRY', level, source, text, ts: Date.now() })

  if (!query) {
    broadcastLog('✗ Không tìm thấy search query — hãy thực hiện search trên Sales Navigator trước', 'error')
    broadcast({ type: resultType, ok: false, error: 'no query' })
    return
  }
  if (!jsessionid) {
    broadcastLog('✗ Không tìm thấy JSESSIONID — hãy đảm bảo đang đăng nhập LinkedIn', 'error')
    broadcast({ type: resultType, ok: false, error: 'no jsessionid' })
    return
  }

  const jobPayload = {
    query,
    cookies,
    jsessionid,
    li_identity,
    ...(Object.keys(liHeaders).length ? { li_headers: liHeaders } : {}),
    ...(payload.spreadsheet_id ? { spreadsheet_id: payload.spreadsheet_id } : {}),
    ...(payload.gid != null    ? { gid:            payload.gid             } : {}),
    ...(payload.limit != null  ? { limit:           payload.limit          } : {}),
  }

  const runNow = payload.run_now !== false  // default true

  if (!runNow) {
    // Queue mode: fire and forget
    try {
      const res = await fetch(`${apiUrl}/queue/jobs`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ job_type: `crawl-${kind}`, payload: jobPayload, run_now: false }),
        signal: AbortSignal.timeout(10_000),
      })
      const data = await res.json() as { ok: boolean; job_id?: string }
      if (data.ok) {
        broadcastLog(`✓ Job queued — ID: ${data.job_id}`)
        broadcast({ type: resultType, ok: true, count: 0, queued: true, jobId: data.job_id })
      } else {
        broadcastLog('✗ Queue thất bại', 'error')
        broadcast({ type: resultType, ok: false, error: 'queue failed' })
      }
    } catch (e) {
      broadcastLog(`✗ ${(e as Error).message}`, 'error')
      broadcast({ type: resultType, ok: false, error: String(e) })
    }
    return
  }

  // Run now mode: SSE stream
  let totalLeads = 0
  try {
    const res = await fetch(`${apiUrl}/queue/jobs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ job_type: `crawl-${kind}`, payload: jobPayload, run_now: true }),
      signal: ctrl.signal,
    })

    if (!res.ok) {
      broadcastLog(`✗ Server lỗi HTTP ${res.status}`, 'error')
      broadcast({ type: resultType, ok: false, error: `HTTP ${res.status}` })
      return
    }

    const reader  = res.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const IDLE_MS = 120_000

    while (true) {
      const { done, value } = await Promise.race([
        reader.read(),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('SSE idle timeout')), IDLE_MS)
        ),
      ])
      if (done) break

      buffer += decoder.decode(value, { stream: true })
      const parts = buffer.split('\n\n')
      buffer = parts.pop() ?? ''

      for (const part of parts) {
        for (const raw of part.split('\n')) {
          if (!raw.startsWith('data: ')) continue
          const text = raw.slice(6).trim()
          if (!text || text.startsWith(': keepalive')) continue

          if (text.startsWith('__EXIT__:')) {
            const code = parseInt(text.split(':')[1] ?? '1', 10)
            broadcast({ type: resultType, ok: code === 0, count: totalLeads })

          } else if (text.startsWith('__PHASE__:')) {
            // __PHASE__:fetch:X:Y  or  __PHASE__:enrich:X:Y
            const [, phase, xStr, yStr] = text.split(':')
            const x = parseInt(xStr ?? '0', 10)
            const y = parseInt(yStr ?? '0', 10)
            if (phase === 'fetch') {
              totalLeads = y
              broadcast({ type: progressType, phase: 'fetch', fetched: x, total: y })
            } else if (phase === 'enrich') {
              broadcast({ type: progressType, phase: 'enrich', current: x, total: y })
            }

          } else if (text.startsWith('__CSV__:')) {
            // Decode base64 CSV → download
            const b64 = text.slice(8)
            try {
              const csvBytes = Uint8Array.from(atob(b64), c => c.charCodeAt(0))
              const csvContent = new TextDecoder('utf-8').decode(csvBytes)
              const ts = Date.now()
              const filename = kind === 'lead'
                ? `linkedin_leads_${ts}.csv`
                : `linkedin_companies_${ts}.csv`
              broadcast({ type: csvType, csv: csvContent, filename, count: totalLeads })
            } catch {
              broadcastLog('⚠ Không decode được CSV', 'warn')
            }

          } else if (text.startsWith('__SHEET__:')) {
            const sheetUrl = text.slice(10)
            broadcastLog(`✓ Đã ghi sheet: ${sheetUrl}`)

          } else if (text.startsWith('__ERROR__:')) {
            broadcastLog(`✗ ${text.slice(10)}`, 'error')

          } else {
            broadcastLog(text)
          }
        }
      }
    }
  } catch (e: unknown) {
    if ((e as Error).name === 'AbortError') {
      broadcastLog('⏹ Đã hủy')
      broadcast({ type: progressType, phase: 'cancelled', total: totalLeads })
      return
    }
    broadcastLog(`✗ ${(e as Error).message}`, 'error')
    broadcast({ type: resultType, ok: false, error: String(e) })
  }
}

// ── Message handler ───────────────────────────────────────────────────────────
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === 'GET_NETWORK_LOG') {
    chrome.storage.session.get(['networkLog'], (result) => {
      sendResponse({ networkLog: result.networkLog ?? [] })
    })
    return true
  }

  if (message.type === 'CLEAR_NETWORK_LOG') {
    chrome.storage.session.set({ networkLog: [] })
    sendResponse({ ok: true })
  }

  if (message.type === 'GET_LATEST_URL') {
    chrome.storage.session.get(['networkLog'], (result) => {
      const log: chrome.webRequest.WebRequestDetails[] = result.networkLog ?? []
      const match = log.find(e =>
        e.url.includes(message.keyword) &&
        (message.tabId === undefined || e.tabId === message.tabId)
      )
      sendResponse({ url: match?.url ?? null })
    })
    return true
  }

  if (message.type === 'GET_LI_TRACK_HEADERS') {
    const tabId = sender.tab?.id
    sendResponse(tabId !== undefined ? (liTrackHeadersByTab.get(tabId) ?? null) : null)
    return true
  }

  if (message.type === 'START_CRAWL_LEAD_BE') {
    startCrawlBE('lead', message.payload ?? {}).catch(console.error)
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'START_CRAWL_COMPANY_BE') {
    startCrawlBE('company', message.payload ?? {}).catch(console.error)
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'CANCEL_CRAWL_LEAD_BE') {
    leadCrawlController?.abort()
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'CANCEL_CRAWL_COMPANY_BE') {
    companyCrawlController?.abort()
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'START_ENRICH_SHEET') {
    startSheetJob('enrich-sheet', message.payload).catch(console.error)
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'START_LINKEDIN_SHEET') {
    // Dùng Chrome Tab thay vì Playwright — Chrome tự xử lý auth LinkedIn
    startLinkedInViaTab(message.payload).catch(console.error)
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'START_GEN_CONNECT_MSG') {
    startSheetJob('gen-connect-message', message.payload).catch(console.error)
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'START_GEN_POST_COMMENT') {
    startSheetJob('gen-post-comment', message.payload).catch(console.error)
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'AUTO_CONNECT_ROW_RESULT') {
    const payload = message.payload as { spreadsheet_id: string; gid: number | null; index: number; ok: boolean }
    ;(async () => {
      try {
        const cells = payload.ok
          ? [
              { header: 'Connect_Status', value: 'pending' },
              { header: 'status_connect', value: 'TRUE' },
            ]
          : [{ header: 'status_connect', value: 'FALSE' }]
        await writeSheetCells({
          spreadsheetId: payload.spreadsheet_id,
          gid: payload.gid,
          rowIndex: payload.index,
          cells,
        })
        sendResponse({ ok: true })
      } catch (e) {
        sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) })
      }
    })()
    return true
  }

  if (message.type === 'START_AUTO_CONNECT') {
    const p = message.payload as {
      spreadsheet_id: string; gid?: number | null; limit?: number | null
      col_linkedin?: string; col_message?: string
      delay_base_ms?: number; delay_jitter_ms?: number
    }

    const broadcastLog = (text: string, level = 'info') =>
      chrome.runtime.sendMessage({ type: 'LOG_ENTRY', level, source: 'sheet', text, ts: Date.now() }).catch(() => {})

    const setEnrichStatus = async (status: 'running' | 'done' | 'error') => {
      await chrome.storage.local.set({ enrichStatus: status })
      chrome.runtime.sendMessage({ type: 'ENRICH_STATUS', status }).catch(() => {})
    }

    const runConnect = async () => {
      await chrome.storage.local.set({ cancelAutoConnect: false })
      await setEnrichStatus('running')

      // [1/4] Đọc sheet
      broadcastLog('  [1/4] Đọc Google Sheet…')
      const rows = await readConnectRows({
        spreadsheetId: p.spreadsheet_id,
        gid: p.gid,
        limit: p.limit,
        colLinkedin: p.col_linkedin,
        colMessage: p.col_message,
      })
      broadcastLog(`  [1/4] ✓ Đọc sheet xong — ${rows.length} dòng`)

      // [2/4] Lọc target
      const targets = rows.filter(r => r.entityUrn && r.connectStatus !== 'connected' && r.connectStatus !== 'pending')
      broadcastLog(`  [2/4] ✓ Lọc xong — ${targets.length} cần connect, ${rows.length - targets.length} bỏ qua`)
      if (!targets.length) { broadcastLog('  Không có dòng nào cần connect. Kết thúc.'); return }

      // [3/4] Tìm tab LinkedIn để chạy fetch trong browser context
      broadcastLog('  [3/4] Tìm tab LinkedIn…')
      const liTabs = await new Promise<chrome.tabs.Tab[]>(res =>
        chrome.tabs.query({ url: '*://*.linkedin.com/*' }, res)
      )
      const liTab = liTabs.find(t => t.id && t.url?.includes('linkedin.com') && t.status === 'complete')
        ?? liTabs.find(t => t.id && t.url?.includes('linkedin.com'))
      if (!liTab?.id) {
        broadcastLog('✗ Không tìm thấy tab LinkedIn. Hãy mở linkedin.com trước.', 'error')
        return
      }
      broadcastLog(`  [3/4] ✓ Tab: ${liTab.url?.slice(0, 60)}…`)

      // [3/4 cont + 4/4] Chạy fetch trong tab LinkedIn (credentials: include tự gắn cookie)
      type ConnectRow = { index: number; name: string; entityUrn: string; message: string }
      type ConnectResult = { ok: boolean; sentCount: number; logs: Array<{ text: string; level: string }> }

      const delayBaseMs = p.delay_base_ms ?? 10000
      const delayJitterMs = p.delay_jitter_ms ?? 10000

      const results = await new Promise<ConnectResult>((resolve) => {
        chrome.scripting.executeScript<[ConnectRow[], string, number | null, number, number], Promise<ConnectResult>>({
          target: { tabId: liTab.id!, frameIds: [0] },
          func: async (rows, spreadsheetId, gid, delayBase, delayJitter) => {
            const CONNECT_URL = 'https://www.linkedin.com/voyager/api/voyagerRelationshipsDashMemberRelationships?action=verifyQuotaAndCreateV2&decorationId=com.linkedin.voyager.dash.deco.relationships.InvitationCreationResultWithInvitee-2'
            const logs: Array<{ text: string; level: string }> = []
            const log = (text: string, level = 'info') => logs.push({ text, level })

            // Lấy session từ cookie của tab
            const cookieMap = Object.fromEntries(
              document.cookie.split('; ').map(c => { const [k, ...v] = c.split('='); return [k.trim(), v.join('=')] })
            )
            const jsessionid = cookieMap['JSESSIONID']?.replace(/"/g, '')
            if (!jsessionid) { log('✗ Không tìm thấy JSESSIONID', 'error'); return { ok: false, sentCount: 0, logs } }
            log(`  [3/4] ✓ Session OK — csrf=${jsessionid.slice(0, 8)}…`)

            const headers: Record<string, string> = {
              'accept': 'application/vnd.linkedin.normalized+json+2.1',
              'content-type': 'application/json; charset=UTF-8',
              'csrf-token': jsessionid,
              'x-li-lang': 'en_US',
              'x-restli-protocol-version': '2.0.0',
              'x-li-track': JSON.stringify({ clientVersion: '1.13.45251', mpVersion: '1.13.45251', osName: 'web', timezoneOffset: 7, timezone: 'Asia/Saigon', deviceFormFactor: 'DESKTOP', mpName: 'voyager-web', displayDensity: 1, displayWidth: 1920, displayHeight: 1080 }),
            }

            // Parse entityUrn → fsd_profile urn
            // Input:  urn:li:fs_salesProfile:(ACwAAB697pw...,NAME_SEARCH,xxx)
            // Output: urn:li:fsd_profile:ACwAAB697pw...
            const parseProfileUrn = (raw: string): string | null => {
              // Nếu đã là fsd_profile
              if (raw.startsWith('urn:li:fsd_profile:')) return raw
              // Trích ID từ fs_salesProfile:(ID,...)
              const m = raw.match(/\(([^,)]+)/)
              return m ? `urn:li:fsd_profile:${m[1]}` : null
            }

            let sentCount = 0

            for (let i = 0; i < rows.length; i++) {
              const cancelled = await chrome.storage.local.get('cancelAutoConnect')
              if (cancelled.cancelAutoConnect) { log(`⏹ Đã hủy — dừng trước [${i + 1}/${rows.length}]`); break }

              const row = rows[i]
              const msg = row.message?.trim() ?? ''
              const memberProfileUrn = parseProfileUrn(row.entityUrn)

              if (!memberProfileUrn) {
                log(`  [${i + 1}/${rows.length}] ✗ Không parse được entityUrn: ${row.entityUrn}`, 'warn')
                continue
              }

              log(`  [${i + 1}/${rows.length}] ${row.name || row.entityUrn}${msg ? ' + message' : ''}`)
              log(`    → POST ${CONNECT_URL.split('?')[0]}`)
              log(`    → memberProfile: ${memberProfileUrn}${msg ? ` | customMessage: "${msg.slice(0, 40)}…"` : ''}`)

              const body: Record<string, unknown> = {
                invitee: { inviteeUnion: { memberProfile: memberProfileUrn } },
              }
              if (msg) body['customMessage'] = msg

              let rowOk = false
              try {
                const res = await fetch(CONNECT_URL, {
                  method: 'POST',
                  headers,
                  credentials: 'include',
                  body: JSON.stringify(body),
                })
                if (res.ok || res.status === 201) {
                  log(`    ✓ OK (HTTP ${res.status}) — lời mời đã gửi`)
                  rowOk = true
                  sentCount++
                } else {
                  const errBody = await res.text().catch(() => '')
                  log(`    ✗ HTTP ${res.status} — ${errBody.slice(0, 200)}`, 'warn')
                }
              } catch (e) {
                log(`    ✗ ${e instanceof Error ? e.message : String(e)}`, 'error')
              }

              // Ghi sheet ngay cho dòng này (status_connect = TRUE/FALSE)
              try {
                const wr = await chrome.runtime.sendMessage({
                  type: 'AUTO_CONNECT_ROW_RESULT',
                  payload: { spreadsheet_id: spreadsheetId, gid, index: row.index, ok: rowOk },
                })
                if (wr?.ok) {
                  log(`    ✓ Sheet đã cập nhật (status_connect=${rowOk ? 'TRUE' : 'FALSE'})`)
                } else {
                  log(`    ✗ Ghi sheet lỗi: ${wr?.error ?? `HTTP ${wr?.status}`}`, 'warn')
                }
              } catch (e) {
                log(`    ✗ Ghi sheet lỗi: ${e instanceof Error ? e.message : String(e)}`, 'warn')
              }

              if (i < rows.length - 1) {
                const wait = delayBase + Math.floor(Math.random() * (delayJitter + 1))
                log(`    ⏱ Chờ ${(wait / 1000).toFixed(1)}s trước lần tiếp theo…`)
                await new Promise(r => setTimeout(r, wait))
              }
            }

            return { ok: true, sentCount, logs }
          },
          args: [targets as ConnectRow[], p.spreadsheet_id, p.gid ?? null, delayBaseMs, delayJitterMs],
        }, ([result]) => {
          if (chrome.runtime.lastError || !result?.result) {
            resolve({ ok: false, sentCount: 0, logs: [{ text: `✗ executeScript lỗi: ${chrome.runtime.lastError?.message ?? 'no result'}`, level: 'error' }] })
          } else {
            resolve(result.result)
          }
        })
      })

      // Broadcast tất cả logs từ tab về popup (mỗi dòng đã được ghi sheet ngay trong lúc chạy)
      for (const l of results.logs) broadcastLog(l.text, l.level)

      broadcastLog(`✓ Auto Connect hoàn tất — ${results.sentCount}/${targets.length} lời mời đã gửi`)
    }

    runConnect()
      .then(() => setEnrichStatus('done'))
      .catch((e: unknown) => {
        broadcastLog(`✗ ${e instanceof Error ? e.message : String(e)}`, 'error')
        setEnrichStatus('error').catch(() => {})
      })

    sendResponse({ ok: true, started: true })
    return true
  }

  if (message.type === 'START_AUTO_MESSAGE') {
    // Forward qua LinkedIn tab (giữ nguyên flow cũ cho Auto Message)
    chrome.tabs.query({ url: '*://*.linkedin.com/*' }, (tabs) => {
      const tab = tabs.find(t => t.id !== undefined)
      if (!tab?.id) { sendResponse({ ok: false, error: 'Không tìm thấy tab LinkedIn nào đang mở' }); return }
      const tabId = tab.id
      const doSend = () => {
        chrome.tabs.sendMessage(tabId, message, { frameId: 0 }, () => {
          if (chrome.runtime.lastError) sendResponse({ ok: false, error: chrome.runtime.lastError.message })
          else sendResponse({ ok: true, started: true })
        })
      }
      chrome.scripting.executeScript({ target: { tabId }, files: ['content/content.js'] }, () => {
        void chrome.runtime.lastError; doSend()
      })
    })
    return true
  }

  if (message.type === 'START_AUTO_LIKE_FETCH') {
    readLikeableItems({ spreadsheetId: message.payload.spreadsheet_id, gid: message.payload.gid })
      .then(items => sendResponse({ ok: true, items }))
      .catch((e: unknown) => sendResponse({ ok: false, error: e instanceof Error ? e.message : String(e) }))
    return true
  }

  if (message.type === 'START_AUTO_LIKE_BE') {
    startAutoLikeCommentBE('like', message.items, message.delayBaseMs, message.delayJitterMs).catch(console.error)
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'START_AUTO_COMMENT_BE') {
    startAutoLikeCommentBE('comment', message.items, message.delayBaseMs, message.delayJitterMs).catch(console.error)
    sendResponse({ ok: true })
    return true
  }

  if (message.type === 'START_AUTO_COMMENT') {
    sendResponse({ ok: true })
    return true
  }

  // Popup vừa mở, đồng bộ trạng thái hiện tại
  if (message.type === 'GET_ENRICH_STATE') {
    chrome.storage.local.get(['enrichStatus', 'enrichLogs'], (data) => {
      sendResponse({
        status: data.enrichStatus ?? 'idle',
        logs: data.enrichLogs ?? [],
      })
    })
    return true
  }

  if (message.type === 'CANCEL_AUTO_CONNECT') {
    chrome.storage.local.set({ cancelAutoConnect: true })
    sendResponse({ ok: true })
    return true
  }

  // Popup reset trạng thái
  if (message.type === 'RESET_ENRICH') {
    if (enrichController) enrichController.abort()
    chrome.storage.local.set({ enrichStatus: 'idle', enrichLogs: [] })
    sendResponse({ ok: true })
    return true
  }
})

export {}
