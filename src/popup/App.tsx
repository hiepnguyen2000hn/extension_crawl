// src/popup/App.tsx
import { useState, useEffect, useCallback, useRef } from 'react'
import type { CrawlProgress, CrawlResult, CompanyCrawlProgress, CompanyCrawlResult, LogEntry, CrawlCSVReady } from '../lib/types'
import { checkServer, crawlUrl, type CrawlUrlResult } from '../lib/crawlWebsite'
import type { LikeableItem } from '../lib/directSheet'

type BtnStatus = 'idle' | 'fetching' | 'enriching' | 'done' | 'error' | 'cancelled'
type AppTab = 'crawl' | 'automate' | 'generate'

interface ProgressState {
  phase: 'fetch' | 'enrich' | 'done' | 'error'
  fetched: number; total: number; current: number; error?: string
}

const DEFAULT_PROGRESS: ProgressState = { phase: 'fetch', fetched: 0, total: 0, current: 0 }
const MAX_LOGS = 200

function downloadCsv(content: string, filename: string) {
  const blob = new Blob([content], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  chrome.downloads.download({ url, filename, saveAs: false }, () => {
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
  })
}

type IncomingMsg = CrawlProgress | CrawlResult | CompanyCrawlProgress | CompanyCrawlResult | LogEntry | CrawlCSVReady

// ── Flow definitions ──────────────────────────────────────────────────────────
interface FlowDef {
  title: string; color: string; steps: string[]
  patterns?: RegExp[]; source?: string
}
const FLOWS: Record<string, FlowDef> = {
  lead:       { title: 'CRAWL LEAD',       color: 'var(--accent)',  steps: ['Fetch\nPages', 'Enrich\nLeads',     'Export\nCSV'] },
  company:    { title: 'CRAWL COMPANY',    color: 'var(--accent2)', steps: ['Fetch\nPages', 'Enrich\nCompanies', 'Export\nCSV'] },
  connect:    { title: 'AUTO CONNECT',     color: 'var(--accent)',  steps: ['Read\nSheet', 'Filter\nTargets', 'Get\nSession', 'Send\nInvites', 'Write\nBack'],
    source: 'sheet', patterns: [/\[1\/4\]/, /\[2\/4\]/, /Session OK/, /→ POST|HTTP 201|lời mời/, /\[4\/4\]|hoàn tất/] },
  message:    { title: 'AUTO MESSAGE',     color: 'var(--accent2)', steps: ['Read\nSheet', 'Filter\nRows', 'Messaging', 'Done'],
    source: 'sheet', patterns: [/loading rows/, /connected rows/, /Messaging|message sent/, /Auto Message done/] },
  like:       { title: 'AUTO LIKE',        color: 'var(--accent)',  steps: ['Read\nSheet', 'Session\n& Headers', 'Like\nPosts', 'Done'],
    source: 'like',    patterns: [/bài viết.*like/, /session ✓/, /Like →|SDUI|activityId/, /Auto Like done/] },
  comment:    { title: 'AUTO COMMENT',     color: 'var(--accent2)', steps: ['Read\nSheet', 'Session\n& Headers', 'Post\nComments', 'Done'],
    source: 'comment', patterns: [/bài viết.*comment/, /session ✓/, /Comment →|SDUI|activityId/, /Auto Comment done/] },
  enrich:     { title: 'ENRICH COMPANY',   color: 'var(--accent3)', steps: ['Read\nSheet', 'Enrich\nData', 'Write\nBack'],
    source: 'sheet', patterns: [/Enrich Company/, /enriching|processing/i, /hoàn tất|done/i] },
  posts:      { title: 'CRAWL POSTS',      color: 'var(--accent3)', steps: ['Read\nSheet', 'Open\nChrome Tabs', 'Extract\nContent', 'Write\nBack'],
    source: 'sheet', patterns: [/Found.*rows/, /Opening tab/, /Extracted|Post:/, /Done!/] },
  genmsg:     { title: 'GEN CONNECT MSG',  color: 'var(--accent)',  steps: ['Read\nSheet', 'DeepSeek\nGenerate', 'Write\nBack'],
    source: 'sheet', patterns: [/Gen Connect/, /generat/i, /done/i] },
  gencomment: { title: 'GEN POST COMMENT', color: 'var(--accent2)', steps: ['Read\nSheet', 'DeepSeek\nGenerate', 'Write\nBack'],
    source: 'sheet', patterns: [/Gen Comment/, /generat/i, /done/i] },
}

function detectStep(logs: LogEntry[], source: string, patterns: RegExp[]): number {
  const relevant = logs.filter(l => l.source === source)
  let step = 0
  for (const log of relevant) {
    for (let i = patterns.length - 1; i > step; i--) {
      if (patterns[i].test(log.text)) { step = i; break }
    }
  }
  return step
}

export default function App() {
  const manifest = chrome.runtime.getManifest()

  const [tabUrl, setTabUrl] = useState('—')
  const [tabId,  setTabId]  = useState<number | null>(null)
  const [tick,   setTick]   = useState(false)

  // ── LinkedIn / Crawl tab state ────────────────────────────────────────────
  const [leadStatus,    setLeadStatus]    = useState<BtnStatus>('idle')
  const [leadProgress,  setLeadProgress]  = useState<ProgressState>(DEFAULT_PROGRESS)
  const [companyStatus,   setCompanyStatus]   = useState<BtnStatus>('idle')
  const [companyProgress, setCompanyProgress] = useState<ProgressState>(DEFAULT_PROGRESS)
  const [leadCsv,    setLeadCsv]    = useState<{ csv: string; filename: string } | null>(null)
  const [companyCsv, setCompanyCsv] = useState<{ csv: string; filename: string } | null>(null)

  // ── Website state ─────────────────────────────────────────────────────────
  const [websiteUrl,    setWebsiteUrl]    = useState('')
  const [websiteStatus, setWebsiteStatus] = useState<BtnStatus>('idle')
  const [websiteResult, setWebsiteResult] = useState<CrawlUrlResult | null>(null)

  // ── Sheet shared state ────────────────────────────────────────────────────
  const [sheetPasteUrl, setSheetPasteUrl] = useState('')
  const [sheetId,       setSheetId]       = useState('')
  const [sheetGid,      setSheetGid]      = useState('')
  const [rowLimit,      setRowLimit]      = useState('15')
  const [colLinkedin,   setColLinkedin]   = useState('linkedUrl')

  // ── Generate tab state ────────────────────────────────────────────────────
  const [sheetStatus,   setSheetStatus]   = useState<BtnStatus>('idle')
  const [genMsgRegen,     setGenMsgRegen]     = useState(false)
  const [genCommentRegen, setGenCommentRegen] = useState(false)

  // ── Automate tab state ────────────────────────────────────────────────────
  const [autoStatus,      setAutoStatus]      = useState<BtnStatus>('idle')
  const [colMessage,       setColMessage]       = useState('connectMsg')
  const [messageTemplate, setMessageTemplate] = useState('')
  const [connectDelayBase,   setConnectDelayBase]   = useState('10')
  const [connectDelayJitter, setConnectDelayJitter] = useState('10')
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
  const [activeTab,  setActiveTab]  = useState<AppTab>('crawl')
  const [automateView, setAutomateView] = useState<'grid' | 'connect' | 'message' | 'like' | 'comment'>('grid')
  const [generateView, setGenerateView] = useState<'grid' | 'enrich' | 'posts' | 'genmsg' | 'gencomment'>('grid')
  const [logs, setLogs]             = useState<LogEntry[]>([])
  const [termOpen, setTermOpen]     = useState(false)
  const logEndRef = useRef<HTMLDivElement>(null)

  const pushLog = useCallback((entry: Omit<LogEntry, 'type'>) => {
    setLogs(prev => {
      const next = [...prev, { ...entry, type: 'LOG_ENTRY' as const }]
      return next.length > MAX_LOGS ? next.slice(-MAX_LOGS) : next
    })
  }, [])

  // ── Persist inputs ────────────────────────────────────────────────────────
  useEffect(() => {
    chrome.storage.local.get(
      ['activeTab', 'websiteUrl', 'sheetPasteUrl', 'sheetId', 'sheetGid',
       'rowLimit', 'colLinkedin', 'savedLogs'],
      (d) => {
        if (d.activeTab)    setActiveTab(d.activeTab as AppTab)
        if (d.websiteUrl)   setWebsiteUrl(d.websiteUrl)
        if (d.sheetPasteUrl) setSheetPasteUrl(d.sheetPasteUrl)
        if (d.sheetId)      setSheetId(d.sheetId)
        if (d.sheetGid)     setSheetGid(d.sheetGid)
        if (d.rowLimit)     setRowLimit(d.rowLimit)
        if (d.colLinkedin)  setColLinkedin(d.colLinkedin)
        if (d.savedLogs)    setLogs(d.savedLogs)
      }
    )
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
    chrome.storage.local.set({ activeTab, websiteUrl, sheetPasteUrl, sheetId, sheetGid, rowLimit, colLinkedin })
  }, [activeTab, websiteUrl, sheetPasteUrl, sheetId, sheetGid, rowLimit, colLinkedin])

  useEffect(() => {
    if (logs.length === 0) return
    chrome.storage.local.set({ savedLogs: logs.slice(-50) })
  }, [logs])

  // ── Notifications ─────────────────────────────────────────────────────────
  const prevLead    = useRef<BtnStatus>('idle')
  const prevCompany = useRef<BtnStatus>('idle')
  const prevSheet   = useRef<BtnStatus>('idle')

  useEffect(() => {
    const notify = (id: string, title: string, message: string) =>
      chrome.notifications.create(id, { type: 'basic', iconUrl: 'assets/icon128.png', title, message })
    if (prevLead.current !== leadStatus) {
      if (leadStatus === 'done')  notify('lead-done', 'Crawl Lead ✓', `Hoàn tất ${leadProgress.total} leads`)
      if (leadStatus === 'error') notify('lead-err',  'Crawl Lead ✗', 'Có lỗi xảy ra')
      prevLead.current = leadStatus
    }
  }, [leadStatus, leadProgress.total])

  useEffect(() => {
    const notify = (id: string, title: string, message: string) =>
      chrome.notifications.create(id, { type: 'basic', iconUrl: 'assets/icon128.png', title, message })
    if (prevCompany.current !== companyStatus) {
      if (companyStatus === 'done')  notify('co-done', 'Crawl Company ✓', `Hoàn tất ${companyProgress.total} companies`)
      if (companyStatus === 'error') notify('co-err',  'Crawl Company ✗', 'Có lỗi xảy ra')
      prevCompany.current = companyStatus
    }
  }, [companyStatus, companyProgress.total])

  useEffect(() => {
    const notify = (id: string, title: string, message: string) =>
      chrome.notifications.create(id, { type: 'basic', iconUrl: 'assets/icon128.png', title, message })
    if (prevSheet.current !== sheetStatus) {
      if (sheetStatus === 'done')  notify('sheet-done', 'Sheet ✓', 'Crawl hoàn tất')
      if (sheetStatus === 'error') notify('sheet-err',  'Sheet ✗', 'Có lỗi xảy ra')
      prevSheet.current = sheetStatus
    }
  }, [sheetStatus])

  useEffect(() => {
    const id = setInterval(() => setTick(t => !t), 530)
    return () => clearInterval(id)
  }, [])

  useEffect(() => {
    chrome.tabs.query({ active: true, currentWindow: true }, (tabs) => {
      const t = tabs[0]
      if (t) { setTabUrl(t.url ?? '—'); setTabId(t.id ?? null) }
    })
  }, [])

  useEffect(() => { logEndRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [logs])

  const termBodyRef = useRef<HTMLDivElement>(null)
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
      if (msg.type === 'CRAWL_LEAD_RESULT') { const r = msg as CrawlResult; if (!r.ok) { setLeadStatus('error'); pushLog({ level: 'error', source: 'lead', text: `✗ ${r.error}`, ts: Date.now() }) } }
      if (msg.type === 'CRAWL_COMPANY_PROGRESS') {
        const p = msg as CompanyCrawlProgress
        if (p.phase === 'fetch')     { setCompanyStatus('fetching');  setCompanyProgress(prev => ({ ...prev, phase: 'fetch', fetched: p.fetched ?? prev.fetched, total: p.total ?? prev.total })) }
        if (p.phase === 'enrich')    { setCompanyStatus('enriching'); setCompanyProgress(prev => ({ ...prev, phase: 'enrich', current: p.current ?? prev.current, total: p.total ?? prev.total })) }
        if (p.phase === 'done')      { setCompanyStatus('done');      setCompanyProgress(prev => ({ ...prev, phase: 'done', total: p.total ?? prev.total })); pushLog({ level: 'info', source: 'company', text: `✓ ${p.total} companies`, ts: Date.now() }) }
        if (p.phase === 'cancelled') { setCompanyStatus('cancelled'); setCompanyProgress(prev => ({ ...prev, phase: 'done', total: p.total ?? prev.total })); pushLog({ level: 'info', source: 'company', text: `⏹ Đã hủy — ${p.total} companies`, ts: Date.now() }) }
      }
      if (msg.type === 'CRAWL_COMPANY_RESULT') { const r = msg as CompanyCrawlResult; if (!r.ok) { setCompanyStatus('error'); pushLog({ level: 'error', source: 'company', text: `✗ ${r.error}`, ts: Date.now() }) } }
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
      if (msg.type === 'CRAWL_LEAD_CSV')    { setLeadCsv({ csv: (msg as CrawlCSVReady).csv, filename: (msg as CrawlCSVReady).filename }) }
      if (msg.type === 'CRAWL_COMPANY_CSV') { setCompanyCsv({ csv: (msg as CrawlCSVReady).csv, filename: (msg as CrawlCSVReady).filename }) }
    }
    chrome.runtime.onMessage.addListener(handler)
    return () => chrome.runtime.onMessage.removeListener(handler)
  }, [pushLog])

  // ── sendToTab helper ──────────────────────────────────────────────────────
  const sendToTab = useCallback(async (message: object) => {
    let tabs = await chrome.tabs.query({ active: true, currentWindow: true })
    if (!tabs[0]?.url?.includes('linkedin.com')) {
      const liTabs = await chrome.tabs.query({ url: '*://*.linkedin.com/*', currentWindow: true })
      if (liTabs.length) tabs = liTabs
    }
    const liveTabId = tabs[0]?.id
    if (!liveTabId) throw new Error('Không tìm thấy tab LinkedIn nào đang mở')
    return new Promise<void>((resolve, reject) => {
      chrome.tabs.sendMessage(liveTabId, message, { frameId: 0 }, () => {
        if (chrome.runtime.lastError) {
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

  // ── Crawl Lead/Company ────────────────────────────────────────────────────
  const handleCrawlLead = useCallback(() => {
    if (!tabId) return
    setLeadStatus('fetching'); setLeadProgress(DEFAULT_PROGRESS); setLeadCsv(null)
    pushLog({ level: 'info', source: 'lead', text: '▶ START CRAWL LEAD', ts: Date.now() })
    sendToTab({ type: 'START_CRAWL_LEAD' }).catch(err => { setLeadStatus('error'); pushLog({ level: 'error', source: 'lead', text: err.message, ts: Date.now() }) })
  }, [tabId, sendToTab, pushLog])

  const handleCancelLead = useCallback(() => {
    pushLog({ level: 'info', source: 'lead', text: '⏹ Đang hủy…', ts: Date.now() })
    sendToTab({ type: 'CANCEL_JOB', job: 'lead' }).catch(() => {})
  }, [sendToTab, pushLog])

  const handleCrawlCompany = useCallback(() => {
    if (!tabId) return
    setCompanyStatus('fetching'); setCompanyProgress(DEFAULT_PROGRESS); setCompanyCsv(null)
    pushLog({ level: 'info', source: 'company', text: '▶ START CRAWL COMPANY', ts: Date.now() })
    sendToTab({ type: 'START_CRAWL_COMPANY' }).catch(err => { setCompanyStatus('error'); pushLog({ level: 'error', source: 'company', text: err.message, ts: Date.now() }) })
  }, [tabId, sendToTab, pushLog])

  const handleCancelCompany = useCallback(() => {
    pushLog({ level: 'info', source: 'company', text: '⏹ Đang hủy…', ts: Date.now() })
    sendToTab({ type: 'CANCEL_JOB', job: 'company' }).catch(() => {})
  }, [sendToTab, pushLog])

  // ── Website ───────────────────────────────────────────────────────────────
  const websiteAbortRef = useRef<AbortController | null>(null)

  const handleCrawlWebsite = useCallback(async () => {
    const url = websiteUrl.trim()
    if (!url) return
    setWebsiteStatus('fetching'); setWebsiteResult(null)
    pushLog({ level: 'info', source: 'website', text: `▶ crawling ${url}`, ts: Date.now() })
    const alive = await checkServer()
    if (!alive) { setWebsiteStatus('error'); pushLog({ level: 'error', source: 'website', text: '✗ server offline — chạy: python -m uvicorn server:app --port 3006', ts: Date.now() }); return }
    const controller = new AbortController()
    websiteAbortRef.current = controller
    let res: CrawlUrlResult
    try {
      res = await crawlUrl(url, controller.signal)
    } catch (e: unknown) {
      if (e instanceof Error && e.name === 'AbortError') { setWebsiteStatus('cancelled'); pushLog({ level: 'info', source: 'website', text: '⏹ Đã hủy', ts: Date.now() }); return }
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
      setWebsiteResult(res); setWebsiteStatus('done')
    } else {
      pushLog({ level: 'error', source: 'website', text: `✗ ${res.error}`, ts: Date.now() })
      setWebsiteStatus('error')
    }
  }, [websiteUrl, pushLog])

  const handleCancelWebsite = useCallback(() => { websiteAbortRef.current?.abort() }, [])

  // ── Sheet URL parse ───────────────────────────────────────────────────────
  const handleSheetUrlPaste = useCallback((raw: string) => {
    setSheetPasteUrl(raw)
    const idMatch  = raw.match(/\/spreadsheets\/d\/([a-zA-Z0-9_-]+)/)
    const gidMatch = raw.match(/[?#&]gid=(\d+)/)
    if (idMatch)  setSheetId(idMatch[1])
    if (gidMatch) setSheetGid(gidMatch[1])
  }, [])

  const basePayload = useCallback(() => ({
    spreadsheet_id: sheetId.trim(),
    gid: sheetGid ? Number(sheetGid) : null,
    limit: rowLimit ? Number(rowLimit) : null,
  }), [sheetId, sheetGid, rowLimit])

  // ── Generate handlers ─────────────────────────────────────────────────────
  const handleEnrichCompany = useCallback(() => {
    if (!sheetId.trim()) return
    setSheetStatus('fetching')
    pushLog({ level: 'info', source: 'sheet', text: `▶ Enrich Company — ${sheetId.slice(0, 16)}… limit=${rowLimit || 'all'}`, ts: Date.now() })
    chrome.runtime.sendMessage({ type: 'START_ENRICH_SHEET', payload: basePayload() })
  }, [sheetId, rowLimit, basePayload, pushLog])

  const handleCrawlPosts = useCallback(() => {
    if (!sheetId.trim()) return
    setSheetStatus('fetching')
    pushLog({ level: 'info', source: 'sheet', text: `▶ Crawl LinkedIn Posts — ${sheetId.slice(0, 16)}… limit=${rowLimit || 'all'}`, ts: Date.now() })
    chrome.runtime.sendMessage({ type: 'START_LINKEDIN_SHEET', payload: { ...basePayload(), col_linkedin: colLinkedin } })
  }, [sheetId, rowLimit, colLinkedin, basePayload, pushLog])

  const handleGenConnectMsg = useCallback(() => {
    if (!sheetId.trim()) return
    setSheetStatus('fetching')
    pushLog({ level: 'info', source: 'sheet', text: `▶ Gen Connect Message — ${sheetId.slice(0, 16)}… limit=${rowLimit || 'all'}`, ts: Date.now() })
    chrome.runtime.sendMessage({ type: 'START_GEN_CONNECT_MSG', payload: { ...basePayload(), regen: genMsgRegen } })
  }, [sheetId, rowLimit, genMsgRegen, basePayload, pushLog])

  const handleGenComment = useCallback(() => {
    if (!sheetId.trim()) return
    setSheetStatus('fetching')
    pushLog({ level: 'info', source: 'sheet', text: `▶ Gen Comment (AI) — ${sheetId.slice(0, 16)}… limit=${rowLimit || 'all'}`, ts: Date.now() })
    chrome.runtime.sendMessage({ type: 'START_GEN_POST_COMMENT', payload: { ...basePayload(), regen: genCommentRegen } })
  }, [sheetId, rowLimit, genCommentRegen, basePayload, pushLog])

  const handleCancelSheet = useCallback(() => {
    pushLog({ level: 'info', source: 'sheet', text: '⏹ Đang hủy…', ts: Date.now() })
    chrome.runtime.sendMessage({ type: 'RESET_ENRICH' })
  }, [pushLog])

  // ── Automate handlers ─────────────────────────────────────────────────────
  const handleAutoConnect = useCallback(() => {
    if (!sheetId.trim()) return
    setAutoStatus('fetching')
    pushLog({ level: 'info', source: 'sheet', text: `▶ Auto Connect — ${sheetId.slice(0, 16)}… limit=${rowLimit || 'all'}`, ts: Date.now() })
    const payload = {
      ...basePayload(),
      col_linkedin: colLinkedin,
      col_message: colMessage || 'connectMsg',
      delay_base_ms: Math.max(0, Number(connectDelayBase) || 0) * 1000,
      delay_jitter_ms: Math.max(0, Number(connectDelayJitter) || 0) * 1000,
    }
    chrome.runtime.sendMessage({ type: 'START_AUTO_CONNECT', payload }, (res) => {
      if (!res?.ok) { setAutoStatus('error'); pushLog({ level: 'error', source: 'sheet', text: res?.error ?? 'Không thể kết nối tới tab LinkedIn', ts: Date.now() }) }
    })
  }, [sheetId, rowLimit, colLinkedin, colMessage, connectDelayBase, connectDelayJitter, basePayload, pushLog])

  const handleCancelAutoConnect = useCallback(() => {
    pushLog({ level: 'info', source: 'sheet', text: '⏹ Đang hủy — sẽ dừng sau bước hiện tại…', ts: Date.now() })
    chrome.runtime.sendMessage({ type: 'CANCEL_AUTO_CONNECT' })
    setAutoStatus('cancelled')
  }, [pushLog])

  const handleAutoMessage = useCallback(() => {
    if (!sheetId.trim()) return
    setAutoStatus('fetching')
    pushLog({ level: 'info', source: 'sheet', text: `▶ Auto Message — ${sheetId.slice(0, 16)}… limit=${rowLimit || 'all'}`, ts: Date.now() })
    const payload = { ...basePayload(), col_linkedin: colLinkedin, message_template: messageTemplate }
    chrome.runtime.sendMessage({ type: 'START_AUTO_MESSAGE', payload }, (res) => {
      if (!res?.ok) { setAutoStatus('error'); pushLog({ level: 'error', source: 'sheet', text: res?.error ?? 'Không thể kết nối tới tab LinkedIn', ts: Date.now() }) }
    })
  }, [sheetId, rowLimit, colLinkedin, messageTemplate, basePayload, pushLog])

  const handleCancelAutoMessage = useCallback(() => {
    pushLog({ level: 'info', source: 'sheet', text: '⏹ Đang hủy…', ts: Date.now() })
    sendToTab({ type: 'CANCEL_JOB', job: 'message' }).catch(() => {})
    setAutoStatus('cancelled')
  }, [sendToTab, pushLog])

  const handleOpenAutoLike = useCallback(() => {
    if (!sheetId.trim()) return
    setLikeStatus('fetching')
    pushLog({ level: 'info', source: 'like', text: `▶ Auto Like — đọc sheet…`, ts: Date.now() })
    const payload = { spreadsheet_id: sheetId.trim(), gid: sheetGid ? Number(sheetGid) : null }
    chrome.runtime.sendMessage({ type: 'START_AUTO_LIKE_FETCH', payload }, (res) => {
      if (!res?.ok) { setLikeStatus('error'); pushLog({ level: 'error', source: 'like', text: `✗ ${res?.error ?? 'unknown error'}`, ts: Date.now() }); return }
      const items = res.items as LikeableItem[]
      setLikeStatus('idle')
      pushLog({ level: 'info', source: 'like', text: `Tìm thấy ${items.length} bài viết có thể like`, ts: Date.now() })
      setLikeItems(items)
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
    const grouped = likeItems.reduce((acc, item) => {
      const key = item.entityUrn || item.name || 'Unknown'
      if (!acc[key]) acc[key] = []
      acc[key].push(item)
      return acc
    }, {} as Record<string, LikeableItem[]>)
    const selectedPosts = Object.entries(grouped).filter(([key]) => likeSelected[key]).flatMap(([, posts]) => posts)
    if (!selectedPosts.length) return
    setLikeModalOpen(false); setLikeStatus('fetching')
    const selectedUserCount = Object.keys(grouped).filter(k => likeSelected[k]).length
    pushLog({ level: 'info', source: 'like', text: `▶ Auto Like — ${selectedPosts.length} bài đã chọn (${selectedUserCount} users)`, ts: Date.now() })
    const delayBaseMs   = Math.max(0, Number(likeDelayBase) || 0) * 1000
    const delayJitterMs = Math.max(0, Number(likeDelayJitter) || 0) * 1000
    sendToTab({ type: 'START_AUTO_LIKE_RUN', items: selectedPosts, delayBaseMs, delayJitterMs })
      .catch(err => { setLikeStatus('error'); pushLog({ level: 'error', source: 'like', text: err.message, ts: Date.now() }) })
  }, [likeItems, likeSelected, likeDelayBase, likeDelayJitter, sendToTab, pushLog])

  const handleCancelLike = useCallback(() => {
    pushLog({ level: 'info', source: 'like', text: '⏹ Đang hủy…', ts: Date.now() })
    sendToTab({ type: 'CANCEL_JOB', job: 'like' }).catch(() => {})
  }, [sendToTab, pushLog])

  const handleOpenAutoComment = useCallback(() => {
    if (!sheetId.trim()) return
    setCommentStatus('fetching')
    pushLog({ level: 'info', source: 'comment', text: `▶ Auto Comment — đọc sheet…`, ts: Date.now() })
    const payload = { spreadsheet_id: sheetId.trim(), gid: sheetGid ? Number(sheetGid) : null }
    chrome.runtime.sendMessage({ type: 'START_AUTO_LIKE_FETCH', payload }, (res) => {
      if (!res?.ok) { setCommentStatus('error'); pushLog({ level: 'error', source: 'comment', text: `✗ ${res?.error ?? 'unknown error'}`, ts: Date.now() }); return }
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
    const selectedPosts = Object.entries(grouped).filter(([key]) => commentSelected[key]).flatMap(([, posts]) => posts)
    if (!selectedPosts.length) return
    setCommentModalOpen(false); setCommentStatus('fetching')
    const selectedUserCount = Object.keys(grouped).filter(k => commentSelected[k]).length
    pushLog({ level: 'info', source: 'comment', text: `▶ Auto Comment — ${selectedPosts.length} bài (${selectedUserCount} users)`, ts: Date.now() })
    const delayBaseMs   = Math.max(0, Number(commentDelayBase) || 0) * 1000
    const delayJitterMs = Math.max(0, Number(commentDelayJitter) || 0) * 1000
    sendToTab({ type: 'START_AUTO_COMMENT_RUN', items: selectedPosts, delayBaseMs, delayJitterMs })
      .catch(err => { setCommentStatus('error'); pushLog({ level: 'error', source: 'comment', text: err.message, ts: Date.now() }) })
  }, [commentItems, commentSelected, commentDelayBase, commentDelayJitter, sendToTab, pushLog])

  const handleCancelComment = useCallback(() => {
    pushLog({ level: 'info', source: 'comment', text: '⏹ Đang hủy…', ts: Date.now() })
    sendToTab({ type: 'CANCEL_JOB', job: 'comment' }).catch(() => {})
  }, [sendToTab, pushLog])

  // ── Computed ──────────────────────────────────────────────────────────────
  const leadBusy    = leadStatus    === 'fetching' || leadStatus    === 'enriching'
  const companyBusy = companyStatus === 'fetching' || companyStatus === 'enriching'
  const websiteBusy = websiteStatus === 'fetching'
  const sheetBusy   = sheetStatus   === 'fetching'
  const autoBusy    = autoStatus    === 'fetching'
  const likeBusy    = likeStatus    === 'fetching'
  const commentBusy = commentStatus === 'fetching'
  const anyActive   = leadBusy || companyBusy || websiteBusy || sheetBusy || autoBusy || likeBusy || commentBusy

  // ── Active flow for visualization ─────────────────────────────────────────
  const activeFlow = (() => {
    if (leadBusy || leadStatus === 'done' || leadStatus === 'error') {
      const f = FLOWS.lead
      const step = leadStatus === 'done' || leadStatus === 'error' ? 2
        : leadProgress.phase === 'enrich' ? 1 : 0
      return { ...f, step, done: leadStatus === 'done', error: leadStatus === 'error' }
    }
    if (companyBusy || companyStatus === 'done' || companyStatus === 'error') {
      const f = FLOWS.company
      const step = companyStatus === 'done' || companyStatus === 'error' ? 2
        : companyProgress.phase === 'enrich' ? 1 : 0
      return { ...f, step, done: companyStatus === 'done', error: companyStatus === 'error' }
    }
    if (autoBusy || autoStatus === 'done') {
      const key = automateView === 'message' ? 'message' : 'connect'
      const f = FLOWS[key]
      const step = autoStatus === 'done' ? f.steps.length - 1 : detectStep(logs, f.source!, f.patterns!)
      return { ...f, step, done: autoStatus === 'done', error: autoStatus === 'error' }
    }
    if (likeBusy || likeStatus === 'done') {
      const f = FLOWS.like
      const step = likeStatus === 'done' ? f.steps.length - 1 : detectStep(logs, f.source!, f.patterns!)
      return { ...f, step, done: likeStatus === 'done', error: likeStatus === 'error' }
    }
    if (commentBusy || commentStatus === 'done') {
      const f = FLOWS.comment
      const step = commentStatus === 'done' ? f.steps.length - 1 : detectStep(logs, f.source!, f.patterns!)
      return { ...f, step, done: commentStatus === 'done', error: commentStatus === 'error' }
    }
    if (sheetBusy || sheetStatus === 'done') {
      const key = generateView === 'posts' ? 'posts'
        : generateView === 'genmsg' ? 'genmsg'
        : generateView === 'gencomment' ? 'gencomment'
        : 'enrich'
      const f = FLOWS[key]
      const step = sheetStatus === 'done' ? f.steps.length - 1 : detectStep(logs, f.source!, f.patterns!)
      return { ...f, step, done: sheetStatus === 'done', error: sheetStatus === 'error' }
    }
    return null
  })()

  const hostname = (() => { try { return new URL(tabUrl).hostname } catch { return tabUrl } })()
  const isLinkedInPage = tabUrl.includes('linkedin.com/sales')

  const tabSources: Record<AppTab, string[]> = {
    crawl:    ['lead', 'company', 'website'],
    automate: ['sheet', 'like', 'comment'],
    generate: ['sheet'],
  }
  const visibleLogs = logs.filter(e => tabSources[activeTab].includes(e.source ?? ''))

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div style={s.shell}>
      {/* Header */}
      <header style={s.header}>
        <div style={s.headerLeft}>
          <span style={s.logo}>CL</span>
          <div>
            <div style={s.title}>{manifest.name.toUpperCase()}</div>
            <div style={s.subtitle}>{manifest.description}</div>
          </div>
        </div>
        <StatusDot active={anyActive} error={leadStatus === 'error' || companyStatus === 'error' || sheetStatus === 'error'} done={!anyActive && (leadStatus === 'done' || companyStatus === 'done' || sheetStatus === 'done')} />
      </header>

      {/* Tab bar */}
      <div style={s.tabBar}>
        {(['crawl', 'automate', 'generate'] as AppTab[]).map(t => (
          <button key={t} style={{ ...s.tabBtn, ...(activeTab === t ? s.tabBtnActive : {}) }} onClick={() => setActiveTab(t)}>
            {t === 'crawl' ? 'CRAWL' : t === 'automate' ? 'AUTOMATE' : 'GENERATE'}
          </button>
        ))}
      </div>

      {/* Tab content */}
      <div style={s.tabContent}>

        {/* ── CRAWL tab ── */}
        {activeTab === 'crawl' && (
          <div style={s.tabPane}>
            {/* LinkedIn section */}
            <SectionHead label="LINKEDIN SALES NAVIGATOR" />
            <div style={s.targetRow}>
              <span style={s.dimLabel}>TARGET</span>
              <span style={s.urlText} title={tabUrl}>{hostname}</span>
            </div>
            {!isLinkedInPage && (
              <div style={s.warnBanner}>⚠ Mở linkedin.com/sales để bật crawl</div>
            )}
            <div style={s.cardGrid2}>
              <ActionCard
                icon="◈" label="LEAD" desc="Crawl danh sách lead"
                color="var(--accent)" status={leadStatus} busy={leadBusy}
                disabled={!tabId || !isLinkedInPage || companyBusy} tick={tick}
                onStart={handleCrawlLead} onCancel={handleCancelLead}
              />
              <ActionCard
                icon="◆" label="COMPANY" desc="Crawl danh sách công ty"
                color="var(--accent2)" status={companyStatus} busy={companyBusy}
                disabled={!tabId || !isLinkedInPage || leadBusy} tick={tick}
                onStart={handleCrawlCompany} onCancel={handleCancelCompany}
              />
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

        {/* ── AUTOMATE tab ── */}
        {activeTab === 'automate' && automateView === 'grid' && (
          <div style={s.tabPane}>
            <SectionHead label="KẾT NỐI" />
            <div style={s.cardGrid2}>
              <ActionCard icon="⊕" label="AUTO CONNECT" desc="Gửi lời mời kèm message"
                color="var(--accent)" status={autoStatus} busy={autoBusy} disabled={false} tick={tick}
                onStart={() => setAutomateView('connect')} />
              <ActionCard icon="◎" label="AUTO MESSAGE" desc="Nhắn cho đã connected"
                color="var(--accent2)" status={autoStatus} busy={autoBusy} disabled={false} tick={tick}
                onStart={() => setAutomateView('message')} />
            </div>
            <SectionHead label="TƯƠNG TÁC BÀI VIẾT" />
            <div style={s.cardGrid2}>
              <ActionCard icon="♥" label="AUTO LIKE" desc="Like bài trong sheet"
                color="var(--accent)" status={likeStatus} busy={likeBusy} disabled={false} tick={tick}
                onStart={() => setAutomateView('like')} />
              <ActionCard icon="◉" label="AUTO COMMENT" desc="Comment từng bài viết"
                color="var(--accent2)" status={commentStatus} busy={commentBusy} disabled={false} tick={tick}
                onStart={() => setAutomateView('comment')} />
            </div>
          </div>
        )}

        {activeTab === 'automate' && automateView === 'connect' && (
          <div style={s.tabPane}>
            <DetailHeader title="AUTO CONNECT" color="var(--accent)" onBack={() => setAutomateView('grid')} />
            <SheetInputBlock pasteUrl={sheetPasteUrl} sheetId={sheetId} sheetGid={sheetGid}
              rowLimit={rowLimit} onPaste={handleSheetUrlPaste} onLimitChange={setRowLimit} />
            <div style={s.settingsBlock}>
              <div style={s.fieldGroup}>
                <span style={s.dimLabel}>CỘT LINKEDIN</span>
                <input style={s.input} placeholder="linkedUrl" value={colLinkedin} onChange={e => setColLinkedin(e.target.value)} />
              </div>
              <div style={s.settingsRow}>
                <div style={s.fieldGroupInline}>
                  <span style={s.dimLabel}>MSG COL</span>
                  <input style={s.inputSm} placeholder="connectMsg" value={colMessage} onChange={e => setColMessage(e.target.value)} />
                </div>
                <div style={s.fieldGroupInline}>
                  <span style={s.dimLabel}>DELAY (s)</span>
                  <input style={s.inputSm} type="number" min="0" value={connectDelayBase} onChange={e => setConnectDelayBase(e.target.value)} />
                </div>
                <div style={s.fieldGroupInline}>
                  <span style={s.dimLabel}>JITTER (s)</span>
                  <input style={s.inputSm} type="number" min="0" value={connectDelayJitter} onChange={e => setConnectDelayJitter(e.target.value)} />
                </div>
              </div>
            </div>
            <RunCancelButton label="AUTO CONNECT" color="var(--accent)" status={autoStatus} busy={autoBusy}
              disabled={!sheetId.trim()} tick={tick} onStart={handleAutoConnect} onCancel={handleCancelAutoConnect} />
          </div>
        )}

        {activeTab === 'automate' && automateView === 'message' && (
          <div style={s.tabPane}>
            <DetailHeader title="AUTO MESSAGE" color="var(--accent2)" onBack={() => setAutomateView('grid')} />
            <SheetInputBlock pasteUrl={sheetPasteUrl} sheetId={sheetId} sheetGid={sheetGid}
              rowLimit={rowLimit} onPaste={handleSheetUrlPaste} onLimitChange={setRowLimit} />
            <div style={s.settingsBlock}>
              <div style={s.fieldGroup}>
                <span style={s.dimLabel}>CỘT LINKEDIN</span>
                <input style={s.input} placeholder="linkedUrl" value={colLinkedin} onChange={e => setColLinkedin(e.target.value)} />
              </div>
              <div style={s.fieldGroup}>
                <span style={s.dimLabel}>MESSAGE TEMPLATE</span>
                <textarea style={{ ...s.input, height: 80, resize: 'vertical' as const, fontFamily: 'inherit' }}
                  placeholder={'Hi {{firstName}}, …'} value={messageTemplate} onChange={e => setMessageTemplate(e.target.value)} />
              </div>
            </div>
            <RunCancelButton label="AUTO MESSAGE" color="var(--accent2)" status={autoStatus} busy={autoBusy}
              disabled={!sheetId.trim()} tick={tick} onStart={handleAutoMessage} onCancel={handleCancelAutoMessage} />
          </div>
        )}

        {activeTab === 'automate' && automateView === 'like' && (
          <div style={s.tabPane}>
            <DetailHeader title="AUTO LIKE" color="var(--accent)" onBack={() => setAutomateView('grid')} />
            <SheetInputBlock pasteUrl={sheetPasteUrl} sheetId={sheetId} sheetGid={sheetGid}
              rowLimit={rowLimit} onPaste={handleSheetUrlPaste} onLimitChange={setRowLimit} />
            <div style={s.settingsBlock}>
              <div style={s.settingsRow}>
                <div style={s.fieldGroupInline}>
                  <span style={s.dimLabel}>DELAY (s)</span>
                  <input style={s.inputSm} type="number" min="0" value={likeDelayBase} onChange={e => setLikeDelayBase(e.target.value)} />
                </div>
                <div style={s.fieldGroupInline}>
                  <span style={s.dimLabel}>JITTER (s)</span>
                  <input style={s.inputSm} type="number" min="0" value={likeDelayJitter} onChange={e => setLikeDelayJitter(e.target.value)} />
                </div>
              </div>
            </div>
            <RunCancelButton label="AUTO LIKE" color="var(--accent)" status={likeStatus} busy={likeBusy}
              disabled={!sheetId.trim()} tick={tick} onStart={handleOpenAutoLike} onCancel={handleCancelLike} />
          </div>
        )}

        {activeTab === 'automate' && automateView === 'comment' && (
          <div style={s.tabPane}>
            <DetailHeader title="AUTO COMMENT" color="var(--accent2)" onBack={() => setAutomateView('grid')} />
            <SheetInputBlock pasteUrl={sheetPasteUrl} sheetId={sheetId} sheetGid={sheetGid}
              rowLimit={rowLimit} onPaste={handleSheetUrlPaste} onLimitChange={setRowLimit} />
            <div style={s.settingsBlock}>
              <div style={s.settingsRow}>
                <div style={s.fieldGroupInline}>
                  <span style={s.dimLabel}>DELAY (s)</span>
                  <input style={s.inputSm} type="number" min="0" value={commentDelayBase} onChange={e => setCommentDelayBase(e.target.value)} />
                </div>
                <div style={s.fieldGroupInline}>
                  <span style={s.dimLabel}>JITTER (s)</span>
                  <input style={s.inputSm} type="number" min="0" value={commentDelayJitter} onChange={e => setCommentDelayJitter(e.target.value)} />
                </div>
              </div>
            </div>
            <RunCancelButton label="AUTO COMMENT" color="var(--accent2)" status={commentStatus} busy={commentBusy}
              disabled={!sheetId.trim()} tick={tick} onStart={handleOpenAutoComment} onCancel={handleCancelComment} />
          </div>
        )}

        {/* ── GENERATE tab ── */}
        {activeTab === 'generate' && generateView === 'grid' && (
          <div style={s.tabPane}>
            <SectionHead label="LÀM GIÀU DỮ LIỆU" />
            <div style={s.cardGrid2}>
              <ActionCard icon="◈" label="ENRICH" desc="Company từ sheet"
                color="var(--accent3)" status={sheetStatus} busy={sheetBusy} disabled={false} tick={tick}
                onStart={() => setGenerateView('enrich')} />
              <ActionCard icon="◆" label="CRAWL POSTS" desc="Bài viết LinkedIn"
                color="var(--accent3)" status={sheetStatus} busy={sheetBusy} disabled={false} tick={tick}
                onStart={() => setGenerateView('posts')} />
            </div>
            <SectionHead label="AI SINH NỘI DUNG" />
            <div style={s.cardGrid2}>
              <ActionCard icon="✦" label="GEN MSG" desc="Tin nhắn kết nối"
                color="var(--accent)" status={sheetStatus} busy={sheetBusy} disabled={false} tick={tick}
                onStart={() => setGenerateView('genmsg')} />
              <ActionCard icon="✧" label="GEN COMMENT" desc="Comment bài viết AI"
                color="var(--accent2)" status={sheetStatus} busy={sheetBusy} disabled={false} tick={tick}
                onStart={() => setGenerateView('gencomment')} />
            </div>
          </div>
        )}

        {activeTab === 'generate' && generateView === 'enrich' && (
          <div style={s.tabPane}>
            <DetailHeader title="ENRICH COMPANY" color="var(--accent3)" onBack={() => setGenerateView('grid')} />
            <SheetInputBlock pasteUrl={sheetPasteUrl} sheetId={sheetId} sheetGid={sheetGid}
              rowLimit={rowLimit} onPaste={handleSheetUrlPaste} onLimitChange={setRowLimit} />
            <RunCancelButton label="ENRICH COMPANY" color="var(--accent3)" status={sheetStatus} busy={sheetBusy}
              disabled={!sheetId.trim()} tick={tick} onStart={handleEnrichCompany} onCancel={handleCancelSheet} />
          </div>
        )}

        {activeTab === 'generate' && generateView === 'posts' && (
          <div style={s.tabPane}>
            <DetailHeader title="CRAWL POSTS" color="var(--accent3)" onBack={() => setGenerateView('grid')} />
            <SheetInputBlock pasteUrl={sheetPasteUrl} sheetId={sheetId} sheetGid={sheetGid}
              rowLimit={rowLimit} onPaste={handleSheetUrlPaste} onLimitChange={setRowLimit} />
            <div style={s.settingsBlock}>
              <div style={s.fieldGroup}>
                <span style={s.dimLabel}>CỘT LINKEDIN</span>
                <input style={s.input} placeholder="linkedUrl" value={colLinkedin} onChange={e => setColLinkedin(e.target.value)} />
              </div>
            </div>
            <RunCancelButton label="CRAWL POSTS" color="var(--accent3)" status={sheetStatus} busy={sheetBusy}
              disabled={!sheetId.trim()} tick={tick} onStart={handleCrawlPosts} onCancel={handleCancelSheet} />
          </div>
        )}

        {activeTab === 'generate' && generateView === 'genmsg' && (
          <div style={s.tabPane}>
            <DetailHeader title="GEN CONNECT MSG" color="var(--accent)" onBack={() => setGenerateView('grid')} />
            <SheetInputBlock pasteUrl={sheetPasteUrl} sheetId={sheetId} sheetGid={sheetGid}
              rowLimit={rowLimit} onPaste={handleSheetUrlPaste} onLimitChange={setRowLimit} />
            <div style={s.settingsBlock}>
              <label style={s.checkRow}>
                <input type="checkbox" checked={genMsgRegen} onChange={e => setGenMsgRegen(e.target.checked)} />
                <span style={s.dimLabel}>Re-generate existing</span>
              </label>
            </div>
            <RunCancelButton label="GEN MSG" color="var(--accent)" status={sheetStatus} busy={sheetBusy}
              disabled={!sheetId.trim()} tick={tick} onStart={handleGenConnectMsg} onCancel={handleCancelSheet} />
          </div>
        )}

        {activeTab === 'generate' && generateView === 'gencomment' && (
          <div style={s.tabPane}>
            <DetailHeader title="GEN POST COMMENT" color="var(--accent2)" onBack={() => setGenerateView('grid')} />
            <SheetInputBlock pasteUrl={sheetPasteUrl} sheetId={sheetId} sheetGid={sheetGid}
              rowLimit={rowLimit} onPaste={handleSheetUrlPaste} onLimitChange={setRowLimit} />
            <div style={s.settingsBlock}>
              <label style={s.checkRow}>
                <input type="checkbox" checked={genCommentRegen} onChange={e => setGenCommentRegen(e.target.checked)} />
                <span style={s.dimLabel}>Re-generate existing</span>
              </label>
            </div>
            <RunCancelButton label="GEN COMMENT" color="var(--accent2)" status={sheetStatus} busy={sheetBusy}
              disabled={!sheetId.trim()} tick={tick} onStart={handleGenComment} onCancel={handleCancelSheet} />
          </div>
        )}
      </div>

      {/* Flow visualization */}
      {activeFlow && (
        <FlowPanel flow={activeFlow} tick={tick} />
      )}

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
          items={likeItems} selected={likeSelected}
          onToggle={i => setLikeSelected(prev => ({ ...prev, [i]: !prev[i] }))}
          delayBase={likeDelayBase} onDelayBaseChange={setLikeDelayBase}
          delayJitter={likeDelayJitter} onDelayJitterChange={setLikeDelayJitter}
          onCancel={() => setLikeModalOpen(false)} onSubmit={handleSubmitAutoLike}
        />
      )}

      {commentModalOpen && (
        <AutoCommentModal
          items={commentItems} selected={commentSelected}
          onToggle={key => setCommentSelected(prev => ({ ...prev, [key]: !prev[key] }))}
          delayBase={commentDelayBase} onDelayBaseChange={setCommentDelayBase}
          delayJitter={commentDelayJitter} onDelayJitterChange={setCommentDelayJitter}
          onCancel={() => setCommentModalOpen(false)} onSubmit={handleSubmitAutoComment}
        />
      )}
    </div>
  )
}

// ── Sub-components ────────────────────────────────────────────────────────────

function DetailHeader({ title, color, onBack }: { title: string; color: string; onBack: () => void }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: '8px', marginBottom: '2px' }}>
      <button onClick={onBack} style={{
        background: 'none', border: '1px solid var(--border)', borderRadius: '2px',
        color: 'var(--dim)', fontFamily: 'var(--font-mono)', fontSize: '10px',
        padding: '3px 8px', cursor: 'pointer', letterSpacing: '1px',
      }}>← BACK</button>
      <span style={{ fontSize: '11px', fontWeight: 700, color, letterSpacing: '2px' }}>{title}</span>
    </div>
  )
}

function RunCancelButton({ label, color, status, busy, disabled, tick, onStart, onCancel }: {
  label: string; color: string; status: BtnStatus; busy: boolean
  disabled: boolean; tick: boolean; onStart: () => void; onCancel?: () => void
}) {
  const cancelable = busy && !!onCancel
  return (
    <button style={{
      width: '100%', padding: '11px', border: `1.5px solid ${cancelable ? 'var(--danger)' : status === 'error' ? 'var(--danger)' : color}`,
      borderRadius: '2px', background: 'transparent',
      color: cancelable ? 'var(--danger)' : status === 'error' ? 'var(--danger)' : color,
      fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '11px', letterSpacing: '2px',
      cursor: disabled && !busy ? 'not-allowed' : 'pointer',
      opacity: disabled && !busy ? 0.45 : 1,
      marginTop: '4px',
    }}
      onClick={cancelable ? onCancel : onStart}
      disabled={!cancelable && (busy || disabled)}
    >
      {cancelable ? '⏹ HỦY'
        : busy ? `${tick ? '>' : ' '} RUNNING…`
        : status === 'done' ? `${label} ✓`
        : `▶ ${label}`}
    </button>
  )
}

function SectionHead({ label }: { label: string }) {
  return (
    <div style={{
      fontSize: '8px', letterSpacing: '2px', color: 'var(--dim)',
      borderBottom: '1px solid var(--border)', paddingBottom: '4px',
      marginBottom: '2px',
    }}>{label}</div>
  )
}

function SheetInputBlock({ pasteUrl, sheetId, sheetGid, rowLimit, onPaste, onLimitChange }: {
  pasteUrl: string; sheetId: string; sheetGid: string
  rowLimit: string; onPaste: (v: string) => void; onLimitChange: (v: string) => void
}) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column' as const, gap: '6px' }}>
      <input
        style={{ ...s.input, borderColor: sheetId ? 'var(--accent3)' : undefined }}
        placeholder="Paste Google Sheet URL…"
        value={pasteUrl}
        onChange={e => onPaste(e.target.value)}
      />
      {sheetId && (
        <div style={s.parsedInfo}>
          <span style={{ color: 'var(--accent3)' }}>ID </span>{sheetId.slice(0, 20)}…
          {sheetGid && <><span style={{ color: 'var(--accent3)', marginLeft: 8 }}>GID </span>{sheetGid}</>}
        </div>
      )}
      <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
        <span style={s.dimLabel}>LIMIT</span>
        <input style={{ ...s.inputSm, width: 60 }} placeholder="15" value={rowLimit} onChange={e => onLimitChange(e.target.value)} />
      </div>
    </div>
  )
}

function ActionCard({ icon, label, desc, color, status, busy, disabled, tick, onStart, onCancel }: {
  icon: string; label: string; desc: string; color: string
  status: BtnStatus; busy: boolean; disabled: boolean; tick: boolean
  onStart: () => void; onCancel?: () => void
}) {
  const cancelable = busy && !!onCancel
  const isError = status === 'error'
  const isDone  = status === 'done'
  return (
    <div style={{
      border: `1px solid ${isError ? 'var(--danger)' : cancelable ? 'var(--danger)' : isDone ? color : 'var(--border)'}`,
      borderRadius: '3px',
      padding: '9px 10px',
      background: 'var(--bg2)',
      display: 'flex',
      flexDirection: 'column' as const,
      gap: '3px',
    }}>
      <span style={{ fontSize: '14px', color, lineHeight: 1 }}>{icon}</span>
      <div style={{ fontSize: '10px', fontWeight: 700, color: isError ? 'var(--danger)' : color, letterSpacing: '1px' }}>
        {label}{isDone ? ' ✓' : status === 'cancelled' ? ' ⏹' : ''}
      </div>
      <div style={{ fontSize: '9px', color: 'var(--text-soft)', marginBottom: '4px' }}>{desc}</div>
      <button
        style={{
          padding: '4px 0',
          border: `1px solid ${cancelable || isError ? 'var(--danger)' : color}`,
          borderRadius: '2px',
          background: 'transparent',
          color: cancelable || isError ? 'var(--danger)' : color,
          fontFamily: 'var(--font-mono)',
          fontSize: '9px',
          fontWeight: 700,
          letterSpacing: '1px',
          cursor: disabled && !busy ? 'not-allowed' : 'pointer',
          opacity: disabled && !busy ? 0.45 : 1,
        }}
        onClick={cancelable ? onCancel : onStart}
        disabled={!cancelable && (busy || disabled)}
      >
        {cancelable ? '⏹ HỦY' : busy ? `${tick ? '>' : ' '} RUNNING…` : 'START'}
      </button>
    </div>
  )
}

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
  items: LikeableItem[]; selected: Record<string, boolean>; onToggle: (key: string) => void
  delayBase: string; onDelayBaseChange: (v: string) => void
  delayJitter: string; onDelayJitterChange: (v: string) => void
  onCancel: () => void; onSubmit: () => void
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
          Chọn user để LIKE ({selectedCount}/{Object.keys(grouped).length})
        </div>
        <div style={{ flex: 1, overflowY: 'auto' as const, padding: '6px 12px' }}>
          {Object.keys(grouped).length === 0 && <div style={{ color: 'var(--dim)', fontSize: 12, padding: '10px 0' }}>Không tìm thấy bài viết nào có thể like.</div>}
          {Object.entries(grouped).map(([key, posts]) => (
            <label key={key} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
              <input type="checkbox" checked={!!selected[key]} onChange={() => onToggle(key)} style={{ marginTop: 0, flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: 'var(--text)', fontSize: 12, fontWeight: 600, marginBottom: 2 }}>{posts[0].name || posts[0].entityUrn.slice(0, 30) || 'Unknown User'}</div>
                <div style={{ color: 'var(--dim)', fontSize: 10 }}>{posts.length} bài viết</div>
              </div>
            </label>
          ))}
        </div>
        <div style={{ padding: 10, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ flex: 1 }}><span style={{ fontSize: 10, color: 'var(--dim)' }}>DELAY (GIÂY)</span><input value={delayBase} onChange={e => onDelayBaseChange(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' as const }} /></div>
            <div style={{ flex: 1 }}><span style={{ fontSize: 10, color: 'var(--dim)' }}>JITTER TỐI ĐA (GIÂY)</span><input value={delayJitter} onChange={e => onDelayJitterChange(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' as const }} /></div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={onCancel} style={{ flex: 1 }}>HỦY</button>
            <button onClick={onSubmit} disabled={selectedCount === 0} style={{ flex: 2, fontWeight: 700 }}>LIKE {selectedCount} USER</button>
          </div>
        </div>
      </div>
    </div>
  )
}

function AutoCommentModal({ items, selected, onToggle, delayBase, onDelayBaseChange, delayJitter, onDelayJitterChange, onCancel, onSubmit }: {
  items: LikeableItem[]; selected: Record<string, boolean>; onToggle: (key: string) => void
  delayBase: string; onDelayBaseChange: (v: string) => void
  delayJitter: string; onDelayJitterChange: (v: string) => void
  onCancel: () => void; onSubmit: () => void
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
          {Object.keys(grouped).length === 0 && <div style={{ color: 'var(--dim)', fontSize: 12, padding: '10px 0' }}>Không tìm thấy bài viết nào có thể comment.</div>}
          {Object.entries(grouped).map(([key, posts]) => (
            <label key={key} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
              <input type="checkbox" checked={!!selected[key]} onChange={() => onToggle(key)} style={{ marginTop: 0, flexShrink: 0 }} />
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ color: 'var(--text)', fontSize: 12, fontWeight: 600, marginBottom: 2 }}>{posts[0].name || posts[0].entityUrn.slice(0, 30) || 'Unknown User'}</div>
                <div style={{ color: 'var(--dim)', fontSize: 10 }}>{posts.length} bài viết</div>
              </div>
            </label>
          ))}
        </div>
        <div style={{ padding: 10, borderTop: '1px solid var(--border)', display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', gap: 8 }}>
            <div style={{ flex: 1 }}><span style={{ fontSize: 10, color: 'var(--dim)' }}>DELAY (GIÂY)</span><input value={delayBase} onChange={e => onDelayBaseChange(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' as const }} /></div>
            <div style={{ flex: 1 }}><span style={{ fontSize: 10, color: 'var(--dim)' }}>JITTER TỐI ĐA (GIÂY)</span><input value={delayJitter} onChange={e => onDelayJitterChange(e.target.value)} style={{ width: '100%', boxSizing: 'border-box' as const }} /></div>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={onCancel} style={{ flex: 1 }}>HỦY</button>
            <button onClick={onSubmit} disabled={selectedCount === 0} style={{ flex: 2, fontWeight: 700 }}>COMMENT {selectedCount} USER</button>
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
  return (
    <button style={{
      ...s.btn,
      borderColor: status === 'error' ? 'var(--danger)' : cancelable ? 'var(--danger)' : color,
      color: status === 'error' ? 'var(--danger)' : cancelable ? 'var(--danger)' : color,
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
        <div style={{ ...s.barFill, width: pct + '%', background: status === 'error' ? 'var(--danger)' : color }} />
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
    const id = setInterval(() => { const elapsed = (Date.now() - start) / 1000; setAnimPct(Math.min(88, Math.round(5 + (elapsed / 50) * 83))) }, 800)
    return () => clearInterval(id)
  }, [status])
  const pct   = status === 'done' ? 100 : status === 'error' ? 0 : animPct
  const color = status === 'error' ? 'var(--danger)' : 'var(--accent3)'
  const phase = animPct < 55 ? 'crawling website…' : 'AI extracting…'
  const handleDownload = () => { if (!result) return; downloadCsv(buildWebsiteCsv(result), 'website_crawl_' + Date.now() + '.csv') }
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
        <div style={{ ...s.barFill, width: pct + '%', background: color }} />
      </div>
    </div>
  )
}

// ── Flow visualization (ComfyUI-style node graph) ─────────────────────────
interface ActiveFlow extends FlowDef {
  step: number
  done: boolean
  error?: boolean
}

function FlowNode({ label, state, color, tick }: {
  label: string
  state: 'pending' | 'active' | 'done' | 'error'
  color: string
  tick: boolean
}) {
  const isPending = state === 'pending'
  const isActive  = state === 'active'
  const isDone    = state === 'done'
  const isError   = state === 'error'

  const borderColor = isError ? 'var(--danger)'
    : isDone    ? color
    : isActive  ? color
    : 'var(--border)'

  const bgColor = isError ? 'rgba(255,77,109,.08)'
    : isDone    ? `${color}18`
    : isActive  ? `${color}12`
    : 'var(--bg)'

  const textColor = isError ? 'var(--danger)'
    : isDone    ? color
    : isActive  ? color
    : 'var(--dim)'

  const glow = isActive && tick ? `0 0 10px ${color}60` : 'none'

  return (
    <div style={{
      display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '4px', minWidth: '52px',
    }}>
      <div style={{
        width: '44px', height: '36px',
        border: `1.5px solid ${borderColor}`,
        borderRadius: '4px',
        background: bgColor,
        boxShadow: glow,
        display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '2px',
        transition: 'all .3s ease',
        position: 'relative',
      }}>
        {isActive && (
          <div style={{
            position: 'absolute', inset: -1, borderRadius: '4px',
            border: `1.5px solid ${color}`,
            opacity: tick ? 0.6 : 0.2,
            transition: 'opacity .4s ease',
            pointerEvents: 'none',
          }} />
        )}
        <div style={{
          width: '8px', height: '8px', borderRadius: '50%',
          background: isError ? 'var(--danger)' : isDone ? color : isActive ? color : 'var(--border)',
          boxShadow: isActive && tick ? `0 0 8px ${color}` : 'none',
          transition: 'all .3s ease',
          flexShrink: 0,
        }} />
        {isActive && (
          <div style={{ fontSize: '7px', color, fontFamily: 'var(--font-mono)', opacity: 0.7, letterSpacing: '0px' }}>
            {tick ? '●●●' : '●●●'}
          </div>
        )}
        {isDone && <div style={{ fontSize: '9px', color, lineHeight: 1 }}>✓</div>}
        {isError && <div style={{ fontSize: '9px', color: 'var(--danger)', lineHeight: 1 }}>✗</div>}
        {isPending && <div style={{ fontSize: '9px', color: 'var(--dim)', lineHeight: 1, opacity: 0.4 }}>·</div>}
      </div>
      <div style={{
        fontSize: '8px', color: textColor, fontFamily: 'var(--font-mono)',
        textAlign: 'center', letterSpacing: '0px', lineHeight: 1.3, whiteSpace: 'pre-wrap',
        maxWidth: '54px',
      }}>
        {label}
      </div>
    </div>
  )
}

function FlowPanel({ flow, tick }: { flow: ActiveFlow; tick: boolean }) {
  const { title, color, steps, step, done, error } = flow

  const getState = (i: number): 'pending' | 'active' | 'done' | 'error' => {
    if (error && i === step) return 'error'
    if (i < step) return 'done'
    if (i === step) return done ? 'done' : 'active'
    return 'pending'
  }

  return (
    <div style={{
      borderTop: `1px solid ${color}30`,
      background: 'var(--bg2)',
      padding: '10px 12px 8px',
    }}>
      <div style={{
        fontSize: '8px', color, fontFamily: 'var(--font-mono)', letterSpacing: '2px',
        marginBottom: '8px', display: 'flex', alignItems: 'center', gap: '6px',
      }}>
        <span style={{
          display: 'inline-block', width: '5px', height: '5px', borderRadius: '50%',
          background: done ? color : error ? 'var(--danger)' : color,
          boxShadow: !done && !error && tick ? `0 0 8px ${color}` : 'none',
          transition: 'box-shadow .4s ease',
        }} />
        {title}
      </div>
      <div style={{ display: 'flex', alignItems: 'flex-start', gap: '0px', overflowX: 'auto' }}>
        {steps.map((label, i) => (
          <div key={i} style={{ display: 'flex', alignItems: 'flex-start', flexShrink: 0 }}>
            <FlowNode label={label} state={getState(i)} color={color} tick={tick} />
            {i < steps.length - 1 && (
              <div style={{
                height: '36px', display: 'flex', alignItems: 'center', padding: '0 2px', flexShrink: 0,
              }}>
                <div style={{
                  width: '12px', height: '1.5px',
                  background: getState(i) === 'done' ? `${color}80` : 'var(--border)',
                  transition: 'background .3s ease',
                  position: 'relative',
                }}>
                  <div style={{
                    position: 'absolute', right: '-2px', top: '-3px',
                    width: 0, height: 0,
                    borderLeft: `5px solid ${getState(i) === 'done' ? `${color}80` : 'var(--border)'}`,
                    borderTop: '3.5px solid transparent',
                    borderBottom: '3.5px solid transparent',
                    transition: 'border-color .3s ease',
                  }} />
                </div>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  )
}

function StatusDot({ active, error, done }: { active: boolean; error: boolean; done: boolean }) {
  return (
    <div style={{
      width: '8px', height: '8px', borderRadius: '50%',
      background: error ? 'var(--danger)' : active ? 'var(--warn)' : done ? 'var(--accent)' : 'var(--dim)',
      boxShadow: active ? '0 0 8px var(--warn)' : done ? '0 0 8px var(--accent)' : 'none',
      transition: 'all .3s ease',
    }} />
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────
const s = {
  shell:        { display: 'flex', flexDirection: 'column' as const, height: '100vh', background: 'var(--bg)', overflow: 'hidden' },
  header:       { display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '10px 16px 8px', borderBottom: '1px solid var(--border)' },
  headerLeft:   { display: 'flex', alignItems: 'center', gap: '10px' },
  logo:         { fontFamily: 'var(--font-head)', fontWeight: 800, fontSize: '20px', color: 'var(--accent)', letterSpacing: '-1px', lineHeight: 1, textShadow: '0 0 16px rgba(59,240,160,.5)' },
  title:        { fontFamily: 'var(--font-head)', fontWeight: 700, fontSize: '13px', color: 'var(--text)', letterSpacing: '2px' },
  subtitle:     { fontSize: '9px', color: 'var(--text-soft)', letterSpacing: '1px', marginTop: '1px' },
  tabBar:       { display: 'flex', borderBottom: '1px solid var(--border)', background: 'var(--bg2)' },
  tabBtn:       { flex: 1, padding: '8px 4px', border: 'none', borderBottom: '2px solid transparent', background: 'transparent', color: 'var(--dim)', fontFamily: 'var(--font-mono)', fontSize: '9px', letterSpacing: '1.5px', cursor: 'pointer', transition: 'all .15s' },
  tabBtnActive: { color: 'var(--accent3)', borderBottomColor: 'var(--accent3)' },
  tabContent:   { flex: 1, overflowY: 'auto' as const, minHeight: 0 },
  tabPane:      { display: 'flex', flexDirection: 'column' as const, gap: '8px', padding: '12px 14px' },
  targetRow:    { display: 'flex', alignItems: 'center', gap: '8px' },
  dimLabel:     { fontSize: '9px', color: 'var(--text-soft)', letterSpacing: '1px', flexShrink: 0 },
  urlText:      { color: 'var(--accent2)', fontSize: '11px', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const, maxWidth: '240px' },
  warnBanner:   { fontSize: '9px', color: 'var(--warn)', letterSpacing: '1px', textAlign: 'center' as const, padding: '3px 0' },
  cardGrid2:    { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' },
  settingsBlock:{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: '3px', padding: '8px 10px', display: 'flex', flexDirection: 'column' as const, gap: '6px' },
  settingsRow:  { display: 'flex', gap: '8px', alignItems: 'flex-end' },
  fieldGroup:   { display: 'flex', flexDirection: 'column' as const, gap: '4px' },
  fieldGroupInline: { display: 'flex', flexDirection: 'column' as const, gap: '3px', flex: 1 },
  input:        { width: '100%', padding: '6px 10px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: '2px', color: 'var(--text)', fontFamily: 'var(--font-mono)', fontSize: '10px', outline: 'none', boxSizing: 'border-box' as const },
  inputSm:      { width: '100%', padding: '5px 8px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: '2px', color: 'var(--text)', fontFamily: 'var(--font-mono)', fontSize: '10px', outline: 'none', boxSizing: 'border-box' as const },
  parsedInfo:   { fontSize: '9px', color: 'var(--dim)', fontFamily: 'var(--font-mono)', padding: '1px 4px', lineHeight: 1.8 },
  checkRow:     { display: 'flex', alignItems: 'center', gap: '5px', cursor: 'pointer' },
  progressPanel:{ background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: '2px', overflow: 'hidden' },
  progressHead: { display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '6px 10px', borderBottom: '1px solid var(--border)', fontSize: '9px', letterSpacing: '1px' },
  barTrack:     { height: '3px', background: 'var(--border)' },
  barFill:      { height: '100%', transition: 'width .4s ease' },
  dlBtn:        { background: 'none', border: 'none', padding: '2px 3px', cursor: 'pointer', display: 'flex', alignItems: 'center', borderRadius: '3px', opacity: 0.85 },
  btn:          { padding: '10px 8px', border: '1.5px solid', borderRadius: '2px', fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '11px', letterSpacing: '1.5px', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '6px', transition: 'all .2s ease', outline: 'none' },
  btnPfx:       { fontSize: '13px', minWidth: '10px' },
  terminal:     { borderTop: '1px solid var(--border)', background: '#060a0f' },
  termHead:     { display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 10px', borderBottom: '1px solid #1e2736', background: '#0d1117' },
  termDots:     { display: 'flex', gap: '5px', flexShrink: 0 },
  dot:          { width: '8px', height: '8px', borderRadius: '50%', display: 'inline-block' },
  termTitle:    { flex: 1, fontSize: '9px', color: '#4a5568', letterSpacing: '2px', textAlign: 'center' as const },
  chevronBtn:   { background: 'none', border: 'none', color: '#4a5568', cursor: 'pointer', padding: '4px', display: 'flex', alignItems: 'center', justifyContent: 'center', borderRadius: '2px', flexShrink: 0, lineHeight: 1 },
  termBody:     { maxHeight: '220px', overflowY: 'auto' as const, padding: '6px 0 4px' },
  termLine:     { display: 'grid', gridTemplateColumns: '10px 34px 20px 1fr', gap: '6px', padding: '1px 10px', fontSize: '10px', fontFamily: 'var(--font-mono)', lineHeight: '1.7', alignItems: 'start' },
  footer:       { padding: '6px 16px', borderTop: '1px solid var(--border)', display: 'flex', justifyContent: 'space-between', fontSize: '9px', color: 'var(--text-soft)', letterSpacing: '1px' },
}
