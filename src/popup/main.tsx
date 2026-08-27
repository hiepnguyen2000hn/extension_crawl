import { StrictMode, useState, useEffect } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App'
import LoginPage from './LoginPage'
import { supabase } from '../lib/supabase'

type AuthState = 'loading' | 'authed' | 'guest'

function AuthGate() {
  const [auth, setAuth] = useState<AuthState>('loading')

  useEffect(() => {
    // Check session ngay lập tức
    supabase.auth.getSession().then(({ data: { session } }) => {
      setAuth(session ? 'authed' : 'guest')
    })

    // Lắng nghe thay đổi (login / logout / token refresh)
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, session) => {
      setAuth(session ? 'authed' : 'guest')
    })

    return () => subscription.unsubscribe()
  }, [])

  if (auth === 'loading') {
    return (
      <div style={{
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        height: '100vh', background: 'var(--bg)', flexDirection: 'column', gap: 12,
      }}>
        <span style={{
          fontFamily: 'var(--font-head)', fontWeight: 800, fontSize: 28,
          color: '#f5a623', textShadow: '0 0 20px rgba(245,166,35,.6)',
        }}>SN</span>
        <div style={{
          width: 20, height: 20, borderRadius: '50%',
          border: '2px solid var(--border)',
          borderTopColor: 'var(--accent3)',
          animation: 'spin .8s linear infinite',
        }} />
        <style>{`@keyframes spin{to{transform:rotate(360deg)}}`}</style>
      </div>
    )
  }

  if (auth === 'guest') return <LoginPage onLogin={() => setAuth('authed')} />
  return <App />
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <AuthGate />
  </StrictMode>
)
