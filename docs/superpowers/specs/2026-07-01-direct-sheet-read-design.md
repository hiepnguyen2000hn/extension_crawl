# Direct Google Sheets read service + Auto Like/Comment buttons (phase 1)

## Mục tiêu

Hiện tại mọi thao tác đọc/ghi Google Sheet đều đi qua backend Python (`localhost:3006`).
Task này thêm một đường đọc sheet **trực tiếp** từ extension, dùng Google service-account
credential, để phục vụ 2 nút mới "Auto Like" / "Auto Comment". Không sửa bất kỳ luồng cũ nào
(BE, `content.ts`, `crawlWebsite.ts`) — chỉ thêm file/handler/nút mới.

Phạm vi phase này: đọc rows trong sheet, tách URL từ 3 cột `urlPost1`, `urlPost2`, `urlPost3`,
log ra kết quả để xác nhận đọc đúng. **Chưa gọi LinkedIn API thật** để like/comment — sẽ làm ở
phase sau, tái dùng `getSessionFromBrowser()` / `buildHeaders()` có sẵn trong `crawlLead.ts`
(chạy trong `content.ts` trên tab LinkedIn, vì các hàm đó đọc `document.cookie`).

## Quyết định bảo mật (đã xác nhận với user)

- Extension là Chrome extension (manifest v3) — mọi asset trong `dist/` có thể bị người dùng
  giải nén và đọc trực tiếp, kể cả private key nhúng trong JS bundle. User đã xác nhận chấp
  nhận rủi ro này vì service account chỉ có quyền đọc (read-only) sheet.
- File credential (`crawl-data-492104-6b035b0812b4.json`, service account key) được copy vào
  `src/credentials/` và thêm vào `.gitignore` — không commit vào git, tránh lộ vĩnh viễn
  trong lịch sử git (rủi ro tách biệt với rủi ro lộ qua extension bundle).
- Scope OAuth chỉ xin `https://www.googleapis.com/auth/spreadsheets.readonly`.

## Kiến trúc

Toàn bộ code mới chạy trong **background service worker** (không cần chạy trong content
script/tab LinkedIn vì không cần cookie, chỉ cần đọc sheet). Service worker đã có
`host_permissions: <all_urls>` sẵn nên không cần sửa `manifest.json`, và có Web Crypto API
(`self.crypto.subtle`) để tự ký JWT — không cần thư viện `googleapis`/`google-auth` nào.

### File mới

1. **`src/credentials/crawl-data-492104-6b035b0812b4.json`**
   Copy nguyên credential user cung cấp. Thêm dòng `src/credentials/` vào `.gitignore` (file
   `.gitignore` hiện chưa tồn tại ở repo, sẽ tạo mới).

2. **`src/lib/googleServiceAuth.ts`**
   - `getAccessToken(scopes: string[]): Promise<string>`
   - Tự build JWT (header `{alg:'RS256', typ:'JWT'}`, claims `{iss: client_email, scope,
     aud: token_uri, iat, exp: iat+3600}`), ký bằng private key trong credential qua
     `crypto.subtle.importKey('pkcs8', ...)` + `crypto.subtle.sign('RSASSA-PKCS1-v1_5', ...)`.
   - POST JWT tới `token_uri` (`https://oauth2.googleapis.com/token`) theo chuẩn
     `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer` để đổi lấy `access_token`.
   - Cache access token trong biến module-level, tự refresh khi gần hết hạn (dựa vào `exp`).

3. **`src/lib/directSheet.ts`**
   - `readPostUrls(opts: { spreadsheetId: string; gid?: number | null }): Promise<Array<{ index: number; urls: string[] }>>`
   - Gọi `getAccessToken(['https://www.googleapis.com/auth/spreadsheets.readonly'])`.
   - Gọi Google Sheets API `GET /v4/spreadsheets/{id}/values/{range}` (range = toàn bộ sheet
     theo `gid` nếu có, mặc định sheet đầu tiên) với header `Authorization: Bearer <token>`.
   - Đọc row đầu tiên làm header, so khớp không phân biệt hoa/thường với `urlPost1`,
     `urlPost2`, `urlPost3` để lấy index cột.
   - Với mỗi data row, gom các giá trị non-empty ở 3 cột đó thành mảng `urls`, bỏ qua row nếu
     rỗng cả 3.

4. **`src/background/service-worker.ts`** — chỉ **thêm** 2 case mới vào cuối
   `chrome.runtime.onMessage.addListener` hiện có (không sửa case cũ):
   - `START_AUTO_LIKE`, `START_AUTO_COMMENT`: cả hai gọi chung 1 hàm nội bộ
     `runDirectSheetPreview(payload, label)` — gọi `directSheet.readPostUrls()`, log từng row
     tìm được (`row #index: url1, url2, ...`) qua storage key + message type **riêng** để
     không ảnh hưởng state cũ:
     - storage: `autoLikeCommentLogs`, `autoLikeCommentStatus`
     - broadcast: `{ type: 'AUTO_LIKE_COMMENT_LOG', line }`, `{ type: 'AUTO_LIKE_COMMENT_STATUS', status }`
   - Chưa gọi bất kỳ LinkedIn API nào.

5. **`src/popup/App.tsx`** — thêm 2 nút mới **"AUTO LIKE"** / **"AUTO COMMENT"** trong sub-tab
   `Auto` hiện có (cạnh "Connect+Msg"/"Message"), dùng lại component `CrawlButton` sẵn có.
   Thêm state + listener cho `AUTO_LIKE_COMMENT_LOG`/`AUTO_LIKE_COMMENT_STATUS`, hiển thị log
   vào terminal panel có sẵn (tag nguồn `'like'` / `'comment'`).

## Data flow (phase 1)

```
User click "AUTO LIKE" / "AUTO COMMENT"
  → App.tsx gửi { type: 'START_AUTO_LIKE' | 'START_AUTO_COMMENT', payload: { spreadsheet_id, gid } }
  → service-worker.ts: readPostUrls(payload)
      → googleServiceAuth.getAccessToken() (JWT sign + token exchange)
      → fetch Google Sheets API values.get
      → parse header, tách urlPost1/2/3 theo row
  → log kết quả từng row qua AUTO_LIKE_COMMENT_LOG
  → App.tsx hiển thị trong terminal panel
```

## Error handling

- Thiếu `JSESSIONID`/cookie: không áp dụng ở phase này (không cần cookie).
- Sheet không share cho service account (`client_email`): Google API trả lỗi 403 — log
  nguyên message lỗi ra terminal kèm gợi ý "share sheet cho `client_email`".
- Header không có đủ 3 cột `urlPost1/2/3`: log cảnh báo, coi tất cả row có 0 url.
- Token hết hạn giữa chừng: `getAccessToken()` tự refresh, không throw ra ngoài trừ khi
  network/API lỗi thật.

## Out of scope (phase sau)

- Gọi LinkedIn API thật để like/comment vào post (sẽ thêm `runAutoLike`/`runAutoComment`
  trong `content.ts`, tái dùng `getSessionFromBrowser()`/`buildHeaders()` từ `crawlLead.ts`).
- Ghi kết quả like/comment ngược lại sheet.
- UI nhập tên cột tùy chỉnh (hiện hardcode `urlPost1/2/3`).
