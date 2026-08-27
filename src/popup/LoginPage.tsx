import { useState } from 'react'
import { supabase } from '../lib/supabase'

type Step = 'idle' | 'otp'

interface Props {
  onLogin: () => void
}

// ── Google SSO via chrome.identity.launchWebAuthFlow ─────────────────────────
async function signInWithGoogle(): Promise<string | null> {
  // Supabase tạo URL OAuth + skipBrowserRedirect để không tự mở tab
  const redirectTo = chrome.identity.getRedirectURL()          // e.g. https://<id>.chromiumapp.org/
  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: 'google',
    options: { redirectTo, skipBrowserRedirect: true },
  })
  if (error || !data.url) return error?.message ?? 'Không lấy được auth URL'

  // Mở cửa sổ Google login trong popup của Chrome
  return new Promise((resolve) => {
    chrome.identity.launchWebAuthFlow(
      { url: data.url, interactive: true },
      async (responseUrl) => {
        if (chrome.runtime.lastError || !responseUrl) {
          resolve(chrome.runtime.lastError?.message ?? 'Đăng nhập bị hủy')
          return
        }

        // Supabase trả token trong URL hash: #access_token=...&refresh_token=...
        const url = new URL(responseUrl)
        const hash = new URLSearchParams(
          url.hash ? url.hash.slice(1) : url.search.slice(1)
        )
        const access_token  = hash.get('access_token')
        const refresh_token = hash.get('refresh_token')

        if (!access_token || !refresh_token) {
          resolve('Không nhận được token từ Google')
          return
        }

        const { error: sessErr } = await supabase.auth.setSession({ access_token, refresh_token })
        resolve(sessErr ? sessErr.message : null)
      }
    )
  })
}

// ── Component ─────────────────────────────────────────────────────────────────
export default function LoginPage({ onLogin }: Props) {
  const [step,      setStep]      = useState<Step>('idle')
  const [email,     setEmail]     = useState('')
  const [otp,       setOtp]       = useState('')
  const [loading,   setLoading]   = useState(false)
  const [googleBusy,setGoogleBusy]= useState(false)
  const [error,     setError]     = useState('')
  const [info,      setInfo]      = useState('')

  // ── Google SSO ──────────────────────────────────────────────────────────────
  const handleGoogle = async () => {
    setGoogleBusy(true); setError('')
    const err = await signInWithGoogle()
    setGoogleBusy(false)
    if (err) { setError(err); return }
    onLogin()
  }

  // ── OTP email ───────────────────────────────────────────────────────────────
  const handleSendOtp = async () => {
    const mail = email.trim().toLowerCase()
    if (!mail) return
    setLoading(true); setError(''); setInfo('')
    const { error: err } = await supabase.auth.signInWithOtp({
      email: mail,
      options: { shouldCreateUser: true },
    })
    setLoading(false)
    if (err) { setError(err.message); return }
    setInfo(`OTP đã gửi tới ${mail}`)
    setStep('otp')
  }

  const handleVerifyOtp = async () => {
    const mail = email.trim().toLowerCase()
    const code = otp.trim()
    if (!mail || !code) return
    setLoading(true); setError('')
    const { error: err } = await supabase.auth.verifyOtp({
      email: mail, token: code, type: 'email',
    })
    setLoading(false)
    if (err) { setError(err.message); return }
    onLogin()
  }

  return (
    <div style={{
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      height: '100vh', background: 'var(--bg)',
      position: 'relative', overflow: 'hidden',
    }}>
      {/* scanlines */}
      <div style={{
        position: 'absolute', inset: 0, pointerEvents: 'none',
        backgroundImage: 'repeating-linear-gradient(0deg,transparent,transparent 2px,rgba(0,0,0,.06) 2px,rgba(0,0,0,.06) 4px)',
      }} />
      {/* ambient glow */}
      <div style={{
        position: 'absolute', width: 240, height: 240, borderRadius: '50%',
        background: 'radial-gradient(circle,#a78bfa14 0%,transparent 70%)',
        top: '5%', left: '50%', transform: 'translateX(-50%)', pointerEvents: 'none',
      }} />

      <div style={{
        display: 'flex', flexDirection: 'column', gap: 14,
        width: 300, padding: '28px 22px',
        background: 'var(--bg2)', border: '1px solid var(--border)',
        borderRadius: 14,
        boxShadow: '0 24px 60px rgba(0,0,0,.5),0 0 0 1px rgba(255,255,255,.04)',
        position: 'relative', zIndex: 1,
        animation: 'fadeInUp .3s cubic-bezier(.4,0,.2,1)',
      }}>

        {/* Branding */}
        <div style={{ textAlign: 'center', marginBottom: 2 }}>
          <div style={{
            fontFamily: 'var(--font-head)', fontWeight: 800, fontSize: 30,
            color: '#f5a623', letterSpacing: '-1px', lineHeight: 1,
            textShadow: '0 0 24px rgba(245,166,35,.65)',
          }}>SN</div>
          <div style={{
            fontFamily: 'var(--font-head)', fontWeight: 700, fontSize: 13,
            color: 'var(--text)', letterSpacing: '3px', marginTop: 4,
          }}>SUNIE</div>
          <div style={{
            fontFamily: 'var(--font-mono)', fontSize: 9,
            color: 'var(--text-soft)', letterSpacing: '1px', marginTop: 6,
          }}>
            {step === 'otp' ? `Nhập mã gửi tới ${email}` : 'Đăng nhập để tiếp tục'}
          </div>
        </div>

        <div style={{ height: 1, background: 'var(--border)' }} />

        {step === 'idle' && (
          <>
            {/* ── Google SSO button (primary) ── */}
            <button
              onClick={handleGoogle}
              disabled={googleBusy}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 10,
                width: '100%', padding: '11px 12px',
                background: googleBusy ? 'var(--bg)' : '#fff',
                border: '1px solid #e0e0e0',
                borderRadius: 8,
                cursor: googleBusy ? 'not-allowed' : 'pointer',
                fontFamily: 'var(--font-mono)', fontWeight: 700,
                fontSize: 10, letterSpacing: '1px', color: '#3c4043',
                transition: 'all .2s ease',
                opacity: googleBusy ? 0.7 : 1,
              }}
            >
              {googleBusy ? (
                <SpinnerDark />
              ) : (
                <GoogleIcon />
              )}
              {googleBusy ? 'Đang mở Google…' : 'ĐĂNG NHẬP VỚI GOOGLE'}
            </button>

            {/* ── Divider ── */}
            <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
              <div style={{ flex: 1, height: 1, background: 'var(--border)' }} />
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 8, color: 'var(--dim)', letterSpacing: '1px' }}>HOẶC</span>
              <div style={{ flex: 1, height: 1, background: 'var(--border)' }} />
            </div>

            {/* ── Email OTP (fallback) ── */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9, color: 'var(--text-soft)', letterSpacing: '1.5px' }}>EMAIL</span>
              <input
                style={inputSt}
                type="email"
                placeholder="you@company.com"
                value={email}
                onChange={e => setEmail(e.target.value)}
                onKeyDown={e => e.key === 'Enter' && !loading && handleSendOtp()}
              />
            </div>
            <button
              onClick={handleSendOtp}
              disabled={loading || !email.trim()}
              style={ghostBtnSt(loading || !email.trim())}
            >
              {loading ? <Spinner /> : 'GỬI MÃ OTP'}
            </button>
          </>
        )}

        {step === 'otp' && (
          <>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 5 }}>
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: 9, color: 'var(--text-soft)', letterSpacing: '1.5px' }}>MÃ OTP (6 chữ số)</span>
              <input
                style={{ ...inputSt, letterSpacing: '8px', fontSize: 18, textAlign: 'center' }}
                type="text"
                inputMode="numeric"
                maxLength={6}
                placeholder="——————"
                value={otp}
                onChange={e => setOtp(e.target.value.replace(/\D/g, ''))}
                onKeyDown={e => e.key === 'Enter' && !loading && otp.length >= 6 && handleVerifyOtp()}
                autoFocus
              />
            </div>

            {/* progress dots */}
            <div style={{ display: 'flex', justifyContent: 'center', gap: 7 }}>
              {Array.from({ length: 6 }).map((_, i) => (
                <div key={i} style={{
                  width: 7, height: 7, borderRadius: '50%',
                  background: i < otp.length ? 'var(--accent3)' : 'var(--border)',
                  transition: 'background .15s ease, box-shadow .15s ease',
                  boxShadow: i < otp.length ? '0 0 7px var(--accent3)' : 'none',
                }} />
              ))}
            </div>

            <button
              onClick={handleVerifyOtp}
              disabled={loading || otp.length < 6}
              style={primaryBtnSt(loading || otp.length < 6)}
            >
              {loading ? <Spinner /> : 'XÁC MINH & ĐĂNG NHẬP →'}
            </button>
            <button
              onClick={() => { setStep('idle'); setOtp(''); setError(''); setInfo('') }}
              style={{ background:'none', border:'none', color:'var(--dim)', fontFamily:'var(--font-mono)', fontSize:9, cursor:'pointer', letterSpacing:'1px', textAlign:'center', padding:'2px 0' }}
            >
              ← Quay lại
            </button>
          </>
        )}

        {info && <InfoBox text={info} color="var(--accent)" bg="rgba(59,240,160,.08)" border="rgba(59,240,160,.2)" />}
        {error && <InfoBox text={error} color="var(--danger)" bg="rgba(255,77,109,.08)" border="rgba(255,77,109,.2)" />}

        {/* Redirect URL hint (dev helper) */}
        {step === 'idle' && (
          <div style={{ fontFamily:'var(--font-mono)', fontSize:8, color:'var(--dim)', textAlign:'center', marginTop:-4 }}>
            Redirect: {chrome.identity.getRedirectURL().slice(0, 40)}…
          </div>
        )}
      </div>

      <style>{`
        @keyframes fadeInUp { from{opacity:0;transform:translateY(10px)} to{opacity:1;transform:translateY(0)} }
        @keyframes spin { to{transform:rotate(360deg)} }
      `}</style>
    </div>
  )
}

// ── Helpers ───────────────────────────────────────────────────────────────────
function InfoBox({ text, color, bg, border }: { text:string; color:string; bg:string; border:string }) {
  return (
    <div style={{ fontFamily:'var(--font-mono)', fontSize:9, color, padding:'7px 10px', background:bg, border:`1px solid ${border}`, borderRadius:6, lineHeight:1.6 }}>
      {text}
    </div>
  )
}

function Spinner() {
  return <div style={{ width:12, height:12, borderRadius:'50%', border:'2px solid rgba(255,255,255,.3)', borderTopColor:'#fff', animation:'spin .7s linear infinite', display:'inline-block' }} />
}

function SpinnerDark() {
  return <div style={{ width:12, height:12, borderRadius:'50%', border:'2px solid rgba(0,0,0,.15)', borderTopColor:'#3c4043', animation:'spin .7s linear infinite', display:'inline-block' }} />
}

function GoogleIcon() {
  return (
    <svg width="16" height="16" viewBox="0 0 48 48">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"/>
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
    </svg>
  )
}

const inputSt: React.CSSProperties = {
  width: '100%', padding: '9px 11px',
  background: 'var(--bg)', border: '1px solid var(--border)',
  borderRadius: 8, color: 'var(--text)',
  fontFamily: 'var(--font-mono)', fontSize: 11,
  outline: 'none', boxSizing: 'border-box',
  transition: 'border-color .2s,box-shadow .2s',
}

const primaryBtnSt = (disabled: boolean): React.CSSProperties => ({
  width: '100%', padding: '10px',
  background: disabled ? 'var(--bg)' : 'linear-gradient(135deg,var(--accent3),#7c5cbf)',
  border: `1px solid ${disabled ? 'var(--border)' : 'var(--accent3)'}`,
  borderRadius: 8, color: disabled ? 'var(--dim)' : '#fff',
  fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: 10,
  letterSpacing: '1.5px', cursor: disabled ? 'not-allowed' : 'pointer',
  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
  transition: 'all .2s cubic-bezier(.4,0,.2,1)',
  boxShadow: disabled ? 'none' : '0 0 16px var(--accent3)30',
})

const ghostBtnSt = (disabled: boolean): React.CSSProperties => ({
  width: '100%', padding: '9px',
  background: 'transparent',
  border: `1px solid ${disabled ? 'var(--border)' : 'var(--border2)'}`,
  borderRadius: 8, color: disabled ? 'var(--dim)' : 'var(--text-soft)',
  fontFamily: 'var(--font-mono)', fontWeight: 700, fontSize: 10,
  letterSpacing: '1.5px', cursor: disabled ? 'not-allowed' : 'pointer',
  display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
  transition: 'all .2s ease',
})
