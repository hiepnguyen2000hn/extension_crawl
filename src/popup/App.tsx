// src/popup/App.tsx
import React, { useState, useEffect, useCallback, useRef } from 'react'
import type { CrawlProgress, CrawlResult, CompanyCrawlProgress, CompanyCrawlResult, LogEntry, CrawlCSVReady } from '../lib/types'
import { checkServer, crawlUrl, type CrawlUrlResult } from '../lib/crawlWebsite'
import type { LikeableItem } from '../lib/directSheet'
import { getAuthHeaders } from '../lib/supabase'

type BtnStatus = 'idle' | 'fetching' | 'enriching' | 'done' | 'error' | 'cancelled'
type AppTab = 'linkedin' | 'website' | 'sheet'
type SheetMode = 'enrich' | 'linkedin' | 'auto' | 'genmsg'
type AutoAction = 'message' | 'connect'
type CrawlRunMode = 'live' | 'queue' | 'schedule'

interface ProgressState {
  phase: 'fetch' | 'enrich' | 'done' | 'error'
  fetched: number; total: number; current: number; error?: string
}

const DEFAULT_PROGRESS: ProgressState = { phase: 'fetch', fetched: 0, total: 0, current: 0 }
const MAX_LOGS = 200

// Blob + object URL — không dùng data: URL qua background nữa vì với file lớn
// (vài trăm KB+) chrome.downloads.download() với data: URL fail âm thầm, không
// báo lastError (khác hẳn khi test với file nhỏ). Blob URL tạo ở popup (có DOM)
// không bị giới hạn kích thước này.
function downloadCsv(content: string, filename: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  chrome.downloads.download({ url, filename, saveAs: false }, () => {
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  })
}

type IncomingMsg = CrawlProgress | CrawlResult | CompanyCrawlProgress | CompanyCrawlResult | LogEntry | CrawlCSVReady

export default function App() {
  const manifest = chrome.runtime.getManifest()

  const [tabUrl, setTabUrl] = useState('—')
  const [tabId,  setTabId]  = useState<number | null>(null)
  const [tick,   setTick]   = useState(false)

  // ── LinkedIn tab state ────────────────────────────────────────────────────
  const [leadStatus,    setLeadStatus]    = useState<BtnStatus>('idle')
  const [leadProgress,  setLeadProgress]  = useState<ProgressState>(DEFAULT_PROGRESS)
  const [companyStatus,   setCompanyStatus]   = useState<BtnStatus>('idle')
  const [companyProgress, setCompanyProgress] = useState<ProgressState>(DEFAULT_PROGRESS)
  const [leadCsv,    setLeadCsv]    = useState<{ csv: string; filename: string } | null>(null)
  const [companyCsv, setCompanyCsv] = useState<{ csv: string; filename: string } | null>(null)

  // ── Website tab state ─────────────────────────────────────────────────────
  const [websiteUrl,    setWebsiteUrl]    = useState('')
  const [websiteStatus, setWebsiteStatus] = useState<BtnStatus>('idle')
  const [websiteResult, setWebsiteResult] = useState<CrawlUrlResult | null>(null)

  // ── Sheet tab state ───────────────────────────────────────────────────────
  const [sheetMode,     setSheetMode]     = useState<SheetMode>('enrich')
  const [sheetPasteUrl, setSheetPasteUrl] = useState('')
  const [sheetId,       setSheetId]       = useState('')
  const [sheetGid,      setSheetGid]      = useState('')
  const [rowLimit,      setRowLimit]      = useState('15')
  const [colLinkedin,   setColLinkedin]   = useState('linkedUrl')
  const [sheetStatus,   setSheetStatus]   = useState<BtnStatus>('idle')
  const [autoAction,      setAutoAction]      = useState<AutoAction>('connect')
  const [messageTemplate, setMessageTemplate] = useState('')
  const [colMessage,       setColMessage]       = useState('connectMsg')
  const [connectDelayBase,   setConnectDelayBase]   = useState('10')
  const [connectDelayJitter, setConnectDelayJitter] = useState('10')
  const [autoStatus,      setAutoStatus]      = useState<BtnStatus>('idle')
  const [genMsgRegen,     setGenMsgRegen]     = useState(false)
  const [genCommentRegen, setGenCommentRegen] = useState(false)
  const [deepEnrichStatus, setDeepEnrichStatus] = useState<BtnStatus>('idle')
  const [deepEnrichRegen,  setDeepEnrichRegen]  = useState(false)
  const [likeStatus,      setLikeStatus]      = useState<BtnStatus>('idle')
  const [commentStatus,   setCommentStatus]   = useState<BtnStatus>('idle')
  const [likeModalOpen,   setLikeModalOpen]   = useState(false)
  const [likeItems,       setLikeItems]       = useState<LikeableItem[]>([])
  const [likeSelected,    setLikeSelected]    = useState<Record<string, boolean>>({})
  const [likeDelayBase,   setLikeDelayBase]   = useState('300')
  const [likeDelayJitter, setLikeDelayJitter] = useState('120')
  const [commentModalOpen,   setCommentModalOpen]   = useState(false)
  const [commentItems,       setCommentItems]       = useState<LikeableItem[]>([])
  const [commentSelected,    setCommentSelected]    = useState<Record<string, boolean>>({})
  const [commentDelayBase,   setCommentDelayBase]   = useState('300')
  const [commentDelayJitter, setCommentDelayJitter] = useState('120')

  // ── UI state ──────────────────────────────────────────────────────────────
  const [activeTab,  setActiveTab]  = useState<AppTab>('linkedin')
  const [logs, setLogs]             = useState<LogEntry[]>([])
  const [termOpen, setTermOpen]     = useState(true)
  const logEndRef = useRef<HTMLDivElement>(null)

  const pushLog = useCallback((entry: Omit<LogEntry, 'type'>) => {
    setLogs(prev => {
      const next = [...prev, { ...entry, type: 'LOG_ENTRY' as const }]
      return next.length > MAX_LOGS ? next.slice(-MAX_LOGS) : next
    })
  }, [])

  // ── Persist inputs + restore on open ─────────────────────────────────────
  useEffect(() => {
    chrome.storage.local.get(
      ['activeTab', 'websiteUrl', 'sheetPasteUrl', 'sheetId', 'sheetGid',
       'rowLimit', 'sheetMode', 'colLinkedin', 'savedLogs'],
      (d) => {
        if (d.activeTab)    setActiveTab(d.activeTab as AppTab)
        if (d.websiteUrl)   setWebsiteUrl(d.websiteUrl)
        if (d.sheetPasteUrl) setSheetPasteUrl(d.sheetPasteUrl)
        if (d.sheetId)      setSheetId(d.sheetId)
        if (d.sheetGid)     setSheetGid(d.sheetGid)
        if (d.rowLimit)     setRowLimit(d.rowLimit)
        if (d.sheetMode)    setSheetMode(d.sheetMode as SheetMode)
        if (d.colLinkedin)  setColLinkedin(d.colLinkedin)
        if (d.savedLogs)    setLogs(d.savedLogs)
      }
    )
    // sync enrich state từ background
    chrome.runtime.sendMessage({ type: 'GET_ENRICH_STATE' }, (res) => {
      if (!res) return
      const status = res.status === 'running' ? 'fetching' : res.status
      setSheetStatus(status as BtnStatus)
      if (res.logs?.length) {
        setLogs(prev => {
          const entries = (res.logs as string[]).map((text: string) => ({
            type: 'LOG_ENTRY' as const,
            level: /error|traceback/i.test(text) ? 'error' as const : 'info' as const,
            source: 'sheet' as const,
            text,
            ts: Date.now(),
          }))
          return [...prev, ...entries].slice(-MAX_LOGS)
        })
      }
    })
  }, [])

  useEffect(() => {
    chrome.storage.local.set({ activeTab, websiteUrl, sheetPasteUrl, sheetId, sheetGid, rowLimit, sheetMode, colLinkedin })
  }, [activeTab, websiteUrl, sheetPasteUrl, sheetId, sheetGid, rowLimit, sheetMode, colLinkedin])

  useEffect(() => {
    if (logs.length === 0) return
    chrome.storage.local.set({ savedLogs: logs.slice(-50) })
  }, [logs])

  // ── Notifications khi crawl xong ─────────────────────────────────────────
  const prevLead    = useRef<BtnStatus>('idle')
  const prevCompany = useRef<BtnStatus>('idle')
  const prevSheet   = useRef<BtnStatus>('idle')

  useEffect(() => {
    const notify = (id: string, title: string, message: string) => {
      chrome.notifications.create(id, { type: 'basic', iconUrl: 'assets/icon128.png', title, message })
    }
    if (prevLead.current !== leadStatus) {
      if (leadStatus === 'done')  notify('lead-done', 'Crawl Lead ✓', `Hoàn tất ${leadProgress.total} leads`)
      if (leadStatus === 'error') notify('lead-err',  'Crawl Lead ✗', 'Có lỗi xảy ra')
      prevLead.current = leadStatus
    }
  }, [leadStatus, leadProgress.total])

  useEffect(() => {
    const notify = (id: string, title: string, message: string) => {
      chrome.notifications.create(id, { type: 'basic', iconUrl: 'assets/icon128.png', title, message })
    }
    if (prevCompany.current !== companyStatus) {
      if (companyStatus === 'done')  notify('co-done', 'Crawl Company ✓', `Hoàn tất ${companyProgress.total} companies`)
      if (companyStatus === 'error') notify('co-err',  'Crawl Company ✗', 'Có lỗi xảy ra')
      prevCompany.current = companyStatus
    }
  }, [companyStatus, companyProgress.total])

  useEffect(() => {
    const notify = (id: string, title: string, message: string) => {
      chrome.notifications.create(id, { type: 'basic', iconUrl: 'assets/icon128.png', title, message })
    }
    if (prevSheet.current !== sheetStatus) {
      if (sheetStatus === 'done')  notify('sheet-done', 'Sheet ✓', 'Crawl hoàn tất')
      if (sheetStatus === 'error') notify('sheet-err',  'Sheet ✗', 'Có lỗi xảy ra')
      prevSheet.current = sheetStatus
    }
  }, [sheetStatus])

  // ── Blink cursor ──────────────────────────────────────────────────────────
  useEffect(() => {
    const id = setInterval(() => setTick(t => !t), 530)
    return () => clearInterval(id)
  }, [])

  // ── Active tab URL ────────────────────────────────────────────────────────
  useEffect(() => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const t = tabs[0]
      if (t) { setTabUrl(t.url ?? '—'); setTabId(t.id ?? null) }
    })
  }, [])

  // ── Auto-scroll terminal ──────────────────────────────────────────────────
  const termBodyRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    logEndRef.current?.scrollIntoView({ behavior: 'smooth' })
  }, [logs])

  // Scroll về đầu khi chuyển tab
  useEffect(() => {
    if (termBodyRef.current) termBodyRef.current.scrollTop = 0
  }, [activeTab])

  // ── Message listener ──────────────────────────────────────────────────────
  useEffect(() => {
    const handler = (msg: IncomingMsg & { line?: string; status?: string }) => {
      if (msg.type === 'LOG_ENTRY') {
        setLogs(prev => { const n = [...prev, msg as LogEntry]; return n.length > MAX_LOGS ? n.slice(-MAX_LOGS) : n })
        return
      }
      if (msg.type === 'ENRICH_LOG') {
        const text = msg.line ?? ''
        pushLog({ level: /error|traceback/i.test(text) ? 'error' : 'info', source: 'sheet', text, ts: Date.now() })
        return
      }
      if (msg.type === 'ENRICH_STATUS') {
        const s = msg.status ?? ''
        setSheetStatus(s === 'running' ? 'fetching' : s as BtnStatus)
        return
      }
      if (msg.type === 'CRAWL_LEAD_PROGRESS') {
        const p = msg as CrawlProgress
        if (p.phase === 'fetch')     { setLeadStatus('fetching');  setLeadProgress(prev => ({ ...prev, phase: 'fetch', fetched: p.fetched ?? prev.fetched, total: p.total ?? prev.total })) }
        if (p.phase === 'enrich')    { setLeadStatus('enriching'); setLeadProgress(prev => ({ ...prev, phase: 'enrich', current: p.current ?? prev.current, total: p.total ?? prev.total })) }
        if (p.phase === 'done')      { setLeadStatus('done');      setLeadProgress(prev => ({ ...prev, phase: 'done', total: p.total ?? prev.total })); pushLog({ level: 'info', source: 'lead', text: `✓ ${p.total} leads`, ts: Date.now() }) }
        if (p.phase === 'cancelled') { setLeadStatus('cancelled'); setLeadProgress(prev => ({ ...prev, phase: 'done', total: p.total ?? prev.total })); pushLog({ level: 'info', source: 'lead', text: `⏹ Đã hủy — ${p.total} leads`, ts: Date.now() }) }
      }
      if (msg.type === 'CRAWL_LEAD_RESULT') {
        const r = msg as CrawlResult & { queued?: boolean; jobId?: string }
        if (r.queued) {
          setLeadStatus('done')
          pushLog({ level: 'info', source: 'lead', text: `✓ Job queued (ID: ${r.jobId})`, ts: Date.now() })
        } else if (!r.ok) {
          setLeadStatus('error')
          pushLog({ level: 'error', source: 'lead', text: `✗ ${r.error}`, ts: Date.now() })
        }
      }
      if (msg.type === 'CRAWL_COMPANY_PROGRESS') {
        const p = msg as CompanyCrawlProgress
        if (p.phase === 'fetch')     { setCompanyStatus('fetching');  setCompanyProgress(prev => ({ ...prev, phase: 'fetch', fetched: p.fetched ?? prev.fetched, total: p.total ?? prev.total })) }
        if (p.phase === 'enrich')    { setCompanyStatus('enriching'); setCompanyProgress(prev => ({ ...prev, phase: 'enrich', current: p.current ?? prev.current, total: p.total ?? prev.total })) }
        if (p.phase === 'done')      { setCompanyStatus('done');      setCompanyProgress(prev => ({ ...prev, phase: 'done', total: p.total ?? prev.total })); pushLog({ level: 'info', source: 'company', text: `✓ ${p.total} companies`, ts: Date.now() }) }
        if (p.phase === 'cancelled') { setCompanyStatus('cancelled'); setCompanyProgress(prev => ({ ...prev, phase: 'done', total: p.total ?? prev.total })); pushLog({ level: 'info', source: 'company', text: `⏹ Đã hủy — ${p.total} companies`, ts: Date.now() }) }
      }
      if (msg.type === 'CRAWL_COMPANY_RESULT') {
        const r = msg as CompanyCrawlResult & { queued?: boolean; jobId?: string }
        if (r.queued) {
          setCompanyStatus('done')
          pushLog({ level: 'info', source: 'company', text: `✓ Job queued (ID: ${r.jobId})`, ts: Date.now() })
        } else if (!r.ok) {
          setCompanyStatus('error')
          pushLog({ level: 'error', source: 'company', text: `✗ ${r.error}`, ts: Date.now() })
        }
      }
      if (msg.type === 'AUTO_LIKE_COMMENT_LOG') {
        const m = msg as unknown as { kind: 'like' | 'comment'; line: string }
        pushLog({ level: /error|traceback/i.test(m.line) ? 'error' : 'info', source: m.kind, text: m.line, ts: Date.now() })
        return
      }
      if (msg.type === 'AUTO_LIKE_COMMENT_STATUS') {
        const m = msg as unknown as { kind: 'like' | 'comment'; status: string }
        const s = m.status === 'running' ? 'fetching' : m.status as BtnStatus
        if (m.kind === 'like') setLikeStatus(s); else setCommentStatus(s)
        return
      }
      if (msg.type === 'LIKE_COMMENT_RESULT') {
        const r = msg as unknown as { kind: 'like' | 'comment'; ok: boolean; jobId?: string; error?: string }
        if (r.kind === 'like') {
          if (r.ok) {
            setLikeStatus('done')
            pushLog({ level: 'info', source: 'like', text: `✓ Job queued (ID: ${r.jobId})`, ts: Date.now() })
          } else {
            setLikeStatus('error')
            pushLog({ level: 'error', source: 'like', text: `✗ ${r.error}`, ts: Date.now() })
          }
        } else {
          if (r.ok) {
            setCommentStatus('done')
            pushLog({ level: 'info', source: 'comment', text: `✓ Job queued (ID: ${r.jobId})`, ts: Date.now() })
          } else {
            setCommentStatus('error')
            pushLog({ level: 'error', source: 'comment', text: `✗ ${r.error}`, ts: Date.now() })
          }
        }
        return
      }
      if (msg.type === 'CRAWL_LEAD_CSV')    { setLeadCsv({ csv: (msg as CrawlCSVReady).csv, filename: (msg as CrawlCSVReady).filename }) }
      if (msg.type === 'CRAWL_COMPANY_CSV') { setCompanyCsv({ csv: (msg as CrawlCSVReady).csv, filename: (msg as CrawlCSVReady).filename }) }
    }
    chrome.runtime.onMessage.addListener(handler)
    return () => chrome.runtime.onMessage.removeListener(handler)
  }, [pushLog])

  // ── sendToTab helper ──────────────────────────────────────────────────────
  // Luôn truy vấn tab active tại thời điểm gọi thay vì dùng `tabId` đã lưu trong
  // state — side panel tồn tại xuyên suốt khi user đổi/đóng tab, nên tabId lưu
  // sẵn dễ bị stale (Chrome báo "No tab with id: ..." và message không tới nơi).
  const sendToTab = useCallback(async (message: object) => {
    // Ưu tiên tab LinkedIn đang active; nếu tab active không phải LinkedIn
    // (e.g. user click từ side panel trong khi tab khác đang focus) thì tìm
    // bất kỳ tab LinkedIn nào đang mở trong cửa sổ hiện tại.
    let tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    if (!tabs[0]?.url?.includes('linkedin.com')) {
      const liTabs = await chrome.tabs.query({ url: '*://*.linkedin.com/*', currentWindow: true })
      if (liTabs.length) tabs = liTabs
    }
    const liveTabId = tabs[0]?.id
    if (!liveTabId) throw new Error('Không tìm thấy tab LinkedIn nào đang mở')
    // frameId: 0 = frame chính (top-level) — content script cũng chạy trong mọi
    // iframe con (all_frames: true trong manifest, kể cả iframe ad-tracking), nên
    // nếu không giới hạn frame, action sẽ chạy nhầm trong iframe với context sai
    // (referer sai, thiếu header trang thật) thay vì trang LinkedIn thật.
    return new Promise<void>((resolve, reject) => {
      chrome.tabs.sendMessage(liveTabId, message, { frameId: 0 }, () => {
        if (chrome.runtime.lastError) {
          // Reset __CL_INIT__ so the guard in content.ts allows init() to re-run —
          // globalThis of an isolated world survives extension reloads, so the flag
          // can stay true even though the onMessage listener behind it is dead.
          chrome.scripting.executeScript({
            target: { tabId: liveTabId, frameIds: [0] },
            func: () => { (globalThis as Record<string, unknown>)['__CL_INIT__'] = false },
          }, () => {
            chrome.scripting.executeScript({ target: { tabId: liveTabId }, files: ['content/content.js'] }, () => {
              if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return }
              chrome.tabs.sendMessage(liveTabId, message, { frameId: 0 }, () => {
                if (chrome.runtime.lastError) reject(new Error(chrome.runtime.lastError.message))
                else resolve()
              })
            })
          })
        } else resolve()
      })
    })
  }, [])

  // ── LinkedIn crawl mode ───────────────────────────────────────────────────
  const [crawlRunMode,  setCrawlRunMode]  = useState<CrawlRunMode>('queue')
  const [scheduledAt,   setScheduledAt]   = useState('')  // ISO datetime local

  // ── Handlers ──────────────────────────────────────────────────────────────
  const handleCrawlLead = useCallback(() => {
    setLeadStatus('fetching'); setLeadProgress(DEFAULT_PROGRESS); setLeadCsv(null)
    const modeLabel = crawlRunMode === 'live' ? 'live' : crawlRunMode === 'schedule' ? 'scheduled' : 'queued'
    pushLog({ level: 'info', source: 'lead', text: `▶ CRAWL LEAD (BE · ${modeLabel})`, ts: Date.now() })
    chrome.runtime.sendMessage({
      type: 'START_CRAWL_LEAD_BE',
      payload: {
        spreadsheet_id: sheetId.trim() || null,
        gid:   sheetGid ? Number(sheetGid) : null,
        run_now: crawlRunMode === 'live',
        ...(crawlRunMode === 'schedule' && scheduledAt
          ? { scheduled_at: new Date(scheduledAt).toISOString() }
          : {}),
      },
    }, (res) => {
      if (!res?.ok) {
        setLeadStatus('error')
        pushLog({ level: 'error', source: 'lead', text: res?.error ?? 'Không gửi được lệnh crawl', ts: Date.now() })
      }
    })
  }, [sheetId, sheetGid, crawlRunMode, scheduledAt, pushLog])

  const handleCancelLead = useCallback(() => {
    pushLog({ level: 'info', source: 'lead', text: '⏹ Đang hủy…', ts: Date.now() })
    chrome.runtime.sendMessage({ type: 'CANCEL_CRAWL_LEAD_BE' })
  }, [pushLog])

  const handleCrawlCompany = useCallback(() => {
    setCompanyStatus('fetching'); setCompanyProgress(DEFAULT_PROGRESS); setCompanyCsv(null)
    const modeLabel = crawlRunMode === 'live' ? 'live' : crawlRunMode === 'schedule' ? 'scheduled' : 'queued'
    pushLog({ level: 'info', source: 'company', text: `▶ CRAWL COMPANY (BE · ${modeLabel})`, ts: Date.now() })
    chrome.runtime.sendMessage({
      type: 'START_CRAWL_COMPANY_BE',
      payload: {
        spreadsheet_id: sheetId.trim() || null,
        gid:   sheetGid ? Number(sheetGid) : null,
        run_now: crawlRunMode === 'live',
        ...(crawlRunMode === 'schedule' && scheduledAt
          ? { scheduled_at: new Date(scheduledAt).toISOString() }
          : {}),
      },
    }, (res) => {
      if (!res?.ok) {
        setCompanyStatus('error')
        pushLog({ level: 'error', source: 'company', text: res?.error ?? 'Không gửi được lệnh crawl', ts: Date.now() })
      }
    })
  }, [sheetId, sheetGid, crawlRunMode, scheduledAt, pushLog])

  const handleCancelCompany = useCallback(() => {
    pushLog({ level: 'info', source: 'company', text: '⏹ Đang hủy…', ts: Date.now() })
    chrome.runtime.sendMessage({ type: 'CANCEL_CRAWL_COMPANY_BE' })
  }, [pushLog])

  const websiteAbortRef = useRef<AbortController | null>(null)

const handleCrawlWebsite = useCallback(async () => {
    const url = websiteUrl.trim()
    if (!url) return
    setWebsiteStatus('fetching')
    setWebsiteResult(null)
    pushLog({ level: 'info', source: 'website', text: `▶ crawling ${url}`, ts: Date.now() })
    const alive = await checkServer()
    if (!alive) { setWebsiteStatus('error'); pushLog({ level: 'error', source: 'website', text: '✗ server offline — chạy: python -m uvicorn server:app --port 3006', ts: Date.now() }); return }
    const controller = new AbortController()
    websiteAbortRef.current = controller
    let res: CrawlUrlResult
    try {
      res = await crawlUrl(url, controller.signal)
    } catch (e: unknown) {
      if (e instanceof Error && e.name === 'AbortError') {
        setWebsiteStatus('cancelled')
        pushLog({ level: 'info', source: 'website', text: '⏹ Đã hủy', ts: Date.now() })
        return
      }
      setWebsiteStatus('error')
      pushLog({ level: 'error', source: 'website', text: e instanceof Error ? e.message : String(e), ts: Date.now() })
      return
    }
    if (res.ok) {
      pushLog({ level: 'info', source: 'website', text: `✓ crawled ${res.markdown.length} chars`, ts: Date.now() })
      if (res.linh_vuc)       pushLog({ level: 'info', source: 'website', text: `Lĩnh vực: ${res.linh_vuc}`, ts: Date.now() })
      if (res.tuyen_dung)     pushLog({ level: 'info', source: 'website', text: `Tuyển dụng:\n${res.tuyen_dung}`, ts: Date.now() })
      if (res.blog)           pushLog({ level: 'info', source: 'website', text: `Blog:\n${res.blog}`, ts: Date.now() })
      if (res.du_an_gan_nhat) pushLog({ level: 'info', source: 'website', text: `Dự án: ${res.du_an_gan_nhat}`, ts: Date.now() })
      if (res.doi_tac)        pushLog({ level: 'info', source: 'website', text: `Đối tác: ${res.doi_tac}`, ts: Date.now() })
      setWebsiteResult(res)
      setWebsiteStatus('done')
    } else {
      pushLog({ level: 'error', source: 'website', text: `✗ ${res.error}`, ts: Date.now() })
      setWebsiteStatus('error')
    }
  }, [websiteUrl, pushLog])

  const handleCancelWebsite = useCallback(() => {
    websiteAbortRef.current?.abort()
  }, [])

  const handleSheetUrlPaste = useCallback((raw: string) => {
    setSheetPasteUrl(raw)
    const idMatch  = raw.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/)
    const gidMatch = raw.match(/[?#&]gid=(\d+)/)
    if (idMatch)  setSheetId(idMatch[1])
    if (gidMatch) setSheetGid(gidMatch[1])
  }, [])

  const handleStartSheet = useCallback(() => {
    if (!sheetId.trim()) return
    setSheetStatus('fetching')
    const modeLabel = sheetMode === 'enrich' ? 'Company' : sheetMode === 'genmsg' ? 'Gen Message' : 'LinkedIn Posts'
    pushLog({ level: 'info', source: 'sheet', text: `▶ ${modeLabel} — ${sheetId.slice(0, 16)}… limit=${rowLimit || 'all'}`, ts: Date.now() })
    const payload = { spreadsheet_id: sheetId.trim(), gid: sheetGid ? Number(sheetGid) : null, limit: rowLimit ? Number(rowLimit) : null }
    const msgType = sheetMode === 'enrich' ? 'START_ENRICH_SHEET'
                  : sheetMode === 'genmsg' ? 'START_GEN_CONNECT_MSG'
                  : 'START_LINKEDIN_SHEET'
    const fullPayload = sheetMode === 'linkedin' ? { ...payload, col_linkedin: colLinkedin }
                      : sheetMode === 'genmsg'   ? { ...payload, regen: genMsgRegen }
                      : payload
    chrome.runtime.sendMessage({ type: msgType, payload: fullPayload })
  }, [sheetId, sheetGid, rowLimit, sheetMode, colLinkedin, pushLog])

  const handleCancelSheet = useCallback(() => {
    pushLog({ level: 'info', source: 'sheet', text: '⏹ Đang hủy…', ts: Date.now() })
    chrome.runtime.sendMessage({ type: 'RESET_ENRICH' })
  }, [pushLog])

  const handleStartGenComment = useCallback(() => {
    if (!sheetId.trim()) return
    setSheetStatus('fetching')
    pushLog({ level: 'info', source: 'sheet', text: `▶ Gen Comment (AI) — ${sheetId.slice(0, 16)}… limit=${rowLimit || 'all'}`, ts: Date.now() })
    const payload = {
      spreadsheet_id: sheetId.trim(),
      gid: sheetGid ? Number(sheetGid) : null,
      limit: rowLimit ? Number(rowLimit) : null,
      regen: genCommentRegen,
    }
    chrome.runtime.sendMessage({ type: 'START_GEN_POST_COMMENT', payload })
  }, [sheetId, sheetGid, rowLimit, genCommentRegen, pushLog])

  const handleStartDeepEnrich = useCallback(async () => {
    if (!sheetId.trim()) return
    setDeepEnrichStatus('fetching')
    pushLog({ level: 'info', source: 'sheet', text: `▶ Deep Enrich — tìm X/FB/IG… limit=${rowLimit || 'all'}`, ts: Date.now() })
    const authHeaders = await getAuthHeaders()
    const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://10.1.4.200:3006'
    const res = await fetch(`${API_URL}/deep-enrich`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({
        spreadsheet_id: sheetId.trim(),
        gid: sheetGid ? Number(sheetGid) : null,
        limit: rowLimit ? Number(rowLimit) : null,
        regen: deepEnrichRegen,
      }),
    }).catch(e => { pushLog({ level: 'error', source: 'sheet', text: `✗ ${e.message}`, ts: Date.now() }); return null })
    if (!res?.body) { setDeepEnrichStatus('error'); return }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buf += decoder.decode(value, { stream: true })
      const parts = buf.split('\n\n'); buf = parts.pop() ?? ''
      for (const part of parts) {
        for (const line of part.split('\n')) {
          if (!line.startsWith('data: ')) continue
          const text = line.slice(6).trim()
          if (text.startsWith('__EXIT__:')) { setDeepEnrichStatus(text === '__EXIT__:0' ? 'done' : 'error'); return }
          if (text) pushLog({ level: /✗|error/i.test(text) ? 'error' : 'info', source: 'sheet', text, ts: Date.now() })
        }
      }
    }
    setDeepEnrichStatus('done')
  }, [sheetId, sheetGid, rowLimit, deepEnrichRegen, pushLog])

  const handleAutoAction = useCallback(() => {
    if (!sheetId.trim()) return
    setAutoStatus('fetching')
    const label = autoAction === 'connect' ? 'Auto Connect' : 'Auto Message'
    pushLog({ level: 'info', source: 'sheet', text: `▶ ${label} — ${sheetId.slice(0, 16)}… limit=${rowLimit || 'all'}`, ts: Date.now() })
    const payload: Record<string, unknown> = {
      spreadsheet_id: sheetId.trim(),
      gid: sheetGid ? Number(sheetGid) : null,
      limit: rowLimit ? Number(rowLimit) : null,
      col_linkedin: colLinkedin,
    }
    if (autoAction === 'message') payload['message_template'] = messageTemplate
    if (autoAction === 'connect') {
      payload['col_message'] = colMessage || 'connectMsg'
      payload['delay_base_ms'] = Math.max(0, Number(connectDelayBase) || 0) * 1000
      payload['delay_jitter_ms'] = Math.max(0, Number(connectDelayJitter) || 0) * 1000
    }
    const msgType = autoAction === 'connect' ? 'START_AUTO_CONNECT' : 'START_AUTO_MESSAGE'
    // Gửi qua background SW thay vì sendToTab để tránh lỗi "Receiving end does not exist"
    // khi content script chưa inject vào tab LinkedIn
    chrome.runtime.sendMessage({ type: msgType, payload }, (res) => {
      if (!res?.ok) {
        setAutoStatus('error')
        pushLog({ level: 'error', source: 'sheet', text: res?.error ?? 'Không thể kết nối tới tab LinkedIn', ts: Date.now() })
      }
    })
  }, [sheetId, sheetGid, rowLimit, autoAction, messageTemplate, colMessage, connectDelayBase, connectDelayJitter, colLinkedin, sendToTab, pushLog])

  const handleCancelAuto = useCallback(() => {
    pushLog({ level: 'info', source: 'sheet', text: '⏹ Đang hủy — sẽ dừng sau bước hiện tại…', ts: Date.now() })
    if (autoAction === 'connect') {
      chrome.runtime.sendMessage({ type: 'CANCEL_AUTO_CONNECT' })
    } else {
      sendToTab({ type: 'CANCEL_JOB', job: 'message' }).catch(() => {})
    }
    setAutoStatus('cancelled')
  }, [autoAction, sendToTab, pushLog])

  const handleOpenAutoComment = useCallback(() => {
    if (!sheetId.trim()) return
    setCommentStatus('fetching')
    pushLog({ level: 'info', source: 'comment', text: `▶ Auto Comment — đọc sheet…`, ts: Date.now() })
    const payload = { spreadsheet_id: sheetId.trim(), gid: sheetGid ? Number(sheetGid) : null }
    chrome.runtime.sendMessage({ type: 'START_AUTO_LIKE_FETCH', payload }, (res) => {
      if (!res?.ok) {
        setCommentStatus('error')
        pushLog({ level: 'error', source: 'comment', text: `✗ ${res?.error ?? 'unknown error'}`, ts: Date.now() })
        return
      }
      const items = res.items as LikeableItem[]
      setCommentStatus('idle')
      pushLog({ level: 'info', source: 'comment', text: `Tìm thấy ${items.length} bài viết có thể comment`, ts: Date.now() })
      setCommentItems(items)
      const grouped = items.reduce((acc, item) => {
        const key = item.entityUrn || item.name || 'Unknown'
        if (!acc[key]) acc[key] = []
        acc[key].push(item)
        return acc
      }, {} as Record<string, LikeableItem[]>)
      setCommentSelected(Object.fromEntries(Object.keys(grouped).map(k => [k, true])))
      setCommentModalOpen(true)
    })
  }, [sheetId, sheetGid, pushLog])

  const handleSubmitAutoComment = useCallback(() => {
    const grouped = commentItems.reduce((acc, item) => {
      const key = item.entityUrn || item.name || 'Unknown'
      if (!acc[key]) acc[key] = []
      acc[key].push(item)
      return acc
    }, {} as Record<string, LikeableItem[]>)
    const selectedPosts = Object.entries(grouped)
      .filter(([key]) => commentSelected[key])
      .flatMap(([, posts]) => posts)
    if (!selectedPosts.length) return
    setCommentModalOpen(false)
    setCommentStatus('fetching')
    const selectedUserCount = Object.keys(grouped).filter(k => commentSelected[k]).length
    pushLog({ level: 'info', source: 'comment', text: `▶ Auto Comment — ${selectedPosts.length} bài (${selectedUserCount} users)`, ts: Date.now() })
    const delayBaseMs = Math.max(0, Number(commentDelayBase) || 0) * 1000
    const delayJitterMs = Math.max(0, Number(commentDelayJitter) || 0) * 1000
    chrome.runtime.sendMessage({
      type: 'START_AUTO_COMMENT_BE',
      items: selectedPosts,
      delayBaseMs,
      delayJitterMs,
    }, (res) => {
      if (!res?.ok) {
        setCommentStatus('error')
        pushLog({ level: 'error', source: 'comment', text: res?.error ?? 'Không gửi được job', ts: Date.now() })
      }
    })
  }, [commentItems, commentSelected, commentDelayBase, commentDelayJitter, sendToTab, pushLog])

  const handleCancelComment = useCallback(() => {
    pushLog({ level: 'info', source: 'comment', text: '⏹ Đang hủy…', ts: Date.now() })
    sendToTab({ type: 'CANCEL_JOB', job: 'comment' }).catch(() => {})
  }, [sendToTab, pushLog])

  const handleOpenAutoLike = useCallback(() => {
    if (!sheetId.trim()) return
    setLikeStatus('fetching')
    pushLog({ level: 'info', source: 'like', text: `▶ Auto Like — đọc sheet…`, ts: Date.now() })
    const payload = { spreadsheet_id: sheetId.trim(), gid: sheetGid ? Number(sheetGid) : null }
    chrome.runtime.sendMessage({ type: 'START_AUTO_LIKE_FETCH', payload }, (res) => {
      if (!res?.ok) {
        setLikeStatus('error')
        pushLog({ level: 'error', source: 'like', text: `✗ ${res?.error ?? 'unknown error'}`, ts: Date.now() })
        return
      }
      const items = res.items as LikeableItem[]
      setLikeStatus('idle')
      pushLog({ level: 'info', source: 'like', text: `Tìm thấy ${items.length} bài viết có thể like`, ts: Date.now() })
      setLikeItems(items)

      // Initialize selection state by user key
      const grouped = items.reduce((acc, item) => {
        const key = item.entityUrn || item.name || 'Unknown'
        if (!acc[key]) acc[key] = []
        acc[key].push(item)
        return acc
      }, {} as Record<string, LikeableItem[]>)
      setLikeSelected(Object.fromEntries(Object.keys(grouped).map(k => [k, true])))

      setLikeModalOpen(true)
    })
  }, [sheetId, sheetGid, pushLog])

  const handleSubmitAutoLike = useCallback(() => {
    // [NEW] Group items
    const grouped = likeItems.reduce((acc, item) => {
      const key = item.entityUrn || item.name || 'Unknown'
      if (!acc[key]) acc[key] = []
      acc[key].push(item)
      return acc
    }, {} as Record<string, LikeableItem[]>)

    // [NEW] Flatten selected users → posts
    const selectedPosts = Object.entries(grouped)
      .filter(([key, _]) => likeSelected[key])
      .flatMap(([_, posts]) => posts)

    if (!selectedPosts.length) return

    setLikeModalOpen(false)
    setLikeStatus('fetching')

    // [NEW] Log with user count
    const selectedUserCount = Object.keys(grouped).filter(k => likeSelected[k]).length
    pushLog({
      level: 'info',
      source: 'like',
      text: `▶ Auto Like — ${selectedPosts.length} bài đã chọn (${selectedUserCount} users)`,
      ts: Date.now()
    })

    const delayBaseMs = Math.max(0, Number(likeDelayBase) || 0) * 1000
    const delayJitterMs = Math.max(0, Number(likeDelayJitter) || 0) * 1000
    chrome.runtime.sendMessage({
      type: 'START_AUTO_LIKE_BE',
      items: selectedPosts,
      delayBaseMs,
      delayJitterMs,
    }, (res) => {
      if (!res?.ok) {
        setLikeStatus('error')
        pushLog({ level: 'error', source: 'like', text: res?.error ?? 'Không gửi được job', ts: Date.now() })
      }
    })
  }, [likeItems, likeSelected, likeDelayBase, likeDelayJitter, sendToTab, pushLog])

  const handleCancelLike = useCallback(() => {
    pushLog({ level: 'info', source: 'like', text: '⏹ Đang hủy…', ts: Date.now() })
    sendToTab({ type: 'CANCEL_JOB', job: 'like' }).catch(() => {})
  }, [sendToTab, pushLog])

  // ── Computed ──────────────────────────────────────────────────────────────
  const leadBusy    = leadStatus === 'fetching' || leadStatus === 'enriching'
  const companyBusy = companyStatus === 'fetching' || companyStatus === 'enriching'
  const websiteBusy = websiteStatus === 'fetching'
  const sheetBusy   = sheetStatus === 'fetching'
  const autoBusy    = autoStatus === 'fetching'
  const likeCommentBusy = likeStatus === 'fetching' || commentStatus === 'fetching'
  const anyActive   = leadBusy || companyBusy || websiteBusy || sheetBusy || autoBusy || likeCommentBusy
  const hostname = (() => { try { return new URL(tabUrl).hostname } catch { return tabUrl } })()
  const isLinkedInPage = tabUrl.includes('linkedin.com/sales')

  // Filter logs theo tab đang xem
  const tabSources: Record<AppTab, string[]> = {
    linkedin: ['lead', 'company'],
    website:  ['website'],
    sheet:    ['sheet', 'like', 'comment'],
  }
  const visibleLogs = logs.filter(e => tabSources[activeTab].includes(e.source ?? ''))

  return (
    <div style={s.shell}>
      {/* Header */}
      <header style={s.header}>
        <div style={s.headerLeft}>
          <span style={s.logo}>SN</span>
          <div style={s.title}>{manifest.name.toUpperCase()}</div>
        </div>
        <StatusDot active={anyActive} error={leadStatus === 'error' || companyStatus === 'error' || sheetStatus === 'error'} done={!anyActive && (leadStatus === 'done' || companyStatus === 'done' || sheetStatus === 'done')} />
      </header>

      {/* Tab bar */}
      <div style={s.tabBar}>
        {(['linkedin', 'website', 'sheet'] as AppTab[]).map(t => (
          <button key={t} style={{ ...s.tabBtn, ...(activeTab === t ? s.tabBtnActive : {}) }} onClick={() => setActiveTab(t)}>
            {t === 'linkedin' ? 'LINKEDIN' : t === 'website' ? 'WEBSITE' : 'SHEET'}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div style={s.tabContent}>

        {/* ── LINKEDIN tab ── */}
        {activeTab === 'linkedin' && (
          <div style={s.tabPane} className="tab-pane-anim">
            <div style={s.targetRow}>
              <span style={s.label}>TARGET</span>
              <span style={s.urlText} title={tabUrl}>{hostname}</span>
            </div>
            {!isLinkedInPage && (
              <div style={{ fontSize: '9px', color: 'var(--warn)', letterSpacing: '1px', textAlign: 'center' as const, padding: '4px 0' }}>
                ⚠ Navigate to LinkedIn Sales Navigator (linkedin.com/sales) to enable crawl
              </div>
            )}

            {/* Sheet destination (optional — reuse sheet tab state) */}
            <div style={s.fieldGroup}>
              <span style={s.label}>→ SHEET URL (tuỳ chọn)</span>
              <input
                style={{ ...s.input, borderColor: sheetId ? 'var(--accent3)' : undefined }}
                placeholder="Paste Google Sheet URL để tự ghi kết quả…"
                value={sheetPasteUrl}
                onChange={e => handleSheetUrlPaste(e.target.value)}
              />
              {sheetId && (
                <div style={s.parsedInfo}>
                  <span style={{ color: 'var(--accent3)' }}>ID </span>{sheetId.slice(0, 20)}…
                  {sheetGid && <><span style={{ color: 'var(--accent3)', marginLeft: 8 }}>GID </span>{sheetGid}</>}
                </div>
              )}
            </div>

            {/* Run mode toggle */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <span style={s.label}>MODE</span>
              <SegmentedControl
                options={[
                  { value: 'live'     as CrawlRunMode, label: '▶ Live'     },
                  { value: 'queue'    as CrawlRunMode, label: '⏩ Queue'   },
                  { value: 'schedule' as CrawlRunMode, label: '🕐 Schedule' },
                ]}
                value={crawlRunMode}
                onChange={setCrawlRunMode}
              />
              <RunModeDesc mode={crawlRunMode} />
            </div>

            {/* Schedule picker – slide in/out */}
            <div style={{
              overflow: 'hidden',
              maxHeight: crawlRunMode === 'schedule' ? 280 : 0,
              opacity:   crawlRunMode === 'schedule' ? 1 : 0,
              transition: 'max-height .32s cubic-bezier(.4,0,.2,1), opacity .25s ease',
            }}>
              <LinkedInSchedulePicker value={scheduledAt} onChange={setScheduledAt} />
            </div>

            <div style={s.btnGrid}>
              <CrawlButton label={crawlRunMode === 'schedule' && scheduledAt ? '🕐 CRAWL LEAD' : 'CRAWL LEAD'} color="var(--accent)" status={leadStatus} busy={leadBusy} disabled={!isLinkedInPage || companyBusy || (crawlRunMode === 'schedule' && !scheduledAt)} tick={tick} onClick={handleCrawlLead} onCancel={handleCancelLead} />
              <CrawlButton label={crawlRunMode === 'schedule' && scheduledAt ? '🕐 CRAWL CO' : 'CRAWL COMPANY'} color="var(--accent2)" status={companyStatus} busy={companyBusy} disabled={!isLinkedInPage || leadBusy || (crawlRunMode === 'schedule' && !scheduledAt)} tick={tick} onClick={handleCrawlCompany} onCancel={handleCancelCompany} />
            </div>
            {(leadBusy || leadStatus === 'done' || leadStatus === 'error') && (
              <ProgressPanel status={leadStatus} progress={leadProgress} label="LEAD" color="var(--accent)"
                onDownload={leadCsv ? () => downloadCsv(leadCsv.csv, leadCsv.filename) : undefined} />
            )}
            {(companyBusy || companyStatus === 'done' || companyStatus === 'error') && (
              <ProgressPanel status={companyStatus} progress={companyProgress} label="COMPANY" color="var(--accent2)"
                onDownload={companyCsv ? () => downloadCsv(companyCsv.csv, companyCsv.filename) : undefined} />
            )}
          </div>
        )}

        {/* ── WEBSITE tab ── */}
        {activeTab === 'website' && (
          <div style={s.tabPane} className="tab-pane-anim">
            <div style={s.fieldGroup}>
              <span style={s.label}>WEBSITE URL</span>
              <input style={s.input} placeholder="https://example.com" value={websiteUrl}
                onChange={e => setWebsiteUrl(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && !websiteBusy && handleCrawlWebsite()} />
            </div>
            <CrawlButton label="CRAWL WEBSITE" color="var(--accent3)" status={websiteStatus} busy={websiteBusy} disabled={!websiteUrl.trim()} tick={tick} onClick={handleCrawlWebsite} onCancel={handleCancelWebsite} fullWidth />
            {websiteStatus !== 'idle' && (
              <WebsiteProgressPanel status={websiteStatus} result={websiteResult} />
            )}
          </div>
        )}

        {/* ── SHEET tab ── */}
        {activeTab === 'sheet' && (
          <div style={{ ...s.tabPane, gap: 8 }} className="tab-pane-anim">

            {/* ── Sheet URL (shared) ── */}
            <div style={s.fieldGroup}>
              <input
                style={{ ...s.input, borderColor: sheetId ? 'var(--accent3)' : undefined }}
                placeholder="Paste Google Sheet URL…"
                value={sheetPasteUrl}
                onChange={e => handleSheetUrlPaste(e.target.value)}
              />
              {sheetId && (
                <div style={s.parsedInfo}>
                  <span style={{ color: 'var(--accent3)' }}>ID </span>{sheetId.slice(0, 22)}…
                  {sheetGid && <><span style={{ color: 'var(--accent3)', marginLeft: 8 }}>GID </span>{sheetGid}</>}
                </div>
              )}
            </div>

            {/* ── Mode cards 2×2 ── */}
            <SheetModeCards value={sheetMode} onChange={setSheetMode} />

            {/* ── Per-mode content (slide) ── */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} className="tab-pane-anim" key={sheetMode}>

              {/* shared LIMIT row */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <span style={{ ...s.label, flexShrink: 0 }}>LIMIT</span>
                <input style={{ ...s.input, width: 80, flexShrink: 0 }} placeholder="15"
                  value={rowLimit} onChange={e => setRowLimit(e.target.value)} />
                {sheetMode === 'linkedin' && (
                  <>
                    <span style={{ ...s.label, flexShrink: 0, marginLeft: 4 }}>COL</span>
                    <input style={s.input} placeholder="linkedUrl"
                      value={colLinkedin} onChange={e => setColLinkedin(e.target.value)} />
                  </>
                )}
              </div>

              {/* Company */}
              {sheetMode === 'enrich' && (
                <CrawlButton label="START COMPANY ENRICH" color="var(--accent3)"
                  status={sheetStatus} busy={sheetBusy} disabled={!sheetId.trim()}
                  tick={tick} onClick={handleStartSheet} onCancel={handleCancelSheet} fullWidth />
              )}

              {/* LI Posts */}
              {sheetMode === 'linkedin' && (
                <CrawlButton label="CRAWL LI POSTS" color="var(--accent2)"
                  status={sheetStatus} busy={sheetBusy} disabled={!sheetId.trim()}
                  tick={tick} onClick={handleStartSheet} onCancel={handleCancelSheet} fullWidth />
              )}

              {/* Gen Msg */}
              {sheetMode === 'genmsg' && (
                <>
                  <label style={{ ...s.label, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
                    <input type="checkbox" checked={genMsgRegen} onChange={e => setGenMsgRegen(e.target.checked)} />
                    Re-generate existing
                  </label>
                  <CrawlButton label="GEN CONNECT MESSAGES" color="var(--accent3)"
                    status={sheetStatus} busy={sheetBusy} disabled={!sheetId.trim()}
                    tick={tick} onClick={handleStartSheet} onCancel={handleCancelSheet} fullWidth />
                </>
              )}

              {/* Auto */}
              {sheetMode === 'auto' && (
                <>
                  <SegmentedControl
                    options={[
                      { value: 'connect' as AutoAction, label: 'Connect+Msg' },
                      { value: 'message' as AutoAction, label: 'Message' },
                    ]}
                    value={autoAction}
                    onChange={setAutoAction}
                  />

                  {autoAction === 'connect' && (
                    <>
                      <div style={s.fieldGroup}>
                        <span style={s.label}>MESSAGE COLUMN</span>
                        <input style={s.input} placeholder="connectMsg"
                          value={colMessage} onChange={e => setColMessage(e.target.value)} />
                      </div>
                      <div style={{ display: 'flex', gap: 6 }}>
                        <div style={{ ...s.fieldGroup, flex: 1 }}>
                          <span style={s.label}>DELAY BASE (s)</span>
                          <input style={s.input} type="number" min="0" placeholder="10"
                            value={connectDelayBase} onChange={e => setConnectDelayBase(e.target.value)} />
                        </div>
                        <div style={{ ...s.fieldGroup, flex: 1 }}>
                          <span style={s.label}>JITTER (s)</span>
                          <input style={s.input} type="number" min="0" placeholder="10"
                            value={connectDelayJitter} onChange={e => setConnectDelayJitter(e.target.value)} />
                        </div>
                      </div>
                    </>
                  )}

                  {autoAction === 'message' && (
                    <div style={s.fieldGroup}>
                      <span style={s.label}>MESSAGE TEMPLATE</span>
                      <textarea style={{ ...s.input, height: 60, resize: 'vertical' as const, fontFamily: 'inherit' }}
                        placeholder={'Hi {{firstName}}, ...'}
                        value={messageTemplate} onChange={e => setMessageTemplate(e.target.value)} />
                    </div>
                  )}

                  <CrawlButton
                    label={autoAction === 'connect' ? 'AUTO CONNECT' : 'AUTO MESSAGE'}
                    color="var(--accent)" status={autoStatus} busy={autoBusy}
                    disabled={!sheetId.trim()} tick={tick} onClick={handleAutoAction} onCancel={handleCancelAuto} fullWidth
                  />

                  <div style={{ display: 'flex', gap: 6 }}>
                    <CrawlButton label="AUTO LIKE" color="var(--accent2)" status={likeStatus} busy={likeStatus === 'fetching'}
                      disabled={!sheetId.trim()} tick={tick} onClick={handleOpenAutoLike} onCancel={handleCancelLike} />
                    <CrawlButton label="AUTO COMMENT" color="var(--accent2)" status={commentStatus} busy={commentStatus === 'fetching'}
                      disabled={!sheetId.trim()} tick={tick} onClick={handleOpenAutoComment} onCancel={handleCancelComment} />
                  </div>

                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 2 }}>
                    <label style={{ ...s.label, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <input type="checkbox" checked={genCommentRegen} onChange={e => setGenCommentRegen(e.target.checked)} />
                      Re-generate existing
                    </label>
                  </div>
                  <CrawlButton label="GEN COMMENT (AI)" color="var(--accent3)"
                    status={sheetStatus} busy={sheetBusy} disabled={!sheetId.trim()}
                    tick={tick} onClick={handleStartGenComment} onCancel={handleCancelSheet} fullWidth />

                  {/* ── Deep Multi-Platform Enrich ── */}
                  <div style={{ height: 1, background: 'var(--border)', margin: '4px 0' }} />
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <label style={{ ...s.label, cursor: 'pointer', display: 'flex', alignItems: 'center', gap: 6 }}>
                      <input type="checkbox" checked={deepEnrichRegen} onChange={e => setDeepEnrichRegen(e.target.checked)} />
                      Re-enrich existing
                    </label>
                  </div>
                  <CrawlButton label="🌐 DEEP ENRICH (X·FB·IG)" color="#a78bfa"
                    status={deepEnrichStatus} busy={deepEnrichStatus === 'fetching'} disabled={!sheetId.trim()}
                    tick={tick} onClick={handleStartDeepEnrich} fullWidth />
                </>
              )}
            </div>
          </div>
        )}
      </div>

      {/* Terminal */}
      {visibleLogs.length > 0 && (
        <div style={s.terminal}>
          <div style={s.termHead}>
            <div style={s.termDots}>
              <span style={{ ...s.dot, background: '#ff5f57' }} />
              <span style={{ ...s.dot, background: '#febc2e' }} />
              <span style={{ ...s.dot, background: '#28c840' }} />
            </div>
            <span style={s.termTitle}>terminal · {activeTab}</span>
            <button style={s.chevronBtn} onClick={() => setTermOpen(o => !o)}>
              <span className={termOpen ? 'chevron chevron-up' : 'chevron chevron-down'} />
            </button>
          </div>
          {termOpen && (
            <div ref={termBodyRef} className="term-body" style={s.termBody}>
              {visibleLogs.map((e, i) => <TermLine key={i} entry={e} />)}
              {anyActive && <div style={{ padding: '1px 10px' }}><span className="term-cursor" /></div>}
              <div ref={logEndRef} />
            </div>
          )}
        </div>
      )}

      {/* Footer */}
      <footer style={s.footer}>
        <span>v{manifest.version}</span>
        <span style={{ color: anyActive ? 'var(--warn)' : 'var(--dim)' }}>{anyActive ? '● running' : 'MV3 · TS · React'}</span>
      </footer>

      {likeModalOpen && (
        <AutoLikeModal
          items={likeItems}
          selected={likeSelected}
          onToggle={i => setLikeSelected(prev => ({ ...prev, [i]: !prev[i] }))}
          delayBase={likeDelayBase} onDelayBaseChange={setLikeDelayBase}
          delayJitter={likeDelayJitter} onDelayJitterChange={setLikeDelayJitter}
          onCancel={() => setLikeModalOpen(false)}
          onSubmit={handleSubmitAutoLike}
        />
      )}

      {commentModalOpen && (
        <AutoCommentModal
          items={commentItems}
          selected={commentSelected}
          onToggle={key => setCommentSelected(prev => ({ ...prev, [key]: !prev[key] }))}
          delayBase={commentDelayBase} onDelayBaseChange={setCommentDelayBase}
          delayJitter={commentDelayJitter} onDelayJitterChange={setCommentDelayJitter}
          onCancel={() => setCommentModalOpen(false)}
          onSubmit={handleSubmitAutoComment}
        />
      )}
    </div>
  )
}

// ── SheetModeCards ────────────────────────────────────────────────────────────
const SHEET_MODES: { value: SheetMode; icon: string; label: string; desc: string; color: string }[] = [
  { value: 'enrich',  icon: '🏢', label: 'Company',  desc: 'Enrich company data',  color: 'var(--accent)'  },
  { value: 'linkedin',icon: '📋', label: 'LI Posts',  desc: 'Crawl LinkedIn posts', color: 'var(--accent2)' },
  { value: 'genmsg',  icon: '✉️', label: 'Gen Msg',   desc: 'AI connect messages',  color: 'var(--accent3)' },
  { value: 'auto',    icon: '⚡', label: 'Auto',      desc: 'Connect / Like / Cmt', color: 'var(--warn)'    },
]

function SheetModeCards({ value, onChange }: { value: SheetMode; onChange: (v: SheetMode) => void }) {
  return (
    <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
      {SHEET_MODES.map(m => {
        const active = value === m.value
        return (
          <button
            key={m.value}
            onClick={() => onChange(m.value)}
            style={{
              display: 'flex', alignItems: 'center', gap: 10,
              padding: '9px 11px',
              background: active ? `${m.color}14` : 'var(--bg2)',
              border: `1.5px solid ${active ? m.color + '70' : 'var(--border)'}`,
              borderRadius: 10,
              cursor: 'pointer',
              textAlign: 'left' as const,
              transition: 'all .2s cubic-bezier(.4,0,.2,1)',
              boxShadow: active ? `0 0 14px ${m.color}18` : 'none',
              outline: 'none',
            }}
            onMouseEnter={e => {
              if (!active) {
                e.currentTarget.style.borderColor = m.color + '40'
                e.currentTarget.style.background = m.color + '08'
              }
            }}
            onMouseLeave={e => {
              if (!active) {
                e.currentTarget.style.borderColor = 'var(--border)'
                e.currentTarget.style.background = 'var(--bg2)'
              }
            }}
          >
            <span style={{ fontSize: 18, lineHeight: 1, flexShrink: 0 }}>{m.icon}</span>
            <div>
              <div style={{
                fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: 10,
                color: active ? m.color : 'var(--text)',
                letterSpacing: '0.5px',
                transition: 'color .2s',
              }}>{m.label}</div>
              <div style={{
                fontFamily: 'var(--font-mono)', fontSize: 8,
                color: active ? m.color + 'bb' : 'var(--dim)',
                letterSpacing: '0.3px', marginTop: 2,
                transition: 'color .2s',
              }}>{m.desc}</div>
            </div>
          </button>
        )
      })}
    </div>
  )
}

// ── RunModeDesc ───────────────────────────────────────────────────────────────
function RunModeDesc({ mode }: { mode: CrawlRunMode }) {
  const info: Record<CrawlRunMode, { color: string; badge: string; text: string }> = {
    live:     { color: 'var(--accent)',  badge: 'LIVE',  text: 'Stream SSE ngay, đợi kết quả realtime' },
    queue:    { color: 'var(--accent2)', badge: 'ASYNC', text: 'Enqueue job, worker chạy ngầm trên BE'  },
    schedule: { color: 'var(--accent3)', badge: 'CRON',  text: 'Đặt ngày/giờ, job tự chạy đúng lịch'  },
  }
  const { color, badge, text } = info[mode]
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, minHeight: 18 }}>
      <span style={{
        fontFamily: 'var(--font-mono)', fontSize: '8px', letterSpacing: '1px', fontWeight: 700,
        padding: '2px 6px', borderRadius: '4px',
        color, background: color + '18', border: `1px solid ${color}40`,
        transition: 'all .25s ease',
      }}>{badge}</span>
      <span style={{ fontSize: '9px', color: 'var(--dim)', transition: 'color .25s' }}>{text}</span>
    </div>
  )
}

// ── LinkedInSchedulePicker ────────────────────────────────────────────────────
function LinkedInSchedulePicker({ value, onChange }: { value: string; onChange: (v: string) => void }) {
  const now = new Date()
  const pad = (n: number) => String(n).padStart(2, '0')
  const minDate = `${now.getFullYear()}-${pad(now.getMonth()+1)}-${pad(now.getDate())}`
  const dateVal = value.slice(0, 10)
  const timeVal = value.slice(11, 16)

  const setPreset = (addH: number, fixedH?: number, addD = 0) => {
    const d = new Date()
    if (addD) d.setDate(d.getDate() + addD)
    if (fixedH !== undefined) d.setHours(fixedH, 0, 0, 0)
    else d.setHours(d.getHours() + addH, d.getMinutes(), 0, 0)
    const iso = `${d.getFullYear()}-${pad(d.getMonth()+1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`
    onChange(iso)
  }

  const inputSt: React.CSSProperties = {
    ...s.input, colorScheme: 'dark' as const,
    borderColor: 'var(--border)', transition: 'border-color .2s, box-shadow .2s',
  }

  const presets = [
    { label: '+1h',           fn: () => setPreset(1) },
    { label: '+3h',           fn: () => setPreset(3) },
    { label: 'Tối nay 20:00', fn: () => setPreset(0, 20) },
    { label: 'Sáng mai 8:00', fn: () => setPreset(0, 8, 1) },
  ]

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', gap: 8,
      padding: '10px 12px',
      background: 'var(--bg2)', border: '1px solid #2d1f5e',
      borderRadius: 10, boxShadow: '0 0 24px #a78bfa0e',
    }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={{
          display: 'inline-block', width: 6, height: 6, borderRadius: '50%',
          background: 'var(--accent3)', boxShadow: '0 0 8px #a78bfa80',
          flexShrink: 0,
        }} />
        <span style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', color: 'var(--accent3)', letterSpacing: '1.5px', fontWeight: 700 }}>
          SCHEDULED RUN
        </span>
      </div>

      <div style={{ display: 'flex', gap: 8 }}>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={s.label}>DATE</span>
          <input type="date" style={inputSt} min={minDate} value={dateVal}
            onChange={e => onChange(e.target.value + 'T' + (timeVal || '09:00'))} />
        </div>
        <div style={{ flex: 1, display: 'flex', flexDirection: 'column', gap: 4 }}>
          <span style={s.label}>TIME</span>
          <input type="time" style={inputSt} value={timeVal}
            onChange={e => onChange((dateVal || minDate) + 'T' + e.target.value)} />
        </div>
      </div>

      {value && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 6,
          padding: '5px 8px',
          background: '#a78bfa0d', border: '1px solid #a78bfa25',
          borderRadius: 6,
        }}>
          <span style={{ fontSize: 11 }}>📅</span>
          <span style={{ fontFamily: 'var(--font-mono)', fontSize: '9px', color: 'var(--accent3)' }}>
            {(() => { try { return new Date(value).toLocaleString('vi-VN', { weekday: 'short', day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' }) } catch { return value } })()}
          </span>
        </div>
      )}

      <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' as const }}>
        {presets.map(p => (
          <button key={p.label} onClick={p.fn} style={{
            padding: '3px 8px', background: 'transparent',
            border: '1px solid var(--border2)', borderRadius: 5,
            color: 'var(--dim)', fontFamily: 'var(--font-mono)', fontSize: '8px',
            cursor: 'pointer', letterSpacing: '.5px', transition: 'all .15s ease',
          }}
          onMouseEnter={e => { e.currentTarget.style.borderColor='#a78bfa50'; e.currentTarget.style.color='var(--accent3)'; e.currentTarget.style.background='#a78bfa0a' }}
          onMouseLeave={e => { e.currentTarget.style.borderColor='var(--border2)'; e.currentTarget.style.color='var(--dim)'; e.currentTarget.style.background='transparent' }}
          >{p.label}</button>
        ))}
      </div>
    </div>
  )
}

// ── SegmentedControl ──────────────────────────────────────────────────────────
function SegmentedControl<T extends string>({
  options, value, onChange, className,
}: { options: { value: T; label: string }[]; value: T; onChange: (v: T) => void; className?: string }) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const btnsRef = useRef<(HTMLButtonElement | null)[]>([])
  const [sliderStyle, setSliderStyle] = useState<React.CSSProperties>({ left: 3, width: 0 })

  const updateSlider = useCallback(() => {
    const idx = options.findIndex(o => o.value === value)
    if (idx < 0 || !btnsRef.current[idx] || !wrapRef.current) return
    const btn = btnsRef.current[idx]!
    const wrap = wrapRef.current
    const bRect = btn.getBoundingClientRect()
    const wRect = wrap.getBoundingClientRect()
    setSliderStyle({ left: bRect.left - wRect.left, width: bRect.width })
  }, [value, options])

  useEffect(() => {
    updateSlider()
  }, [updateSlider])

  return (
    <div ref={wrapRef} className={`seg-wrap${className ? ' ' + className : ''}`}>
      <div className="seg-slider" style={sliderStyle} />
      {options.map((opt, i) => (
        <button
          key={opt.value}
          ref={el => { btnsRef.current[i] = el }}
          className={`seg-btn${value === opt.value ? ' seg-btn--active' : ''}`}
          onClick={() => onChange(opt.value)}
        >
          {opt.label}
        </button>
      ))}
    </div>
  )
}

// ── Sub-components ────────────────────────────────────────────────────────────

function DownloadIcon({ color }: { color: string }) {
  return (
    <svg width="13" height="13" viewBox="0 0 13 13" fill="none">
      <path d="M6.5 1.5v6M4 5.5l2.5 2.5L9 5.5" stroke={color} strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"/>
      <path d="M2 10h9" stroke={color} strokeWidth="1.5" strokeLinecap="round"/>
    </svg>
  )
}

function TermLine({ entry }: { entry: LogEntry }) {
  const time = new Date(entry.ts).toTimeString().slice(3, 8)
  const levelColor = entry.level === 'error' ? 'var(--danger)' : entry.level === 'warn' ? 'var(--warn)' : 'var(--text)'
  const src =
    entry.source === 'lead'    ? { text: 'LD', color: 'var(--accent)' } :
    entry.source === 'company' ? { text: 'CO', color: 'var(--accent2)' } :
    entry.source === 'website' ? { text: 'WB', color: 'var(--accent3)' } :
    entry.source === 'sheet'   ? { text: 'SH', color: 'var(--accent3)' } :
    entry.source === 'like'    ? { text: 'LK', color: 'var(--accent2)' } :
    entry.source === 'comment' ? { text: 'CM', color: 'var(--accent2)' } :
                                 { text: '--', color: 'var(--dim)' }
  const pfxColor = entry.level === 'error' ? 'var(--danger)' : entry.level === 'warn' ? 'var(--warn)' : 'var(--dim)'
  return (
    <div style={s.termLine}>
      <span style={{ color: 'var(--dim)', flexShrink: 0, userSelect: 'none' as const }}>{'>'}</span>
      <span style={{ color: pfxColor, flexShrink: 0 }}>{time}</span>
      <span style={{ color: src.color, flexShrink: 0, fontWeight: 700 }}>{src.text}</span>
      <span style={{ color: levelColor, overflow: 'hidden', wordBreak: 'break-all' as const, whiteSpace: 'pre-wrap' as const }}>{entry.text}</span>
    </div>
  )
}

function AutoLikeModal({ items, selected, onToggle, delayBase, onDelayBaseChange, delayJitter, onDelayJitterChange, onCancel, onSubmit }: {
  items: LikeableItem[]
  selected: Record<string, boolean>
  onToggle: (key: string) => void
  delayBase: string
  onDelayBaseChange: (v: string) => void
  delayJitter: string
  onDelayJitterChange: (v: string) => void
  onCancel: () => void
  onSubmit: () => void
}) {
  // Group items by user
  const grouped = items.reduce((acc, item) => {
    const key = item.entityUrn || item.name || 'Unknown'
    if (!acc[key]) acc[key] = []
    acc[key].push(item)
    return acc
  }, {} as Record<string, LikeableItem[]>)

  // Count selected users
  const selectedCount = Object.keys(grouped).filter(key => selected[key]).length

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 100, display: 'flex', flexDirection: 'column' }}>
      <div style={{ background: 'var(--bg)', margin: 10, borderRadius: 8, border: '1px solid var(--border)', flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--border)', fontWeight: 700, fontSize: 12 }}>
          Chọn user để LIKE ({selectedCount}/{Object.keys(grouped).length})
        </div>
        <div style={{ flex: 1, overflowY: 'auto' as const, padding: '6px 12px' }}>
          {Object.keys(grouped).length === 0 && (
            <div style={{ color: 'var(--dim)', fontSize: 12, padding: '10px 0' }}>Không tìm thấy bài viết nào có thể like.</div>
          )}
          {Object.entries(grouped).map(([key, posts]) => {
            const displayName = posts[0].name || posts[0].entityUrn.slice(0, 30) || 'Unknown User'
            return (
              <label key={key} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
                <input type="checkbox" checked={!!selected[key]} onChange={() => onToggle(key)} style={{ marginTop: 0, flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ color: 'var(--text)', fontSize: 12, fontWeight: 600, marginBottom: 2 }}>{displayName}</div>
                  <div style={{ color: 'var(--dim)', fontSize: 10 }}>{posts.length} bài viết</div>
                </div>
              </label>
            )
          })}
        </div>
        <div style={{ padding: 10, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ flex: 1 }}>
              <span style={{ fontSize: 10, color: 'var(--dim)' }}>DELAY CƠ BẢN (GIÂY)</span>
              <input value={delayBase} onChange={e => onDelayBaseChange(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' as const }} />
            </div>
            <div style={{ flex: 1 }}>
              <span style={{ fontSize: 10, color: 'var(--dim)' }}>RANDOM THÊM TỐI ĐA (GIÂY)</span>
              <input value={delayJitter} onChange={e => onDelayJitterChange(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' as const }} />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={onCancel} style={{ flex: 1 }}>HỦY</button>
            <button onClick={onSubmit} disabled={selectedCount === 0} style={{ flex: 2, fontWeight: 700 }}>
              SUBMIT — LIKE {selectedCount} BÀI
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function AutoCommentModal({ items, selected, onToggle, delayBase, onDelayBaseChange, delayJitter, onDelayJitterChange, onCancel, onSubmit }: {
  items: LikeableItem[]
  selected: Record<string, boolean>
  onToggle: (key: string) => void
  delayBase: string
  onDelayBaseChange: (v: string) => void
  delayJitter: string
  onDelayJitterChange: (v: string) => void
  onCancel: () => void
  onSubmit: () => void
}) {
  const grouped = items.reduce((acc, item) => {
    const key = item.entityUrn || item.name || 'Unknown'
    if (!acc[key]) acc[key] = []
    acc[key].push(item)
    return acc
  }, {} as Record<string, LikeableItem[]>)

  const selectedCount = Object.keys(grouped).filter(key => selected[key]).length

  return (
    <div style={{ position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.6)', zIndex: 100, display: 'flex', flexDirection: 'column' }}>
      <div style={{ background: 'var(--bg)', margin: 10, borderRadius: 8, border: '1px solid var(--border)', flex: 1, display: 'flex', flexDirection: 'column', overflow: 'hidden' }}>
        <div style={{ padding: '10px 12px', borderBottom: '1px solid var(--border)', fontWeight: 700, fontSize: 12 }}>
          Chọn user để COMMENT ({selectedCount}/{Object.keys(grouped).length})
        </div>
        <div style={{ flex: 1, overflowY: 'auto' as const, padding: '6px 12px' }}>
          {Object.keys(grouped).length === 0 && (
            <div style={{ color: 'var(--dim)', fontSize: 12, padding: '10px 0' }}>Không tìm thấy bài viết nào có thể comment.</div>
          )}
          {Object.entries(grouped).map(([key, posts]) => {
            const displayName = posts[0].name || posts[0].entityUrn.slice(0, 30) || 'Unknown User'
            return (
              <label key={key} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
                <input type="checkbox" checked={!!selected[key]} onChange={() => onToggle(key)} style={{ marginTop: 0, flexShrink: 0 }} />
                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ color: 'var(--text)', fontSize: 12, fontWeight: 600, marginBottom: 2 }}>{displayName}</div>
                  <div style={{ color: 'var(--dim)', fontSize: 10 }}>{posts.length} bài viết</div>
                </div>
              </label>
            )
          })}
        </div>
        <div style={{ padding: 10, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ flex: 1 }}>
              <span style={{ fontSize: 10, color: 'var(--dim)' }}>DELAY CƠ BẢN (GIÂY)</span>
              <input value={delayBase} onChange={e => onDelayBaseChange(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' as const }} />
            </div>
            <div style={{ flex: 1 }}>
              <span style={{ fontSize: 10, color: 'var(--dim)' }}>RANDOM THÊM TỐI ĐA (GIÂY)</span>
              <input value={delayJitter} onChange={e => onDelayJitterChange(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' as const }} />
            </div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={onCancel} style={{ flex: 1 }}>HỦY</button>
            <button onClick={onSubmit} disabled={selectedCount === 0} style={{ flex: 2, fontWeight: 700 }}>
              SUBMIT — COMMENT {selectedCount} USERS
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

function CrawlButton({ label, color, status, busy, disabled, tick, onClick, onCancel, fullWidth }: {
  label: string; color: string; status: BtnStatus
  busy: boolean; disabled: boolean; tick: boolean; onClick: () => void; onCancel?: () => void; fullWidth?: boolean
}) {
  const cancelable = busy && !!onCancel
  const dangerColor = 'var(--danger)'
  return (
    <button style={{
      ...s.btn,
      borderColor: status === 'error' ? dangerColor : cancelable ? dangerColor : color,
      color: status === 'error' ? dangerColor : cancelable ? dangerColor : color,
      cursor: cancelable ? 'pointer' : disabled ? 'not-allowed' : 'pointer',
      opacity: disabled && !busy ? 0.45 : 1,
      background: busy ? 'transparent' : `linear-gradient(135deg, ${color}18, ${color}08)`,
      boxShadow: status === 'done' ? `0 0 18px ${color}28, inset 0 0 18px ${color}08` : busy ? `0 0 16px var(--warn)28` : 'none',
      ...(fullWidth ? { width: '100%' } : {}),
    }} onClick={cancelable ? onCancel : onClick} disabled={!cancelable && (busy || disabled)}>
      <span style={s.btnPfx}>{tick && busy ? '>' : ' '}</span>
      {cancelable ? 'HỦY' : status === 'done' ? label + ' ✓' : status === 'cancelled' ? label + ' ⏹' : label}
    </button>
  )
}

function ProgressPanel({ status, progress, label, color, onDownload }: {
  status: BtnStatus; progress: ProgressState; label: string; color: string; onDownload?: () => void
}) {
  const { phase, fetched, total, current, error } = progress
  const pct = status === 'done' ? 100 : status === 'error' ? 0 :
    phase === 'fetch'  && total > 0 ? Math.round((fetched  / total) * 50) :
    phase === 'enrich' && total > 0 ? Math.round(50 + (current / total) * 50) : 0
  const phaseText = phase === 'fetch' ? `fetching ${fetched}/${total}` : phase === 'enrich' ? `enriching ${current}/${total}` : ''
  return (
    <div style={s.progressPanel}>
      <div style={s.progressHead}>
        <span style={{ color: status === 'error' ? 'var(--danger)' : color, fontWeight: 700 }}>{label}</span>
        {status === 'error' && <span style={{ color: 'var(--danger)', fontSize: '9px' }}>✗ {error}</span>}
        {(status === 'fetching' || status === 'enriching') && <span style={{ color: 'var(--text-soft)', fontSize: '9px' }}>{phaseText}</span>}
        {status === 'done' && (
          <span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ color, fontSize: '12px', fontWeight: 700 }}>{total}</span>
            <span style={{ color: 'var(--text)', fontSize: '10px' }}>exported</span>
            {onDownload && <button onClick={onDownload} style={s.dlBtn}><DownloadIcon color={color} /></button>}
          </span>
        )}
      </div>
      <div style={s.barTrack}>
        <div
          className={(status === 'fetching' || status === 'enriching') ? 'bar-fill-active' : ''}
          style={{ ...s.barFill, width: pct + '%', background: status === 'error' ? 'var(--danger)' : color }}
        />
      </div>
    </div>
  )
}

function buildWebsiteCsv(res: CrawlUrlResult): string {
  const fields = ['url', 'linh_vuc', 'tuyen_dung', 'blog', 'du_an_gan_nhat', 'doi_tac'] as const
  const header = fields.join(',')
  const row = fields.map(f => '"' + String((res as Record<string, unknown>)[f] ?? '').replace(/"/g, '""') + '"').join(',')
  return '﻿' + header + '\n' + row
}

function WebsiteProgressPanel({ status, result }: { status: BtnStatus; result: CrawlUrlResult | null }) {
  const [animPct, setAnimPct] = useState(0)

  useEffect(() => {
    if (status !== 'fetching') { if (status !== 'done') setAnimPct(0); return }
    setAnimPct(5)
    const start = Date.now()
    const id = setInterval(() => {
      const elapsed = (Date.now() - start) / 1000
      setAnimPct(Math.min(88, Math.round(5 + (elapsed / 50) * 83)))
    }, 800)
    return () => clearInterval(id)
  }, [status])

  const pct   = status === 'done' ? 100 : status === 'error' ? 0 : animPct
  const color = status === 'error' ? 'var(--danger)' : 'var(--accent3)'
  const phase = animPct < 55 ? 'crawling website…' : 'AI extracting…'

  const handleDownload = () => {
    if (!result) return
    downloadCsv(buildWebsiteCsv(result), 'website_crawl_' + Date.now() + '.csv')
  }

  return (
    <div style={s.progressPanel}>
      <div style={s.progressHead}>
        <span style={{ color, fontWeight: 700 }}>WEBSITE</span>
        {status === 'fetching' && <span style={{ color: 'var(--text-soft)', fontSize: '9px' }}>{phase}</span>}
        {status === 'error'    && <span style={{ color: 'var(--danger)',    fontSize: '9px' }}>✗ crawl failed</span>}
        {status === 'done'     && (
          <span style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
            <span style={{ color: 'var(--text-soft)', fontSize: '9px' }}>done</span>
            {result && <button onClick={handleDownload} style={s.dlBtn}><DownloadIcon color={color} /></button>}
          </span>
        )}
      </div>
      <div style={s.barTrack}>
        <div
          className={status === 'fetching' ? 'bar-fill-active' : ''}
          style={{ ...s.barFill, width: pct + '%', background: color }}
        />
      </div>
    </div>
  )
}

function StatusDot({ active, error, done }: { active: boolean; error: boolean; done: boolean }) {
  return (
    <div
      className={active ? 'status-dot-active' : ''}
      style={{
        width: '8px', height: '8px', borderRadius: '50%',
        background: error ? 'var(--danger)' : active ? 'var(--warn)' : done ? 'var(--accent)' : 'var(--dim)',
        boxShadow: active ? '0 0 8px var(--warn)' : done ? '0 0 8px var(--accent)' : 'none',
        transition: 'background .3s ease, box-shadow .3s ease',
        flexShrink: 0,
      }}
    />
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────
const s = {
  shell:        { display: 'flex', flexDirection: 'column' as const, height: '100vh', background: 'var(--bg)', overflow: 'hidden' },
  header:       { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '12px 16px 10px', borderBottom: '1px solid var(--border)', background: 'linear-gradient(180deg, #0d111880, transparent)' },
  headerLeft:   { display: 'flex', alignItems: 'center', gap: '10px' },
  logo:         { fontFamily: 'var(--font-head)', fontWeight: 800, fontSize: '20px', color: '#f5a623', letterSpacing: '-1px', lineHeight: 1, textShadow: '0 0 20px rgba(245,166,35,.6), 0 0 40px rgba(245,166,35,.2)' },
  title:        { fontFamily: 'var(--font-head)', fontWeight: 700, fontSize: '14px', color: 'var(--text)', letterSpacing: '3px' },
  subtitle:     { fontSize: '9px', color: 'var(--text-soft)', letterSpacing: '1px', marginTop: '1px' },
  tabBar:       { display: 'flex', borderBottom: '1px solid var(--border)', background: 'var(--bg2)' },
  tabBtn:       { flex: 1, padding: '9px 4px', border: 'none', borderBottom: '2px solid transparent', background: 'transparent', color: 'var(--dim)', fontFamily: 'var(--font-mono)', fontSize: '9px', letterSpacing: '1.5px', cursor: 'pointer', transition: 'color .2s ease, border-color .2s ease' },
  tabBtnActive: { color: 'var(--accent3)', borderBottomColor: 'var(--accent3)' },
  tabContent:   { flex: 1, overflowY: 'auto' as const, minHeight: 0 },
  tabPane:      { display: 'flex', flexDirection: 'column' as const, gap: '10px', padding: '14px 16px' },
  targetRow:    { display: 'flex', alignItems: 'center', gap: '8px' },
  label:        { fontSize: '9px', color: 'var(--text-soft)', letterSpacing: '1.5px', flexShrink: 0 },
  urlText:      { color: 'var(--accent2)', fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const, maxWidth: '260px' },
  btnGrid:      { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '10px' },
  btn:          { padding: '11px 8px', border: '1.5px solid', borderRadius: '8px', fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '11px', letterSpacing: '1.5px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', transition: 'all .2s cubic-bezier(.4,0,.2,1)', outline: 'none' },
  btnPfx:       { fontSize: '13px', minWidth: '10px' },
  fieldGroup:   { display: 'flex', flexDirection: 'column' as const, gap: '5px' },
  input:        { width: '100%', padding: '7px 10px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: '6px', color: 'var(--text)', fontFamily: 'var(--font-mono)', fontSize: '10px', outline: 'none', boxSizing: 'border-box' as const, transition: 'border-color .2s ease, box-shadow .2s ease' },
  parsedInfo:   { fontSize: '9px', color: 'var(--dim)', fontFamily: 'var(--font-mono)', padding: '1px 4px', lineHeight: 1.8 },
  segmented:    { display: 'flex', gap: '0', border: '1px solid var(--border)', borderRadius: '8px', overflow: 'hidden', background: 'var(--bg2)' },
  segBtn:       { flex: 1, padding: '7px', border: 'none', background: 'transparent', color: 'var(--dim)', fontFamily: 'var(--font-mono)', fontSize: '9px', letterSpacing: '1px', cursor: 'pointer', transition: 'all .2s ease' },
  segBtnActive: { background: 'var(--accent3)20', color: 'var(--accent3)', fontWeight: 700 },
  progressPanel:{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: '8px', overflow: 'hidden', transition: 'box-shadow .3s ease' },
  progressHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '7px 10px', borderBottom: '1px solid var(--border)', fontSize: '9px', letterSpacing: '1px' },
  barTrack:     { height: '3px', background: 'var(--border)' },
  barFill:      { height: '100%', transition: 'width .4s cubic-bezier(.4,0,.2,1)', position: 'relative' as const },
  dlBtn:        { background: 'none', border: 'none', padding: '2px 3px', cursor: 'pointer', display: 'flex', alignItems: 'center', borderRadius: '4px', opacity: 0.85, transition: 'opacity .15s ease' },
  terminal:     { borderTop: '1px solid var(--border)', background: '#060a0f' },
  termHead:     { display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 10px', borderBottom: '1px solid #1e2736', background: '#0d1117' },
  termDots:     { display: 'flex', gap: '5px', flexShrink: 0 },
  dot:          { width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block' },
  termTitle:    { flex: 1, fontSize: '9px', color: '#4a5568', letterSpacing: '2px', textAlign: 'center' as const },
  chevronBtn:   { background: 'none', border: 'none', color: '#4a5568', cursor: 'pointer', padding: '4px', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '4px', flexShrink: 0, lineHeight: 1, transition: 'color .2s ease' },
  termBody:     { maxHeight: '260px', overflowY: 'auto' as const, padding: '6px 0 4px' },
  termLine:     { display: 'grid', gridTemplateColumns: '10px 34px 20px 1fr', gap: '6px', padding: '1px 10px', fontSize: '10px', fontFamily: 'var(--font-mono)', lineHeight: '1.7', alignItems: 'start' },
  footer:       { padding: '7px 16px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', fontSize: '9px', color: 'var(--text-soft)', letterSpacing: '1px' },
}
