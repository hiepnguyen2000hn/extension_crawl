import { useState, useEffect, useCallback } from 'react'
import { getAuthHeaders } from '../lib/supabase'

const API_URL = (import.meta.env.VITE_API_URL as string | undefined) ?? 'http://10.1.4.200:3006'

// ── Types ─────────────────────────────────────────────────────────────────────

export interface ProviderConfig {
  // Email
  email_providers:     string[]
  hunter_api_key:      string
  apollo_api_key:      string
  snov_client_id:      string
  snov_client_secret:  string
  // AI
  ai_providers:        string[]
  deepseek_api_key:    string
  openai_api_key:      string
  claude_api_key:      string
  gemini_api_key:      string
  openai_model:        string
  claude_model:        string
  // CRM
  crm_providers:       string[]
  hubspot_api_key:     string
  notion_token:        string
  notion_database_id:  string
}

export const DEFAULT_CONFIG: ProviderConfig = {
  email_providers:    ['hunter', 'apollo', 'snov', 'pattern'],
  hunter_api_key:     '', apollo_api_key: '', snov_client_id: '', snov_client_secret: '',
  ai_providers:       ['deepseek', 'openai', 'claude', 'gemini'],
  deepseek_api_key:   '', openai_api_key: '', claude_api_key: '', gemini_api_key: '',
  openai_model:       '', claude_model:   '',
  crm_providers:      [],
  hubspot_api_key:    '', notion_token: '', notion_database_id: '',
}

type TestStatus = 'idle' | 'testing' | 'ok' | 'error'

// ── Hooks ─────────────────────────────────────────────────────────────────────

export function useProviderConfig() {
  const [config, setConfig] = useState<ProviderConfig>(DEFAULT_CONFIG)

  useEffect(() => {
    chrome.storage.local.get(['providerConfig'], (d) => {
      if (d.providerConfig) setConfig({ ...DEFAULT_CONFIG, ...d.providerConfig as ProviderConfig })
    })
  }, [])

  const save = useCallback((cfg: ProviderConfig) => {
    setConfig(cfg)
    chrome.storage.local.set({ providerConfig: cfg })
  }, [])

  return { config, save }
}

// ── Main component ────────────────────────────────────────────────────────────

interface Props {
  pushLog: (e: { level: 'info'|'error'; source: string; text: string; ts: number }) => void
}

type Section = 'email' | 'ai' | 'crm'

export default function SettingsTab({ pushLog }: Props) {
  const { config, save } = useProviderConfig()
  const [draft,   setDraft]   = useState<ProviderConfig>(DEFAULT_CONFIG)
  const [section, setSection] = useState<Section>('ai')
  const [dirty,   setDirty]   = useState(false)
  const [testStatus, setTestStatus] = useState<Record<string, TestStatus>>({})

  // Sync draft from storage
  useEffect(() => {
    chrome.storage.local.get(['providerConfig'], (d) => {
      const loaded = d.providerConfig ? { ...DEFAULT_CONFIG, ...d.providerConfig as ProviderConfig } : DEFAULT_CONFIG
      setDraft(loaded)
    })
  }, [])

  const set = (key: keyof ProviderConfig, value: unknown) => {
    setDraft(prev => ({ ...prev, [key]: value }))
    setDirty(true)
  }

  const handleSave = () => {
    save(draft)
    setDirty(false)
    pushLog({ level: 'info', source: 'settings', text: '✓ Đã lưu cấu hình providers', ts: Date.now() })
  }

  const testProvider = useCallback(async (providerName: string) => {
    setTestStatus(prev => ({ ...prev, [providerName]: 'testing' }))
    try {
      const authHeaders = await getAuthHeaders()
      const res = await fetch(`${API_URL}/providers/test`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders },
        body: JSON.stringify({ provider: providerName, cfg: draft }),
      })
      const data = await res.json() as { ok: boolean; message: string }
      setTestStatus(prev => ({ ...prev, [providerName]: data.ok ? 'ok' : 'error' }))
      pushLog({
        level: data.ok ? 'info' : 'error',
        source: 'settings',
        text: `[${providerName}] ${data.message}`,
        ts: Date.now(),
      })
    } catch (e: unknown) {
      setTestStatus(prev => ({ ...prev, [providerName]: 'error' }))
      pushLog({ level: 'error', source: 'settings', text: `[${providerName}] ${(e as Error).message}`, ts: Date.now() })
    }
  }, [draft, pushLog])

  const toggleProvider = (key: 'email_providers' | 'ai_providers' | 'crm_providers', name: string) => {
    const current = draft[key] as string[]
    const next = current.includes(name) ? current.filter(p => p !== name) : [...current, name]
    set(key, next)
  }

  const moveProvider = (key: 'email_providers' | 'ai_providers' | 'crm_providers', name: string, dir: -1 | 1) => {
    const arr = [...(draft[key] as string[])]
    const idx = arr.indexOf(name)
    if (idx < 0) return
    const newIdx = idx + dir
    if (newIdx < 0 || newIdx >= arr.length) return
    ;[arr[idx], arr[newIdx]] = [arr[newIdx], arr[idx]]
    set(key, arr)
  }

  return (
    <div style={s.pane}>
      {/* Section tabs */}
      <div style={s.segmented}>
        {(['ai', 'email', 'crm'] as Section[]).map(sec => (
          <button key={sec} style={{ ...s.segBtn, ...(section === sec ? s.segBtnActive : {}) }}
            onClick={() => setSection(sec)}>
            {sec === 'ai' ? 'AI Model' : sec === 'email' ? 'Email Finder' : 'CRM Sync'}
          </button>
        ))}
      </div>

      {/* ── AI Providers ── */}
      {section === 'ai' && (
        <div style={s.section}>
          <div style={s.hint}>Thứ tự ưu tiên: provider đầu tiên được thử trước. Failover tự động khi lỗi.</div>
          <ProviderList
            providers={[
              { name: 'deepseek', label: 'DeepSeek',   color: '#4f7cff', fields: [
                { key: 'deepseek_api_key', label: 'API Key', placeholder: 'sk-...' },
              ]},
              { name: 'openai', label: 'OpenAI',       color: '#10a37f', fields: [
                { key: 'openai_api_key', label: 'API Key', placeholder: 'sk-...' },
                { key: 'openai_model',   label: 'Model',   placeholder: 'gpt-4o-mini' },
              ]},
              { name: 'claude', label: 'Claude',       color: '#da7756', fields: [
                { key: 'claude_api_key', label: 'API Key', placeholder: 'sk-ant-...' },
                { key: 'claude_model',   label: 'Model',   placeholder: 'claude-haiku-4-5-20251001' },
              ]},
              { name: 'gemini', label: 'Gemini',       color: '#4285f4', fields: [
                { key: 'gemini_api_key', label: 'API Key', placeholder: 'AIza...' },
              ]},
            ]}
            orderKey="ai_providers"
            order={draft.ai_providers}
            draft={draft}
            testStatus={testStatus}
            onSet={set}
            onToggle={name => toggleProvider('ai_providers', name)}
            onMove={(name, dir) => moveProvider('ai_providers', name, dir)}
            onTest={testProvider}
          />
        </div>
      )}

      {/* ── Email Providers ── */}
      {section === 'email' && (
        <div style={s.section}>
          <div style={s.hint}>Waterfall: thử từng provider theo thứ tự cho đến khi tìm được email.</div>
          <ProviderList
            providers={[
              { name: 'hunter', label: 'Hunter.io',  color: '#ff6b35', fields: [
                { key: 'hunter_api_key', label: 'API Key', placeholder: 'hunter-api-key...' },
              ]},
              { name: 'apollo', label: 'Apollo.io',  color: '#4f7cff', fields: [
                { key: 'apollo_api_key', label: 'API Key', placeholder: 'apollo-api-key...' },
              ]},
              { name: 'snov', label: 'Snov.io',      color: '#00b894', fields: [
                { key: 'snov_client_id',     label: 'Client ID',     placeholder: 'snov-client-id' },
                { key: 'snov_client_secret', label: 'Client Secret', placeholder: 'snov-client-secret' },
              ]},
              { name: 'pattern', label: 'Pattern (no key)', color: '#6b7280', fields: [] },
            ]}
            orderKey="email_providers"
            order={draft.email_providers}
            draft={draft}
            testStatus={testStatus}
            onSet={set}
            onToggle={name => toggleProvider('email_providers', name)}
            onMove={(name, dir) => moveProvider('email_providers', name, dir)}
            onTest={testProvider}
          />
        </div>
      )}

      {/* ── CRM Providers ── */}
      {section === 'crm' && (
        <div style={s.section}>
          <div style={s.hint}>Sync leads tới CRM. Bật provider nào thì data được push tới đó.</div>
          <ProviderList
            providers={[
              { name: 'hubspot', label: 'HubSpot', color: '#ff7a59', fields: [
                { key: 'hubspot_api_key', label: 'Private App Token', placeholder: 'pat-...' },
              ]},
              { name: 'notion', label: 'Notion', color: '#e2e8f0', fields: [
                { key: 'notion_token',       label: 'Integration Token', placeholder: 'secret_...' },
                { key: 'notion_database_id', label: 'Database ID',        placeholder: '32-char UUID' },
              ]},
            ]}
            orderKey="crm_providers"
            order={draft.crm_providers}
            draft={draft}
            testStatus={testStatus}
            onSet={set}
            onToggle={name => toggleProvider('crm_providers', name)}
            onMove={(name, dir) => moveProvider('crm_providers', name, dir)}
            onTest={testProvider}
          />
        </div>
      )}

      {/* Save bar */}
      <button
        style={{ ...s.saveBtn, opacity: dirty ? 1 : 0.5, cursor: dirty ? 'pointer' : 'default' }}
        onClick={dirty ? handleSave : undefined}
        disabled={!dirty}
      >
        {dirty ? 'LƯU CẤU HÌNH ●' : 'ĐÃ LƯU ✓'}
      </button>
    </div>
  )
}

// ── ProviderList sub-component ────────────────────────────────────────────────

interface ProviderDef {
  name:   string
  label:  string
  color:  string
  fields: Array<{ key: keyof ProviderConfig; label: string; placeholder?: string }>
}

function ProviderList({ providers, orderKey, order, draft, testStatus, onSet, onToggle, onMove, onTest }: {
  providers:  ProviderDef[]
  orderKey:   'email_providers' | 'ai_providers' | 'crm_providers'
  order:      string[]
  draft:      ProviderConfig
  testStatus: Record<string, TestStatus>
  onSet:      (key: keyof ProviderConfig, value: unknown) => void
  onToggle:   (name: string) => void
  onMove:     (name: string, dir: -1 | 1) => void
  onTest:     (name: string) => void
}) {
  // Sort providers by current order
  const sorted = [...providers].sort((a, b) => {
    const ia = order.indexOf(a.name)
    const ib = order.indexOf(b.name)
    if (ia === -1 && ib === -1) return 0
    if (ia === -1) return 1
    if (ib === -1) return -1
    return ia - ib
  })

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {sorted.map((p, idx) => {
        const enabled  = order.includes(p.name)
        const priority = order.indexOf(p.name) + 1
        const tStatus  = testStatus[p.name] ?? 'idle'

        return (
          <div key={p.name} style={{
            border: `1px solid ${enabled ? p.color + '60' : 'var(--border)'}`,
            borderRadius: 4, background: enabled ? `${p.color}08` : 'var(--bg2)',
            transition: 'all .15s',
          }}>
            {/* Header row */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 10px' }}>
              {/* Priority badge */}
              <span style={{
                fontSize: 9, minWidth: 16, height: 16, borderRadius: '50%',
                background: enabled ? p.color : 'var(--border)',
                color: '#000', display: 'flex', alignItems: 'center', justifyContent: 'center',
                fontWeight: 700, flexShrink: 0,
              }}>{enabled ? priority : '–'}</span>

              {/* Toggle + label */}
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, flex: 1, cursor: 'pointer' }}>
                <input type="checkbox" checked={enabled} onChange={() => onToggle(p.name)}
                  style={{ accentColor: p.color }} />
                <span style={{ fontSize: 12, fontWeight: 700, color: enabled ? p.color : 'var(--dim)', fontFamily: 'var(--font-mono)' }}>
                  {p.label}
                </span>
              </label>

              {/* Status dot */}
              <StatusDot status={tStatus} />

              {/* Test button */}
              <button style={s.testBtn} onClick={() => onTest(p.name)} disabled={tStatus === 'testing'}>
                {tStatus === 'testing' ? '…' : 'TEST'}
              </button>

              {/* Move up/down */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
                <button style={s.arrowBtn} onClick={() => onMove(p.name, -1)} disabled={!enabled || idx === 0}>▲</button>
                <button style={s.arrowBtn} onClick={() => onMove(p.name, 1)}  disabled={!enabled || idx === sorted.filter(x => order.includes(x.name)).length - 1}>▼</button>
              </div>
            </div>

            {/* Fields */}
            {enabled && p.fields.length > 0 && (
              <div style={{ padding: '0 10px 10px', display: 'flex', flexDirection: 'column', gap: 5 }}>
                {p.fields.map(f => (
                  <div key={f.key} style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                    <span style={s.label}>{f.label}</span>
                    <input
                      style={s.input}
                      type="password"
                      autoComplete="off"
                      placeholder={f.placeholder}
                      value={draft[f.key] as string || ''}
                      onChange={e => onSet(f.key, e.target.value)}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        )
      })}
    </div>
  )
}

// ── StatusDot ─────────────────────────────────────────────────────────────────
function StatusDot({ status }: { status: TestStatus }) {
  const color = status === 'ok' ? '#10b981' : status === 'error' ? '#ef4444' : status === 'testing' ? '#f59e0b' : '#4a5568'
  return (
    <div style={{
      width: 7, height: 7, borderRadius: '50%', background: color, flexShrink: 0,
      boxShadow: status === 'testing' ? `0 0 6px ${color}` : 'none',
      transition: 'all .3s',
    }} />
  )
}

// ── Styles ────────────────────────────────────────────────────────────────────
const s = {
  pane:       { display: 'flex', flexDirection: 'column' as const, gap: 10, padding: '14px 16px' },
  section:    { display: 'flex', flexDirection: 'column' as const, gap: 8 },
  segmented:  { display: 'flex', border: '1px solid var(--border)', borderRadius: 2, overflow: 'hidden' },
  segBtn:     { flex: 1, padding: '7px', border: 'none', background: 'transparent', color: 'var(--dim)', fontFamily: 'var(--font-mono)', fontSize: '9px', letterSpacing: '1px', cursor: 'pointer' },
  segBtnActive:{ background: 'var(--accent3)20', color: 'var(--accent3)' },
  hint:       { fontSize: 9, color: 'var(--dim)', lineHeight: 1.6, letterSpacing: '0.3px' },
  label:      { fontSize: 9, color: 'var(--text-soft)', letterSpacing: '1px' },
  input:      { width: '100%', padding: '5px 8px', background: 'var(--bg)', border: '1px solid var(--border)', borderRadius: 2, color: 'var(--text)', fontFamily: 'var(--font-mono)', fontSize: 10, outline: 'none', boxSizing: 'border-box' as const },
  testBtn:    { padding: '2px 7px', border: '1px solid var(--border)', borderRadius: 2, background: 'transparent', color: 'var(--text-soft)', fontFamily: 'var(--font-mono)', fontSize: 9, cursor: 'pointer', flexShrink: 0, letterSpacing: '0.5px' },
  arrowBtn:   { padding: '0 3px', border: 'none', background: 'transparent', color: 'var(--dim)', cursor: 'pointer', fontSize: 8, lineHeight: 1.2, display: 'block' },
  saveBtn:    { width: '100%', padding: '10px', border: '1.5px solid var(--accent)', borderRadius: 2, background: 'var(--accent)18', color: 'var(--accent)', fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: 11, letterSpacing: '1.5px', cursor: 'pointer', transition: 'all .15s' },
}
