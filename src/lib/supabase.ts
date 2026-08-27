import { createClient } from '@supabase/supabase-js'

const SUPABASE_URL = import.meta.env.VITE_SUPABASE_URL as string
const SUPABASE_ANON_KEY = import.meta.env.VITE_SUPABASE_ANON_KEY as string

// Supabase client dùng chrome.storage.local làm storage backend
// để session tồn tại xuyên suốt khi popup đóng/mở lại
export const supabase = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    storage: {
      getItem: (key: string) =>
        new Promise((resolve) =>
          chrome.storage.local.get([key], (r) => resolve((r[key] as string) ?? null))
        ),
      setItem: (key: string, value: string) =>
        new Promise<void>((resolve) =>
          chrome.storage.local.set({ [key]: value }, resolve)
        ),
      removeItem: (key: string) =>
        new Promise<void>((resolve) =>
          chrome.storage.local.remove([key], resolve)
        ),
    },
    autoRefreshToken: true,
    persistSession: true,
    detectSessionInUrl: false,
  },
})

/** Lấy access token hiện tại (null nếu chưa đăng nhập / hết hạn). */
export async function getAccessToken(): Promise<string | null> {
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) return null
  // Lưu thêm vào key riêng để service-worker đọc được dễ dàng
  await chrome.storage.local.set({ authToken: session.access_token })
  return session.access_token
}

/** Đăng xuất: xóa session + authToken. */
export async function signOut(): Promise<void> {
  await supabase.auth.signOut()
  await chrome.storage.local.remove(['authToken'])
}

/** Build Authorization header object để gắn vào fetch. */
export async function getAuthHeaders(): Promise<Record<string, string>> {
  const token = await getAccessToken()
  if (!token) return {}
  return { Authorization: `Bearer ${token}` }
}
