import { useState, useCallback, useRef } from 'react'
import { getAuthHeaders } from '../lib/supabase'
import type { ProviderConfig } from './SettingsTab'

const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://10.1.4.200:3006'

type SalesMode = 'email' | 'icp' | 'pipeline'
type RunStatus = 'idle' | 'running' | 'done' | 'error'

const STATUS_OPTIONS = ['cold', 'contacted', 'replied', 'meeting', 'proposal', 'closed_won', 'closed_lost', 'nurturing']
const STATUS_COLOR: Record<string, string> = {
  cold:        '#4a5568',
  contacted:   '#3b82f6',
  replied:     '#8b5cf6',
  meeting:     '#f59e0b',
  proposal:    '#f97316',
  closed_won:  '#10b981',
  closed_lost: '#ef4444',
  nurturing:   '#6b7280',
}
const TIER_COLOR: Record<string, string> = { A: '#3bf0a0', B: '#3b82f6', C: '#f59e0b', D: '#4a5568' }

interface Lead {
  index: number; name: string; company: string; title: string
  status: string; icp_score: string | number; icp_tier: string; note: string; email: string
}

interface Props {
  sheetId:        string
  sheetGid:       string
  rowLimit:       string
  providerConfig: ProviderConfig
  pushLog: (entry: { level: 'info' | 'error'; source: string; text: string; ts: number }) => void
}

// ── SSE runner helper ─────────────────────────────────────────────────────────
async function runSSE(
  endpoint: string,
  body: object,
  onLine: (line: string) => void,
  signal: AbortSignal,
): Promise<boolean> {
  const authHeaders = await getAuthHeaders()
  const res = await fetch(`${API_URL}/${endpoint}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders },
    body: JSON.stringify(body),
    signal,
  })
  if (!res.body) return false
  const reader  = res.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      for (const line of part.split('\n')) {
        if (!line.startsWith('data: ')) continue
        const text = line.slice(6).trim()
        if (text.startsWith('__EXIT__:')) return text === '__EXIT__:0'
        if (text) onLine(text)
      }
    }
  }
  return true
}

export default function SalesTab({ sheetId, sheetGid, rowLimit, providerConfig, pushLog }: Props) {
  const [mode, setMode] = useState<SalesMode>('pipeline')

  // ── Email finder state ────────────────────────────────────────────────────
  const [emailStatus, setEmailStatus] = useState<RunStatus>('idle')
  const [colName,   setColName]   = useState('fullName')
  const [colDomain, setColDomain] = useState('domain')
  const emailAbort = useRef<AbortController | null>(null)

  // ── ICP scorer state ──────────────────────────────────────────────────────
  const [icpStatus, setIcpStatus] = useState<RunStatus>('idle')
  const [icpRegen,  setIcpRegen]  = useState(false)
  const icpAbort = useRef<AbortController | null>(null)

  // ── Pipeline state ────────────────────────────────────────────────────────
  const [pipelineStatus, setPipelineStatus] = useState<RunStatus>('idle')
  const [leads,          setLeads]          = useState<Lead[]>([])
  const [summary,        setSummary]        = useState<Record<string, number>>({})
  const [filter,         setFilter]         = useState<string>('all')
  const [pendingUpdates, setPendingUpdates] = useState<Record<number, string>>({})
  const [saving,         setSaving]         = useState(false)

  // ── Helpers ───────────────────────────────────────────────────────────────
  const log = useCallback((text: string, level: 'info' | 'error' = 'info') => {
    pushLog({ level, source: 'sales', text, ts: Date.now() })
  }, [pushLog])

  const basePayload = { spreadsheet_id: sheetId, gid: sheetGid ? Number(sheetGid) : null }

  // ── Email Finder ──────────────────────────────────────────────────────────
  const handleFindEmails = useCallback(async () => {
    if (!sheetId) return
    emailAbort.current = new AbortController()
    setEmailStatus('running')
    log('▶ Email Finder — đang tìm…')
    try {
      const ok = await runSSE(
        'find-email/v2',
        { ...basePayload, limit: rowLimit ? Number(rowLimit) : null, col_name: colName, col_domain: colDomain, provider_config: providerConfig },
        (line) => log(line),
        emailAbort.current.signal,
      )
      setEmailStatus(ok ? 'done' : 'error')
      log(ok ? '✓ Hoàn tất tìm email' : '✗ Có lỗi khi tìm email', ok ? 'info' : 'error')
    } catch (e: unknown) {
      if ((e as Error).name !== 'AbortError') setEmailStatus('error')
    }
  }, [sheetId, sheetGid, rowLimit, colName, colDomain, log])

  // ── ICP Scorer ────────────────────────────────────────────────────────────
  const handleScoreLeads = useCallback(async () => {
    if (!sheetId) return
    icpAbort.current = new AbortController()
    setIcpStatus('running')
    log('▶ ICP Scorer — AI đang chấm điểm…')
    try {
      const ok = await runSSE(
        'score-leads',
        { ...basePayload, limit: rowLimit ? Number(rowLimit) : null, regen: icpRegen, provider_config: providerConfig },
        (line) => log(line),
        icpAbort.current.signal,
      )
      setIcpStatus(ok ? 'done' : 'error')
      log(ok ? '✓ Hoàn tất chấm điểm ICP' : '✗ Có lỗi', ok ? 'info' : 'error')
    } catch (e: unknown) {
      if ((e as Error).name !== 'AbortError') setIcpStatus('error')
    }
  }, [sheetId, sheetGid, rowLimit, icpRegen, log])

  // ── Pipeline ──────────────────────────────────────────────────────────────
  const handleLoadPipeline = useCallback(async () => {
    if (!sheetId) return
    setPipelineStatus('running')
    log('▶ Đọc pipeline…')
    try {
      const authHeaders = await getAuthHeaders()
      const res = await fetch(`${API_URL}/lead-status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify(basePayload),
      })
      const data = await res.json() as { ok: boolean; leads: Lead[]; summary: Record<string, number>; error?: string }
      if (!data.ok) throw new Error(data.error ?? 'unknown')
      setLeads(data.leads)
      setSummary(data.summary)
      setPendingUpdates({})
      setPipelineStatus('done')
      log(`✓ Tải xong ${data.leads.length} leads`)
    } catch (e: unknown) {
      setPipelineStatus('error')
      log(`✗ ${(e as Error).message}`, 'error')
    }
  }, [sheetId, sheetGid, log])

  const handleSaveStatuses = useCallback(async () => {
    if (!Object.keys(pendingUpdates).length) return
    setSaving(true)
    try {
      const authHeaders = await getAuthHeaders()
      const updates = Object.entries(pendingUpdates).map(([idx, status]) => ({
        index: Number(idx), status,
      }))
      const res = await fetch(`${API_URL}/lead-status/update`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ ...basePayload, updates }),
      })
      const data = await res.json() as { ok: boolean; updated?: number; error?: string }
      if (data.ok) {
        log(`✓ Đã lưu ${data.updated} trạng thái vào sheet`)
        // Cập nhật local state
        setLeads(prev => prev.map(l => ({
          ...l,
          status: pendingUpdates[l.index] ?? l.status,
        })))
        setPendingUpdates({})
      } else {
        log(`✗ ${data.error}`, 'error')
      }
    } catch (e: unknown) {
      log(`✗ ${(e as Error).message}`, 'error')
    } finally {
      setSaving(false)
    }
  }, [pendingUpdates, sheetId, sheetGid, log])

  const filteredLeads = filter === 'all' ? leads : leads.filter(l => (l.status || 'cold') === filter)

  // ── Render ────────────────────────────────────────────────────────────────
  return (
    <div style={s.pane}>
      {/* Mode tabs */}
      <div style={s.segmented}>
        {(['pipeline', 'email', 'icp'] as SalesMode[]).map(m => (
          <button key={m} style={{ ...s.segBtn, ...(mode === m ? s.segBtnActive : {}) }} onClick={() => setMode(m)}>
            {m === 'pipeline' ? 'Pipeline' : m === 'email' ? 'Email Finder' : 'ICP Score'}
          </button>
        ))}
      </div>

      {!sheetId && (
        <div style={{ fontSize: '10px', color: 'var(--warn)', textAlign: 'center', padding: '8px 0' }}>
          ⚠ Chưa chọn Google Sheet (tab SHEET)
        </div>
      )}

      {/* ── Email Finder ── */}
      {mode === 'email' && (
        <div style={s.section}>
          <div style={s.fieldRow}>
            <div style={s.fieldGroup}>
              <span style={s.label}>CỘT TÊN</span>
              <input style={s.input} value={colName} onChange={e => setColName(e.target.value)} />
            </div>
            <div style={s.fieldGroup}>
              <span style={s.label}>CỘT DOMAIN</span>
              <input style={s.input} value={colDomain} onChange={e => setColDomain(e.target.value)} placeholder="domain" />
            </div>
          </div>
          <div style={{ fontSize: '9px', color: 'var(--dim)', lineHeight: 1.6 }}>
            Cột domain: website công ty (vd: <em>acme.com</em>). Kết quả ghi vào cột <em>Email_Found</em>, <em>Email_Confidence</em>.
          </div>
          <ActionButton
            label="TÌM EMAIL" status={emailStatus}
            disabled={!sheetId} loading={emailStatus === 'running'}
            onClick={handleFindEmails}
            onCancel={() => emailAbort.current?.abort()}
            color="var(--accent)"
          />
        </div>
      )}

      {/* ── ICP Scorer ── */}
      {mode === 'icp' && (
        <div style={s.section}>
          <div style={{ fontSize: '9px', color: 'var(--dim)', lineHeight: 1.7 }}>
            AI chấm điểm từng lead 0-100 dựa trên chức vụ, ngành, quy mô công ty, bài viết LinkedIn.
            Kết quả ghi vào cột <em>ICP_Score</em>, <em>ICP_Tier</em>, <em>ICP_Reason</em>, <em>ICP_Approach</em>.
          </div>
          <label style={{ ...s.label, display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
            <input type="checkbox" checked={icpRegen} onChange={e => setIcpRegen(e.target.checked)} />
            Re-score leads đã có điểm
          </label>
          <div style={s.tierLegend}>
            {['A', 'B', 'C', 'D'].map(t => (
              <span key={t} style={{ ...s.tierBadge, borderColor: TIER_COLOR[t], color: TIER_COLOR[t] }}>
                Tier {t}
              </span>
            ))}
          </div>
          <ActionButton
            label="CHẤM ĐIỂM ICP" status={icpStatus}
            disabled={!sheetId} loading={icpStatus === 'running'}
            onClick={handleScoreLeads}
            onCancel={() => icpAbort.current?.abort()}
            color="var(--accent2)"
          />
        </div>
      )}

      {/* ── Pipeline ── */}
      {mode === 'pipeline' && (
        <div style={s.section}>
          {/* Summary badges */}
          {Object.keys(summary).length > 0 && (
            <div style={s.summaryRow}>
              <button
                style={{ ...s.statusBadge, borderColor: filter === 'all' ? 'var(--text)' : 'var(--border)', color: filter === 'all' ? 'var(--text)' : 'var(--dim)' }}
                onClick={() => setFilter('all')}
              >
                ALL {leads.length}
              </button>
              {STATUS_OPTIONS.filter(s => summary[s]).map(st => (
                <button
                  key={st}
                  style={{ ...s.statusBadge, borderColor: filter === st ? STATUS_COLOR[st] : 'var(--border)', color: filter === st ? STATUS_COLOR[st] : 'var(--dim)' }}
                  onClick={() => setFilter(st)}
                >
                  {st.replace('_', ' ')} {summary[st]}
                </button>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', gap: 6 }}>
            <ActionButton
              label="TẢI PIPELINE" status={pipelineStatus}
              disabled={!sheetId} loading={pipelineStatus === 'running'}
              onClick={handleLoadPipeline}
              color="var(--accent3)" flex
            />
            {Object.keys(pendingUpdates).length > 0 && (
              <button
                style={{ ...s.saveBtn, opacity: saving ? 0.6 : 1 }}
                onClick={handleSaveStatuses}
                disabled={saving}
              >
                {saving ? '...' : `LƯU (${Object.keys(pendingUpdates).length})`}
              </button>
            )}
          </div>

          {/* Lead list */}
          {filteredLeads.length > 0 && (
            <div style={s.leadList}>
              {filteredLeads.map(lead => {
                const currentStatus = pendingUpdates[lead.index] ?? lead.status ?? 'cold'
                const isDirty = pendingUpdates[lead.index] !== undefined
                return (
                  <div key={lead.index} style={{ ...s.leadRow, borderLeftColor: STATUS_COLOR[currentStatus] ?? '#4a5568' }}>
                    <div style={s.leadMain}>
                      <div style={s.leadName}>
                        {lead.name}
                        {lead.icp_tier && (
                          <span style={{ ...s.tierBadge, borderColor: TIER_COLOR[lead.icp_tier] ?? '#4a5568', color: TIER_COLOR[lead.icp_tier] ?? '#4a5568', marginLeft: 5 }}>
                            {lead.icp_tier} {lead.icp_score}
                          </span>
                        )}
                        {isDirty && <span style={{ color: 'var(--warn)', fontSize: '8px', marginLeft: 4 }}>●</span>}
                      </div>
                      <div style={s.leadSub}>{[lead.title, lead.company].filter(Boolean).join(' · ')}</div>
                      {lead.email && <div style={{ ...s.leadSub, color: 'var(--accent3)' }}>{lead.email}</div>}
                    </div>
                    <select
                      style={{ ...s.statusSelect, color: STATUS_COLOR[currentStatus] ?? '#4a5568' }}
                      value={currentStatus}
                      onChange={e => setPendingUpdates(prev => ({ ...prev, [lead.index]: e.target.value }))}
                    >
                      {STATUS_OPTIONS.map(o => (
                        <option key={o} value={o}>{o.replace('_', ' ')}</option>
                      ))}
                    </select>
                  </div>
                )
              })}
            </div>
          )}

          {pipelineStatus === 'done' && filteredLeads.length === 0 && (
            <div style={{ fontSize: '10px', color: 'var(--dim)', textAlign: 'center', padding: '10px 0' }}>
              Không có lead nào trong filter này
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// ── ActionButton ──────────────────────────────────────────────────────────────
function ActionButton({ label, status, disabled, loading, onClick, onCancel, color, flex }: {
  label: string; status: RunStatus; disabled: boolean; loading: boolean
  onClick: () => void; onCancel?: () => void; color: string; flex?: boolean
}) {
  const cancelable = loading && !!onCancel
  return (
    <button
      style={{
        padding: '10px', border: `1.5px solid ${status === 'error' ? 'var(--danger)' : color}`,
        borderRadius: '2px', background: 'transparent',
        color: status === 'error' ? 'var(--danger)' : color,
        fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '11px', letterSpacing: '1.5px',
        cursor: disabled ? 'not-allowed' : 'pointer',
        opacity: disabled && !loading ? 0.45 : 1,
        width: flex ? undefined : '100%',
        flex: flex ? 1 : undefined,
      }}
      onClick={cancelable ? onCancel : onClick}
      disabled={!cancelable && (loading || disabled)}
    >
      {cancelable ? 'HỦY' : status === 'done' ? label + ' ✓' : loading ? label + '…' : label}
    </button>
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────
const s = {
  pane:       { display: 'flex', flexDirection: 'column' as const, gap: '10px', padding: '14px 16px' },
  section:    { display: 'flex', flexDirection: 'column' as const, gap: '8px' },
  segmented:  { display: 'flex', border: '1px solid var(--border)', borderRadius: '2px', overflow: 'hidden' },
  segBtn:     { flex: 1, padding: '7px', border: 'none', background: 'transparent', color: 'var(--dim)', fontFamily: 'var(--font-mono)', fontSize: '9px', letterSpacing: '1px', cursor: 'pointer' },
  segBtnActive:{ background: 'var(--accent3)20', color: 'var(--accent3)' },
  fieldRow:   { display: 'flex', gap: '8px' },
  fieldGroup: { display: 'flex', flexDirection: 'column' as const, gap: '4px', flex: 1 },
  label:      { fontSize: '9px', color: 'var(--text-soft)', letterSpacing: '1.5px' },
  input:      { width: '100%', padding: '6px 8px', background: 'var(--bg2)', border: '1px solid var(--border)', borderRadius: '2px', color: 'var(--text)', fontFamily: 'var(--font-mono)', fontSize: '10px', outline: 'none', boxSizing: 'border-box' as const },
  summaryRow: { display: 'flex', flexWrap: 'wrap' as const, gap: '4px' },
  statusBadge:{ padding: '3px 7px', border: '1px solid', borderRadius: '2px', fontSize: '9px', fontFamily: 'var(--font-mono)', letterSpacing: '0.5px', cursor: 'pointer', background: 'transparent' },
  leadList:   { display: 'flex', flexDirection: 'column' as const, gap: '4px', maxHeight: '300px', overflowY: 'auto' as const },
  leadRow:    { display: 'flex', alignItems: 'center', gap: '8px', padding: '7px 8px', background: 'var(--bg2)', borderRadius: '2px', borderLeft: '3px solid', minHeight: '42px' },
  leadMain:   { flex: 1, minWidth: 0 },
  leadName:   { fontSize: '11px', color: 'var(--text)', fontWeight: 600, display: 'flex', alignItems: 'center', overflow: 'hidden' },
  leadSub:    { fontSize: '9px', color: 'var(--dim)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' as const, marginTop: '1px' },
  tierBadge:  { fontSize: '8px', padding: '1px 4px', border: '1px solid', borderRadius: '2px', fontFamily: 'var(--font-mono)', flexShrink: 0 },
  tierLegend: { display: 'flex', gap: '6px' },
  statusSelect:{ fontSize: '9px', fontFamily: 'var(--font-mono)', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: '2px', padding: '3px 4px', flexShrink: 0, outline: 'none', cursor: 'pointer' },
  saveBtn:    { padding: '10px 14px', border: '1.5px solid var(--accent)', borderRadius: '2px', background: 'var(--accent)20', color: 'var(--accent)', fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: '10px', letterSpacing: '1px', cursor: 'pointer' },
}
