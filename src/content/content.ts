// src/content/content.ts
import { fetchAllLeads } from '../lib/crawlLead'
import { fetchAllCompanies } from '../lib/crawlCompany'
import { getSessionFromBrowser, buildHeaders } from '../lib/crawlLead'
import type { CrawlProgress, CompanyCrawlProgress } from '../lib/types'
import { getAccessToken } from '../lib/googleServiceAuth'

const SERVER = 'http://10.1.4.200:3006'

// ── idempotency guard — prevents double-registration on re-inject ──────────
const g = globalThis as Record<string, unknown>
if (!g['__CL_INIT__']) {
  g['__CL_INIT__'] = true
  console.debug('%c[CL] content script initialized ✅', 'color:#3bf0a0;font-weight:bold', location.href)
  init()
} else {
  console.debug('%c[CL] content script re-injected (already running, skipping)', 'color:#f0a23b')
}

// ── Auto Connect ────────────────────────────────────────────────────────────

interface AutoPayload {
  spreadsheet_id: string
  gid?: number | null
  limit?: number | null
  col_linkedin?: string
  col_message?: string
  message_template?: string
}

interface SheetRow {
  index: number
  name: string
  url: string
  already_crawled: boolean
  entityUrn: string
  connectStatus: string
  firstName: string
  message: string
}

// ── Cancel flags — job đang chạy trong content script (lead/company/like/comment/message) ──
const cancelledJobs = new Set<string>()

function log(text: string, level: 'info' | 'warn' | 'error' = 'info') {
  chrome.runtime.sendMessage({ type: 'LOG_ENTRY', level, source: 'sheet', text, ts: Date.now() })
}

function logAs(source: 'like' | 'comment', text: string, level: 'info' | 'warn' | 'error' = 'info') {
  chrome.runtime.sendMessage({ type: 'LOG_ENTRY', level, source, text, ts: Date.now() })
}

async function fetchRows(payload: AutoPayload): Promise<SheetRow[]> {
  const res = await fetch(`${SERVER}/linkedin-rows`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      spreadsheet_id: payload.spreadsheet_id,
      gid: payload.gid ?? null,
      limit: payload.limit ?? null,
      col_linkedin: payload.col_linkedin ?? 'linkedUrl',
      col_message: payload.col_message ?? 'connectMsg',
    }),
  })
  if (!res.ok) throw new Error(`/linkedin-rows HTTP ${res.status}`)
  const data = await res.json() as { ok: boolean; rows: SheetRow[]; error?: string }
  if (!data.ok) throw new Error(data.error ?? 'server error')
  return data.rows
}

async function fetchRowsDirect(payload: AutoPayload): Promise<SheetRow[]> {
  const token = await getAccessToken(['https://www.googleapis.com/auth/spreadsheets.readonly'])

  // resolve sheet name từ gid nếu có
  let sheetName: string | null = null
  if (payload.gid) {
    const metaRes = await fetch(
      `https://sheets.googleapis.com/v4/spreadsheets/${payload.spreadsheet_id}?fields=sheets.properties`,
      { headers: { Authorization: `Bearer ${token}` } },
    )
    if (metaRes.ok) {
      const meta = await metaRes.json() as { sheets?: Array<{ properties: { sheetId: number; title: string } }> }
      sheetName = meta.sheets?.find(s => s.properties.sheetId === payload.gid)?.properties.title ?? null
    }
  }

  const range = sheetName ? `'${sheetName}'` : 'A:ZZ'
  const url = `https://sheets.googleapis.com/v4/spreadsheets/${payload.spreadsheet_id}/values/${encodeURIComponent(range)}`
  const res = await fetch(url, { headers: { Authorization: `Bearer ${token}` } })
  if (!res.ok) {
    const body = await res.text().catch(() => '')
    throw new Error(`Sheets API HTTP ${res.status} — ${body.slice(0, 200)}`)
  }
  const data = await res.json() as { values?: string[][] }
  const allRows = data.values ?? []
  if (allRows.length < 2) return []

  const header = allRows[0].map((h: string) => h.trim().toLowerCase())
  const colLinkedin = (payload.col_linkedin ?? 'linkedurl').toLowerCase()
  const colMessage  = (payload.col_message  ?? 'connectmsg').toLowerCase()

  const idxLinkedin     = header.indexOf(colLinkedin)
  const idxMessage      = header.indexOf(colMessage)
  const idxEntityUrn    = header.indexOf('entityurn')
  const idxConnectStatus = header.indexOf('connect_status')
  const idxName         = header.indexOf('fullname') >= 0 ? header.indexOf('fullname') : header.indexOf('name')
  const idxFirstName    = header.indexOf('firstname')

  const limit = payload.limit ?? null
  const dataRows = allRows.slice(1, limit ? 1 + limit : undefined)

  return dataRows.map((row: string[], i: number) => ({
    index: i + 1, // 1-based (header = row 0)
    name:          (idxName >= 0          ? row[idxName]          : '') ?? '',
    url:           (idxLinkedin >= 0      ? row[idxLinkedin]      : '') ?? '',
    already_crawled: false,
    entityUrn:     (idxEntityUrn >= 0     ? row[idxEntityUrn]     : '') ?? '',
    connectStatus: (idxConnectStatus >= 0 ? row[idxConnectStatus] : '') ?? '',
    firstName:     (idxFirstName >= 0     ? row[idxFirstName]     : '') ?? '',
    message:       (idxMessage >= 0       ? row[idxMessage]       : '') ?? '',
  }))
}

async function writeBack(
  payload: AutoPayload,
  results: Array<{ index: number; col_header: string; col_value: string }>,
) {
  if (!results.length) return
  const res = await fetch(`${SERVER}/auto-write`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      spreadsheet_id: payload.spreadsheet_id,
      gid: payload.gid ?? null,
      results,
    }),
  })
  if (!res.ok) throw new Error(`/auto-write HTTP ${res.status}`)
}

// ── Auto Connect ─────────────────────────────────────────────────────────────
// Background SW đọc sheet → truyền rows vào đây → gọi LinkedIn API

const CONNECT_API_URL = 'https://www.linkedin.com/sales-api/salesApiInvitations'
const CONNECT_DELAY_MS = 1200

async function runAutoConnect(targets: SheetRow[], payload: AutoPayload): Promise<void> {
  // [3/4] Lấy session từ cookie LinkedIn của tab hiện tại
  log('  [3/4] Lấy LinkedIn session…')
  const session = getSessionFromBrowser()
  log(`  [3/4] ✓ Session OK — csrf=${session.csrfToken?.slice(0, 8)}…`)

  const writeResults: Array<{ index: number; col_header: string; col_value: string }> = []

  for (let i = 0; i < targets.length; i++) {
    const row = targets[i]
    const msg = row.message?.trim() ?? ''

    log(`  [${i + 1}/${targets.length}] ${row.name || row.entityUrn}${msg ? ' + message' : ''}`)
    log(`    → POST ${CONNECT_API_URL}`)
    log(`    → body: inviteeUrn=${row.entityUrn}${msg ? ` | message="${msg.slice(0, 40)}${msg.length > 40 ? '…' : ''}"` : ''}`)

    const body: Record<string, unknown> = { inviteeUrn: row.entityUrn }
    if (msg) body['message'] = msg

    try {
      const res = await fetch(CONNECT_API_URL, {
        method: 'POST',
        headers: { ...buildHeaders(session), 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify(body),
      })

      if (res.ok || res.status === 201) {
        log(`    ✓ OK (HTTP ${res.status}) — lời mời đã gửi`)
        writeResults.push({ index: row.index, col_header: 'Connect_Status', col_value: 'pending' })
      } else {
        const errBody = await res.text().catch(() => '')
        log(`    ✗ HTTP ${res.status} — ${errBody.slice(0, 120)}`, 'warn')
      }
    } catch (e) {
      log(`    ✗ fetch lỗi: ${e instanceof Error ? e.message : String(e)}`, 'error')
    }

    if (i < targets.length - 1) await new Promise(r => setTimeout(r, CONNECT_DELAY_MS))
  }

  // [4/4] Ghi kết quả về sheet
  if (writeResults.length) {
    log(`  [4/4] Ghi ${writeResults.length} kết quả về sheet…`)
    await writeBack(payload, writeResults)
    log(`  [4/4] ✓ Sheet đã cập nhật`)
  }

  log(`✓ Auto Connect hoàn tất — ${writeResults.length}/${targets.length} lời mời đã gửi`)
  chrome.runtime.sendMessage({ type: 'ENRICH_STATUS', status: 'done' })
}

async function runAutoMessage(payload: AutoPayload): Promise<void> {
  log('▶ Auto Message — loading rows…')
  const rows = await fetchRowsDirect(payload)
  const targets = rows.filter(r => r.entityUrn && r.connectStatus === 'connected')
  log(`Found ${targets.length} connected rows (${rows.length - targets.length} skipped)`)

  if (!targets.length) { log('Nothing to do — no connected rows.'); return }

  const template = payload.message_template ?? ''
  if (!template.trim()) { log('✗ message_template is empty', 'error'); return }

  const session = getSessionFromBrowser()
  const writeResults: Array<{ index: number; col_header: string; col_value: string }> = []

  for (let i = 0; i < targets.length; i++) {
    if (cancelledJobs.has('message')) { log('⏹ Đã hủy Auto Message'); break }
    const row = targets[i]
    const body = template.replace(/\{\{firstName\}\}/g, row.firstName || row.name.split(' ')[0] || '')
    log(`[${i + 1}/${targets.length}] Messaging → ${row.name}`)
    try {
      // LinkedIn Sales Navigator InMail / direct message
      const res = await fetch('https://www.linkedin.com/sales-api/salesApiMessagingThreads', {
        method: 'POST',
        headers: { ...buildHeaders(session), 'content-type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          keyVersion: 'LEGACY_INBOX',
          conversationCreate: {
            eventCreate: {
              value: {
                'com.linkedin.voyager.messaging.create.MessageCreate': {
                  attributedBody: { text: body, attributes: [] },
                  attachments: [],
                },
              },
            },
            recipients: [row.entityUrn],
            subtype: 'MEMBER_TO_MEMBER',
          },
        }),
      })
      if (res.ok || res.status === 201) {
        log(`  ✓ message sent`)
        writeResults.push({ index: row.index, col_header: 'Message_Sent', col_value: 'TRUE' })
      } else {
        const respBody = await res.text().catch(() => '')
        log(`  ✗ HTTP ${res.status} — ${respBody.slice(0, 80)}`, 'warn')
      }
    } catch (e) {
      log(`  ✗ ${e instanceof Error ? e.message : String(e)}`, 'error')
    }
    if (i < targets.length - 1) await new Promise(r => setTimeout(r, 1500))
  }

  if (writeResults.length) {
    await writeBack(payload, writeResults)
    log(`✓ Auto Message done — ${writeResults.length} messages sent, sheet updated`)
  } else {
    log('Auto Message done — 0 messages sent')
  }
  chrome.runtime.sendMessage({ type: 'ENRICH_STATUS', status: cancelledJobs.has('message') ? 'cancelled' : 'done' })
}

// ── Auto Like — 2 API: SDUI (mới) + GraphQL (fallback cũ) ───────────────────

interface LikeItem {
  rowIndex: number
  entityUrn: string
  snippet: string
  url: string
  activityId: string
  urnType: 'activity' | 'ugcPost' | 'share'
  message?: string  // Nội dung comment từ cột "message" trong sheet
}

const LIKE_QUERY_ID = 'inSessionRelevanceVoyagerFeedDashClientSignal.c1c9c08097afa4e02954945e9df54091'
const SDUI_REQUEST_ID = 'com.linkedin.sdui.reactions.create'
const SDUI_COMMENT_REQUEST_ID = 'com.linkedin.sdui.comments.createComment'
const COMMENT_TEXT_HARDCODE = 'i like it'
// Binding keys hash hardcode (từ curl thật của LinkedIn, có thể dùng chung)
const BINDING_KEY_SUFFIX = 'EgsIgsC98JaeysfPAQ-tsL1kPEkE-PR9HOeVjN2DfZQdG9o0ZyGFwvveb-yDGwFeedType_FEED_DETAIL'

interface LiTrackHeaders {
  headers: Record<string, string>
  capturedAt: number
}

/** Lấy header THẬT (x-li-page-instance, x-li-track, x-li-lang,
 * x-restli-protocol-version) mà chính trang LinkedIn đang dùng cho tab này
 * (background "nghe lén" traffic thật, không tự bịa/hardcode). */
async function getRealLiTrackHeaders(): Promise<LiTrackHeaders | null> {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage({ type: 'GET_LI_TRACK_HEADERS' }, (res) => resolve(res ?? null))
  })
}

/** Like bằng SDUI API mới (flagship-web/rsc-action) — dùng từ 2025+ */
async function likePostSDUI(
  session: ReturnType<typeof getSessionFromBrowser>,
  activityId: string,
  liHeaders: LiTrackHeaders | null,
  urnType: 'activity' | 'ugcPost' | 'share' = 'activity',
): Promise<{ ok: boolean; status: number; body: string; error?: string }> {
  const captured = liHeaders?.headers ?? {}

  // Build payload SDUI — nested structure phức tạp hơn GraphQL
  const payload = {
    requestId: SDUI_REQUEST_ID,
    serverRequest: {
      requestId: SDUI_REQUEST_ID,
      requestedArguments: {
        $type: 'proto.sdui.actions.requests.RequestedArguments',
        payload: {
          threadUrn: {
            threadUrnActivityThreadUrn: {
              __typename: 'proto_com_linkedin_common_ActivityUrn',
              activityUrn: {
                activityId: activityId,  // ← THAY ĐỔI THEO TỪNG BÀI VIẾT
              },
            },
          },
          reactionType: 'ReactionType_LIKE',
          reactionSource: 'Update',
        },
        requestedStateKeys: [],
        requestMetadata: { $type: 'proto.sdui.common.RequestMetadata' },
      },
      onClientRequestFailureAction: {
        actions: [
          { $type: 'proto.sdui.actions.core.ShowToast', value: { component: {}, duration: 'ToastDuration_UNKNOWN', key: 'auto-toast' } },
          { $type: 'proto.sdui.actions.core.RollbackStates', value: { keys: [{ key: { value: { $case: 'id', id: `reactionState-urn:li:${urnType}:${activityId}` } } }] } },
          { $type: 'proto.sdui.actions.core.RollbackStates', value: { keys: [{ key: { value: { $case: 'id', id: `ReactionType_LIKE_urn:li:${urnType}:${activityId}` } } }] } },
        ],
      },
      isApfcEnabled: false,
      isStreaming: false,
      rumPageKey: '',
    },
    states: [],
    requestedArguments: {
      $type: 'proto.sdui.actions.requests.RequestedArguments',
      payload: {
        threadUrn: {
          threadUrnActivityThreadUrn: {
            __typename: 'proto_com_linkedin_common_ActivityUrn',
            activityUrn: { activityId: activityId },
          },
        },
        reactionType: 'ReactionType_LIKE',
        reactionSource: 'Update',
      },
      requestedStateKeys: [],
      requestMetadata: { $type: 'proto.sdui.common.RequestMetadata' },
      states: [],
      screenId: 'com.linkedin.sdui.flagshipnav.feed.UpdateDetail',
    },
  }

  // Build headers SDUI — khác GraphQL (thêm x-li-rsc-stream, x-li-application-instance…)
  const headers: Record<string, string> = {
    accept: '*/*',
    'content-type': 'application/json',
    'csrf-token': session.csrfToken,
    'x-li-rsc-stream': 'true',
    'x-li-page-instance': captured['x-li-page-instance'] ?? 'urn:li:page:d_flagship3_detail_base;auto=',
    'x-li-track': captured['x-li-track'] ?? JSON.stringify({
      clientVersion: '0.2.6212',
      mpVersion: '0.2.6212',
      osName: 'web',
      timezoneOffset: 7,
      timezone: 'Asia/Saigon',
      deviceFormFactor: 'DESKTOP',
      mpName: 'web',
      displayDensity: 1,
      displayWidth: 1920,
      displayHeight: 1080,
    }),
  }
  if (captured['x-li-application-instance']) headers['x-li-application-instance'] = captured['x-li-application-instance']
  if (captured['x-li-application-version']) headers['x-li-application-version'] = captured['x-li-application-version']

  const url = new URL('https://www.linkedin.com/flagship-web/rsc-action/actions/server-request')
  url.searchParams.set('sduiid', SDUI_REQUEST_ID)
  // parentSpanId: tùy chọn, dùng cho tracing (có thể random base64)
  url.searchParams.set('parentSpanId', btoa(Math.random().toString()).slice(0, 12))

  const res = await fetch(url.toString(), {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify(payload),
  })
  const bodyText = await res.text().catch(() => '')
  if (!res.ok) return { ok: false, status: res.status, body: bodyText, error: `SDUI HTTP ${res.status}` }
  return { ok: true, status: res.status, body: bodyText }
}

/** Comment bằng SDUI API (flagship-web/rsc-action) — theo curl mẫu thực tế */
async function commentPostSDUI(
  session: ReturnType<typeof getSessionFromBrowser>,
  activityId: string,
  commentText: string,
  liHeaders: LiTrackHeaders | null,
  urnType: 'activity' | 'ugcPost' | 'share' = 'activity',
): Promise<{ ok: boolean; status: number; body: string; error?: string }> {
  const isType1 = urnType === 'activity'
  const captured = liHeaders?.headers ?? {}

  const optimisticKey = `auto-component-${crypto.randomUUID()}`
  const trackingId = btoa(Math.random().toString()).slice(0, 22) + '=='

  const commentBoxTextKey         = `commentBoxText-${BINDING_KEY_SUFFIX}`
  const richCommentBoxTextKey     = `richCommentBoxText-${BINDING_KEY_SUFFIX}`
  const linkPreviewKey            = `commentBoxLinkPreviewIngestedContentId-${BINDING_KEY_SUFFIX}`
  const externalImageKey          = `commentBoxExternalImageUrl-${BINDING_KEY_SUFFIX}`

  // threadUrn dùng ActivityUrn (đúng theo curl thực tế — không phải UgcPost)
  const activityThreadUrn = {
    threadUrnActivityThreadUrn: {
      __typename: 'proto_com_linkedin_common_ActivityUrn',
      activityUrn: { activityId },
    },
  }

  const collectionBlock = {
    updateKey: {
      feedType: 3,
      items: [{
        feedUpdateUrn: {
          updateUrnActivityUrn: {
            __typename: 'proto_com_linkedin_common_ActivityUrn',
            activityUrn: { activityId },  // [1] activityId
          },
        },
        trackingId,
      }],
      isVideoCarousel: false,
    },
    threadUrn: activityThreadUrn,           // [2] activityId
  }

  const bindingFields = {
    commentFieldBinding:          { key: commentBoxTextKey,     namespace: 'MemoryNamespace' },
    richCommentFieldBinding:      { key: richCommentBoxTextKey, namespace: 'MemoryNamespace' },
    linkPreviewIngestedContentId: { key: linkPreviewKey,        namespace: 'MemoryNamespace' },
    externalImageUrl:             { key: externalImageKey,      namespace: 'MemoryNamespace' },
  }

  const requestedStateKeys = [
    { key: { value: { $case: 'id', id: commentBoxTextKey } } },
    { key: { value: { $case: 'id', id: richCommentBoxTextKey } } },
    { key: { value: { $case: 'id', id: linkPreviewKey } } },
    { key: { value: { $case: 'id', id: externalImageKey } } },
  ]

  // states xuất hiện 2 lần: top-level + requestedArguments.states
  const statesBlock = [
    { key: commentBoxTextKey,     namespace: 'MemoryNamespace', value: commentText,  originalProtoCase: 'stringValue' },     // [3] commentText
    { key: richCommentBoxTextKey, namespace: 'MemoryNamespace', value: { text: commentText, attribute: [], $type: 'TextModel', source: 'local' }, originalProtoCase: 'textModelForWrite' }, // [4] commentText
    { key: linkPreviewKey,        namespace: 'MemoryNamespace', value: '',           originalProtoCase: 'stringValue' },
    { key: externalImageKey,      namespace: 'MemoryNamespace', value: '',           originalProtoCase: 'stringValue' },
  ]

  const payload = {
    requestId: SDUI_COMMENT_REQUEST_ID,
    serverRequest: {
      requestId: SDUI_COMMENT_REQUEST_ID,
      requestedArguments: {
        $type: 'proto.sdui.actions.requests.RequestedArguments',
        ...(isType1 ? { requestedStateKeys } : {}),
        payload: { optimisticKey, collection: collectionBlock, ...bindingFields },
        requestMetadata: { $type: 'proto.sdui.common.RequestMetadata' },
      },
      onClientRequestFailureAction: {
        actions: [
          {
            $type: 'proto.sdui.actions.core.SetState',
            value: {
              state: {
                key: { key: { value: { $case: 'id', id: `optimisticCommentShowSocialFooter-${optimisticKey}` } } },
                value: { $case: 'booleanValue', booleanValue: false },
              },
            },
          },
          {
            $type: 'proto.sdui.actions.core.SetState',
            value: {
              state: {
                key: { key: { value: { $case: 'id', id: `optimisticCommentShowRetry-${optimisticKey}` } } },
                value: { $case: 'booleanValue', booleanValue: true },
              },
            },
          },
        ],
      },
      isApfcEnabled: isType1,
      isStreaming: false,
      rumPageKey: '',
    },
    states: statesBlock,
    requestedArguments: {
      $type: 'proto.sdui.actions.requests.RequestedArguments',
      payload: { optimisticKey, collection: collectionBlock, ...bindingFields },
      requestedStateKeys,
      requestMetadata: { $type: 'proto.sdui.common.RequestMetadata' },
      states: statesBlock,
      screenId: 'com.linkedin.sdui.flagshipnav.feed.UpdateDetail',
    },
  }

  // Build headers
  const headers: Record<string, string> = {
    accept: '*/*',
    'content-type': 'application/json',
    'csrf-token': session.csrfToken,
    'x-li-rsc-stream': 'true',
    'x-li-page-instance': captured['x-li-page-instance'] ?? 'urn:li:page:d_flagship3_detail_base;auto=',
    'x-li-track': captured['x-li-track'] ?? JSON.stringify({
      clientVersion: '0.2.6212',
      mpVersion: '0.2.6212',
      osName: 'web',
      timezoneOffset: 7,
      timezone: 'Asia/Saigon',
      deviceFormFactor: 'DESKTOP',
      mpName: 'web',
      displayDensity: 1,
      displayWidth: 1920,
      displayHeight: 1080,
    }),
  }
  if (captured['x-li-application-instance']) headers['x-li-application-instance'] = captured['x-li-application-instance']
  if (captured['x-li-application-version']) headers['x-li-application-version'] = captured['x-li-application-version']

  const url = new URL('https://www.linkedin.com/flagship-web/rsc-action/actions/server-request')
  url.searchParams.set('sduiid', SDUI_COMMENT_REQUEST_ID)
  url.searchParams.set('parentSpanId', btoa(Math.random().toString()).slice(0, 12))

  const res = await fetch(url.toString(), {
    method: 'POST',
    headers,
    credentials: 'include',
    body: JSON.stringify(payload),
  })
  const bodyText = await res.text().catch(() => '')
  if (!res.ok) return { ok: false, status: res.status, body: bodyText, error: `SDUI Comment HTTP ${res.status}` }
  return { ok: true, status: res.status, body: bodyText }
}

/** Like bằng GraphQL API cũ (voyager/graphql) — fallback nếu SDUI fail */
async function likePostGraphQL(
  session: ReturnType<typeof getSessionFromBrowser>,
  backendUpdateUrn: string,
  liHeaders: LiTrackHeaders | null,
): Promise<{ ok: boolean; status: number; body: string; error?: string }> {
  const body = {
    variables: { backendUpdateUrn, actionType: 'likeUpdate' },
    queryId: LIKE_QUERY_ID,
    includeWebMetadata: true,
  }

  const captured = liHeaders?.headers ?? {}
  const headers: Record<string, string> = {
    accept: 'application/vnd.linkedin.normalized+json+2.1',
    'content-type': 'application/json; charset=UTF-8',
    'csrf-token': session.csrfToken,
    'x-li-lang': captured['x-li-lang'] ?? 'en_US',
    'x-restli-protocol-version': captured['x-restli-protocol-version'] ?? '2.0.0',
  }
  if (captured['x-li-page-instance']) headers['x-li-page-instance'] = captured['x-li-page-instance']
  if (captured['x-li-track']) headers['x-li-track'] = captured['x-li-track']

  const res = await fetch(
    `https://www.linkedin.com/voyager/api/graphql?action=execute&queryId=${LIKE_QUERY_ID}`,
    { method: 'POST', headers, credentials: 'include', body: JSON.stringify(body) },
  )
  const bodyText = await res.text().catch(() => '')
  if (!res.ok) return { ok: false, status: res.status, body: bodyText, error: `GraphQL HTTP ${res.status}` }
  return { ok: true, status: res.status, body: bodyText }
}

/** Wrapper: thử SDUI trước, fallback GraphQL nếu lỗi */
async function likePost(
  session: ReturnType<typeof getSessionFromBrowser>,
  item: LikeItem,
  liHeaders: LiTrackHeaders | null,
): Promise<{ ok: boolean; status: number; body: string; error?: string; api: 'SDUI' | 'GraphQL' }> {
  // Thử SDUI API mới trước
  const sduiResult = await likePostSDUI(session, item.activityId, liHeaders, item.urnType)
  if (sduiResult.ok) return { ...sduiResult, api: 'SDUI' }

  // Fallback GraphQL nếu SDUI fail (có thể do header thiếu hoặc LinkedIn đổi API)
  const backendUpdateUrn = `urn:li:${item.urnType}:${item.activityId}`
  const graphqlResult = await likePostGraphQL(session, backendUpdateUrn, liHeaders)
  return { ...graphqlResult, api: 'GraphQL' }
}

async function runAutoLike(items: LikeItem[], delayBaseMs: number, delayJitterMs: number): Promise<void> {
  chrome.runtime.sendMessage({ type: 'AUTO_LIKE_COMMENT_STATUS', kind: 'like', status: 'running' })
  logAs('like', `▶ Auto Like — ${items.length} bài đã chọn`)

  const session = getSessionFromBrowser()
  logAs('like', `session ✓ csrf-token=${session.csrfToken.slice(0, 12)}… (host=${location.hostname})`)

  const liHeaders = await getRealLiTrackHeaders()
  const capturedNames = Object.keys(liHeaders?.headers ?? {})
  if (capturedNames.length) {
    logAs('like', `header thật bắt được: ${capturedNames.join(', ')} (lúc ${new Date(liHeaders!.capturedAt).toLocaleTimeString()})`)
  } else {
    logAs('like', 'chưa bắt được header thật nào — reload trang LinkedIn (F5) rồi mở lại bài viết để trang tự gửi request, sau đó thử lại', 'warn')
  }

  let ok = 0
  let sduiCount = 0
  let graphqlCount = 0

  for (let i = 0; i < items.length; i++) {
    if (cancelledJobs.has('like')) { logAs('like', '⏹ Đã hủy Auto Like'); break }
    const item = items[i]
    logAs('like', `[${i + 1}/${items.length}] Like → activityId=${item.activityId} — ${item.snippet.slice(0, 60)}…`)
    try {
      const r = await likePost(session, item, liHeaders)
      logAs('like', `  ${r.api} API → HTTP ${r.status} — body: ${r.body.slice(0, 300) || '(empty)'}`)
      if (r.ok) {
        logAs('like', `  ✓ ${r.api} request OK (HTTP 2xx) — kiểm tra lại trên LinkedIn để chắc chắn đã like`)
        ok++
        if (r.api === 'SDUI') sduiCount++; else graphqlCount++
      } else {
        logAs('like', `  ✗ ${r.error}`, 'warn')
      }
    } catch (e) {
      logAs('like', `  ✗ fetch lỗi: ${e instanceof Error ? e.message : String(e)}`, 'error')
    }
    if (i < items.length - 1) {
      const wait = delayBaseMs + Math.floor(Math.random() * delayJitterMs)
      logAs('like', `  ⏳ đợi ${(wait / 1000).toFixed(0)}s trước lần tiếp theo…`)
      await new Promise(r => setTimeout(r, wait))
    }
  }

  const likeCancelled = cancelledJobs.has('like')
  if (!likeCancelled) logAs('like', `✓ Auto Like done — ${ok}/${items.length} thành công (SDUI: ${sduiCount}, GraphQL: ${graphqlCount})`)
  chrome.runtime.sendMessage({ type: 'AUTO_LIKE_COMMENT_STATUS', kind: 'like', status: likeCancelled ? 'cancelled' : 'done' })
}

async function runAutoComment(items: LikeItem[], delayBaseMs: number, delayJitterMs: number): Promise<void> {
  chrome.runtime.sendMessage({ type: 'AUTO_LIKE_COMMENT_STATUS', kind: 'comment', status: 'running' })
  logAs('comment', `▶ Auto Comment — ${items.length} bài đã chọn`)

  const session = getSessionFromBrowser()
  logAs('comment', `session ✓ csrf-token=${session.csrfToken.slice(0, 12)}… (host=${location.hostname})`)

  const liHeaders = await getRealLiTrackHeaders()
  const capturedNames = Object.keys(liHeaders?.headers ?? {})
  if (capturedNames.length) {
    logAs('comment', `header thật bắt được: ${capturedNames.join(', ')} (lúc ${new Date(liHeaders!.capturedAt).toLocaleTimeString()})`)
  } else {
    logAs('comment', 'chưa bắt được header thật nào — reload trang LinkedIn (F5) rồi thử lại', 'warn')
  }

  let ok = 0

  for (let i = 0; i < items.length; i++) {
    if (cancelledJobs.has('comment')) { logAs('comment', '⏹ Đã hủy Auto Comment'); break }
    const item = items[i]
    const commentText = item.message ?? COMMENT_TEXT_HARDCODE

    logAs('comment', `[${i + 1}/${items.length}] Comment → activityId=${item.activityId} (${item.urnType})`)
    logAs('comment', `  Text: "${commentText}"`)

    if (!commentText) {
      logAs('comment', `  ⚠ Không có message — bỏ qua`, 'warn')
      continue
    }

    try {
      const r = await commentPostSDUI(session, item.activityId, commentText, liHeaders, item.urnType)
      logAs('comment', `  SDUI Comment → HTTP ${r.status}`)
      logAs('comment', `  Response body: ${r.body.slice(0, 300) || '(empty)'}`)
      if (r.ok) {
        logAs('comment', `  ✓ Comment OK — kiểm tra lại trên LinkedIn`)
        ok++
      } else {
        logAs('comment', `  ✗ ${r.error}`, 'warn')
      }
    } catch (e) {
      logAs('comment', `  ✗ fetch lỗi: ${e instanceof Error ? e.message : String(e)}`, 'error')
    }

    if (i < items.length - 1) {
      const wait = delayBaseMs + Math.floor(Math.random() * delayJitterMs)
      logAs('comment', `  ⏳ đợi ${(wait / 1000).toFixed(0)}s trước lần tiếp theo…`)
      await new Promise(r => setTimeout(r, wait))
    }
  }

  const commentCancelled = cancelledJobs.has('comment')
  if (!commentCancelled) logAs('comment', `✓ Auto Comment done — ${ok}/${items.length} thành công`)
  chrome.runtime.sendMessage({ type: 'AUTO_LIKE_COMMENT_STATUS', kind: 'comment', status: commentCancelled ? 'cancelled' : 'done' })
}

function init() {
  // ── localStorage reader ──────────────────────────────────────────────────

  function readLocalStorage(): Record<string, string> {
    const entries: Record<string, string> = {}
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i)
      if (key) entries[key] = localStorage.getItem(key) ?? ''
    }
    return entries
  }

  // ── message handler ──────────────────────────────────────────────────────

  chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
    if (message.type === 'GET_LOCAL_STORAGE') {
      try {
        sendResponse({ ok: true, data: readLocalStorage(), url: location.href })
      } catch (e) {
        sendResponse({ ok: false, error: String(e) })
      }
      return true
    }

    if (message.type === 'CANCEL_JOB') {
      cancelledJobs.add(message.job as string)
      sendResponse({ ok: true })
      return true
    }

    if (message.type === 'START_CRAWL_LEAD') {
      cancelledJobs.delete('lead')
      fetchAllLeads((progress: CrawlProgress) => {
        chrome.runtime.sendMessage(progress)
      }, () => cancelledJobs.has('lead'))
      .then(leads => {
        chrome.runtime.sendMessage({ type: 'CRAWL_LEAD_RESULT', ok: true, count: leads.length })
      })
      .catch((err: unknown) => {
        chrome.runtime.sendMessage({
          type: 'CRAWL_LEAD_RESULT',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      })
      sendResponse({ ok: true, started: true })
      return true
    }

    if (message.type === 'START_AUTO_LIKE_RUN') {
      cancelledJobs.delete('like')
      runAutoLike(message.items, message.delayBaseMs, message.delayJitterMs).catch((err: unknown) => {
        logAs('like', `✗ Auto Like: ${err instanceof Error ? err.message : String(err)}`, 'error')
        chrome.runtime.sendMessage({ type: 'AUTO_LIKE_COMMENT_STATUS', kind: 'like', status: 'error' })
      })
      sendResponse({ ok: true, started: true })
      return true
    }

    if (message.type === 'START_AUTO_COMMENT_RUN') {
      cancelledJobs.delete('comment')
      runAutoComment(message.items, message.delayBaseMs, message.delayJitterMs).catch((err: unknown) => {
        logAs('comment', `✗ Auto Comment: ${err instanceof Error ? err.message : String(err)}`, 'error')
        chrome.runtime.sendMessage({ type: 'AUTO_LIKE_COMMENT_STATUS', kind: 'comment', status: 'error' })
      })
      sendResponse({ ok: true, started: true })
      return true
    }

    if (message.type === 'RUN_AUTO_CONNECT') {
      // Guard: chỉ chạy trên LinkedIn — content script load trên mọi trang (all_frames)
      if (!location.hostname.includes('linkedin.com')) {
        sendResponse({ ok: false, error: `wrong host: ${location.hostname}` })
        return true
      }
      runAutoConnect(message.rows as SheetRow[], message.payload as AutoPayload).catch((err: unknown) => {
        chrome.runtime.sendMessage({ type: 'LOG_ENTRY', level: 'error', source: 'sheet', text: `✗ Auto Connect: ${err instanceof Error ? err.message : String(err)}`, ts: Date.now() })
      })
      sendResponse({ ok: true, started: true })
      return true
    }

    if (message.type === 'START_AUTO_MESSAGE') {
      cancelledJobs.delete('message')
      runAutoMessage(message.payload).catch((err: unknown) => {
        chrome.runtime.sendMessage({ type: 'LOG_ENTRY', level: 'error', source: 'sheet', text: `✗ Auto Message: ${err instanceof Error ? err.message : String(err)}`, ts: Date.now() })
      })
      sendResponse({ ok: true, started: true })
      return true
    }

    if (message.type === 'START_CRAWL_COMPANY') {
      cancelledJobs.delete('company')
      fetchAllCompanies(
        (progress: CompanyCrawlProgress) => { chrome.runtime.sendMessage(progress) },
        message.startIdx,
        message.endIdx,
        () => cancelledJobs.has('company')
      )
      .then(companies => {
        chrome.runtime.sendMessage({ type: 'CRAWL_COMPANY_RESULT', ok: true, count: companies.length })
      })
      .catch((err: unknown) => {
        chrome.runtime.sendMessage({
          type: 'CRAWL_COMPANY_RESULT',
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        })
      })
      sendResponse({ ok: true, started: true })
      return true
    }
  })
}

export {}
