# Auto Like Architecture - Extension Crawl

## Tổng quan

Extension hỗ trợ **2 API Like LinkedIn song song**:
1. **SDUI API** (mới, từ 2025+) - Ưu tiên dùng trước
2. **GraphQL API** (cũ) - Fallback nếu SDUI fail

## Kiến trúc luồng dữ liệu

```
┌─────────────────┐
│  Popup UI       │  User click "AUTO LIKE"
│  (App.tsx)      │
└────────┬────────┘
         │ (1) START_AUTO_LIKE_FETCH
         ▼
┌─────────────────────────────────────┐
│  Background Service Worker          │
│  (service-worker.ts)                │
│  - Nhận message START_AUTO_LIKE_FETCH│
│  - Gọi readLikeableItems()          │
└────────┬────────────────────────────┘
         │ (2) Đọc Google Sheets API
         ▼
┌─────────────────────────────────────┐
│  Direct Sheet Service               │
│  (directSheet.ts)                   │
│  - getAccessToken() OAuth           │
│  - GET sheets.googleapis.com/v4     │
│  - Parse cột "Bài Viết"             │
│  - Extract [linkPost: url] pattern  │
│  - Parse activityId từ URL          │
└────────┬────────────────────────────┘
         │ (3) Return LikeableItem[]
         ▼
┌─────────────────────────────────────┐
│  Popup UI - AutoLikeModal           │
│  (App.tsx dòng 604-706)             │
│  - Hiển thị danh sách bài viết      │
│  - User chọn + config delay         │
│  - Click SUBMIT                     │
└────────┬────────────────────────────┘
         │ (4) START_AUTO_LIKE_RUN + items[]
         │     (qua sendToTab frameId:0)
         ▼
┌─────────────────────────────────────┐
│  Content Script                     │
│  (content.ts)                       │
│  - runAutoLike() loop items         │
│  - likePost() wrapper               │
│    ├─ (5a) likePostSDUI() TRY FIRST│
│    └─ (5b) likePostGraphQL() FALLBACK│
└────────┬────────────────────────────┘
         │ (6) POST LinkedIn API
         ▼
┌─────────────────────────────────────┐
│  LinkedIn Server                    │
│  - /flagship-web/rsc-action (SDUI) │
│  - /voyager/api/graphql (GraphQL)   │
└─────────────────────────────────────┘
```

---

## Chi tiết implementation

### 1. SDUI API (Mới - Ưu tiên)

**File:** `src/content/content.ts` dòng 214-297

**Endpoint:**
```
POST https://www.linkedin.com/flagship-web/rsc-action/actions/server-request
  ?sduiid=com.linkedin.sdui.reactions.create
  &parentSpanId=<random_base64_12chars>
```

**Headers quan trọng:**
```javascript
{
  "accept": "*/*",
  "content-type": "application/json",
  "csrf-token": <từ cookie JSESSIONID>,
  "x-li-rsc-stream": "true",
  "x-li-page-instance": <bắt từ traffic thật hoặc fallback>,
  "x-li-track": <JSON object với clientVersion, timezone, display...>,
  "x-li-application-instance": <optional, bắt từ traffic>,
  "x-li-application-version": <optional, bắt từ traffic>
}
```

**Payload structure:**
```json
{
  "requestId": "com.linkedin.sdui.reactions.create",
  "serverRequest": {
    "requestId": "com.linkedin.sdui.reactions.create",
    "requestedArguments": {
      "$type": "proto.sdui.actions.requests.RequestedArguments",
      "payload": {
        "threadUrn": {
          "threadUrnActivityThreadUrn": {
            "__typename": "proto_com_linkedin_common_ActivityUrn",
            "activityUrn": {
              "activityId": "7477522549099220992"  ← THAY ĐỔI
            }
          }
        },
        "reactionType": "ReactionType_LIKE",
        "reactionSource": "Update"
      },
      "requestedStateKeys": [],
      "requestMetadata": { "$type": "proto.sdui.common.RequestMetadata" }
    },
    "onClientRequestFailureAction": {
      "actions": [
        {
          "$type": "proto.sdui.actions.core.RollbackStates",
          "value": {
            "keys": [{
              "key": {
                "value": {
                  "$case": "id",
                  "id": "reactionState-urn:li:activity:7477522549099220992"
                }
              }
            }]
          }
        }
      ]
    },
    "isApfcEnabled": false,
    "isStreaming": false,
    "rumPageKey": ""
  },
  "states": [],
  "requestedArguments": {
    "$type": "proto.sdui.actions.requests.RequestedArguments",
    "payload": {
      "threadUrn": {
        "threadUrnActivityThreadUrn": {
          "__typename": "proto_com_linkedin_common_ActivityUrn",
          "activityUrn": { "activityId": "7477522549099220992" }
        }
      },
      "reactionType": "ReactionType_LIKE",
      "reactionSource": "Update"
    },
    "requestedStateKeys": [],
    "requestMetadata": { "$type": "proto.sdui.common.RequestMetadata" },
    "states": [],
    "screenId": "com.linkedin.sdui.flagshipnav.feed.UpdateDetail"
  }
}
```

**Đặc điểm:**
- Payload nested phức tạp (protobuf-like structure)
- Cần `activityId` thuần (số, không có prefix `urn:li:`)
- Header `x-li-track` phải là JSON string
- Response có thể là React Server Components stream

---

### 2. GraphQL API (Cũ - Fallback)

**File:** `src/content/content.ts` dòng 299-324

**Endpoint:**
```
POST https://www.linkedin.com/voyager/api/graphql
  ?action=execute
  &queryId=inSessionRelevanceVoyagerFeedDashClientSignal.c1c9c08097afa4e02954945e9df54091
```

**Headers quan trọng:**
```javascript
{
  "accept": "application/vnd.linkedin.normalized+json+2.1",
  "content-type": "application/json; charset=UTF-8",
  "csrf-token": <từ cookie JSESSIONID>,
  "x-li-lang": "en_US",
  "x-restli-protocol-version": "2.0.0",
  "x-li-page-instance": <optional>,
  "x-li-track": <optional>
}
```

**Payload structure:**
```json
{
  "variables": {
    "backendUpdateUrn": "urn:li:activity:7477522549099220992",
    "actionType": "likeUpdate"
  },
  "queryId": "inSessionRelevanceVoyagerFeedDashClientSignal.c1c9c08097afa4e02954945e9df54091",
  "includeWebMetadata": true
}
```

**Đặc điểm:**
- Payload đơn giản hơn SDUI
- Cần `backendUpdateUrn` đầy đủ (có prefix `urn:li:activity:` hoặc `urn:li:ugcPost:`)
- Response JSON chuẩn

---

## Header bắt từ traffic thật

**File:** `src/background/service-worker.ts` dòng 40-90

Extension "nghe lén" mọi request LinkedIn để bắt header thật:

```javascript
chrome.webRequest.onBeforeSendHeaders.addListener(
  (details) => {
    const tab = details.tabId
    const headers = {}
    for (const h of details.requestHeaders || []) {
      if (h.name.toLowerCase().startsWith('x-li-')) {
        headers[h.name.toLowerCase()] = h.value
      }
    }
    liTrackHeadersByTab.set(tab, { headers, capturedAt: Date.now() })
  },
  { urls: ['https://www.linkedin.com/*'] },
  ['requestHeaders']
)
```

**Headers được bắt:**
- `x-li-page-instance` — unique ID của page hiện tại
- `x-li-track` — JSON metadata (clientVersion, timezone, display...)
- `x-li-application-instance` — app instance ID
- `x-li-application-version` — version app
- `x-li-lang` — ngôn ngữ
- `x-restli-protocol-version` — protocol version

**Lợi ích:**
- Không hardcode header → tránh bị LinkedIn block
- Tự động cập nhật khi LinkedIn đổi format
- Header được cache theo tabId, TTL = lifetime của tab

---

## Session extraction

**File:** `src/lib/crawlLead.ts` dòng 5-14

```javascript
export function getSessionFromBrowser(): { csrfToken: string; jsessionid: string } {
  const cookies = document.cookie.split(';').map(c => c.trim())
  const jsessionMatch = cookies.find(c => c.startsWith('JSESSIONID='))
  const jsessionid = jsessionMatch ? jsessionMatch.split('=')[1].replace(/^"(.*)"$/, '$1') : ''
  const csrfToken = jsessionid.replace(/^ajax:/, '')
  return { csrfToken, jsessionid }
}
```

**Lý do:**
- LinkedIn dùng `JSESSIONID` cookie làm session ID
- CSRF token = phần sau `ajax:` trong JSESSIONID
- Ví dụ: `JSESSIONID="ajax:3216276981265175126"` → csrf-token = `3216276981265175126`

---

## Delay anti-detection

**File:** `src/content/content.ts` dòng 385-390

```javascript
const wait = delayBaseMs + Math.floor(Math.random() * delayJitterMs)
logAs('like', `  ⏳ đợi ${(wait / 1000).toFixed(0)}s trước lần tiếp theo…`)
await new Promise(r => setTimeout(r, wait))
```

**Default config (popup UI):**
- Base delay: 300s (5 phút)
- Jitter: 120s (2 phút random thêm)
- → Mỗi like cách nhau 5-7 phút

**Lý do:**
- Tránh rate limit LinkedIn
- Giả lập hành vi người dùng thật
- Jitter tránh pattern detection

---

## Error handling & Fallback

**File:** `src/content/content.ts` dòng 326-340

```javascript
async function likePost(session, item, liHeaders) {
  // (1) Thử SDUI API trước
  const sduiResult = await likePostSDUI(session, item.activityId, liHeaders)
  if (sduiResult.ok) return { ...sduiResult, api: 'SDUI' }

  // (2) Fallback GraphQL nếu SDUI fail
  const backendUpdateUrn = `urn:li:${item.urnType}:${item.activityId}`
  const graphqlResult = await likePostGraphQL(session, backendUpdateUrn, liHeaders)
  return { ...graphqlResult, api: 'GraphQL' }
}
```

**Kịch bản fallback:**
- SDUI return HTTP 4xx/5xx → thử GraphQL
- SDUI missing header → thử GraphQL
- LinkedIn tắt SDUI → vẫn hoạt động bằng GraphQL

**Log tracking:**
```
✓ Auto Like done — 10/10 thành công (SDUI: 8, GraphQL: 2)
```

---

## Data flow chi tiết

### Input: Google Sheets

**Cột "Bài Viết" format:**
```
• Bài 1 content here... [linkPost: https://www.linkedin.com/feed/update/urn:li:activity:7477522549099220992/]
• Bài 2 content here... [linkPost: https://www.linkedin.com/feed/update/urn:li:ugcPost:7477533333333333333/]
```

**Parser:** `src/lib/directSheet.ts` dòng 66-120

```javascript
const LINK_POST_RE = /\[linkPost:\s*(https?:\/\/[^\]\s]+)\]/g
const ACTIVITY_ID_RE = /urn:li:(activity|ugcPost):(\d+)/

for (const m of cell.matchAll(LINK_POST_RE)) {
  const postUrl = m[1]
  const idMatch = postUrl.match(ACTIVITY_ID_RE)
  if (idMatch) {
    items.push({
      rowIndex: i - 1,
      entityUrn: entityUrn,  // từ cột "entityUrn" (optional)
      snippet: snippet,      // text trước [linkPost:]
      url: postUrl,
      activityId: idMatch[2],      // "7477522549099220992"
      urnType: idMatch[1],         // "activity" hoặc "ugcPost"
    })
  }
}
```

### Output: LinkedIn API Calls

**Mỗi item → 1 request:**
```
SDUI:    POST /flagship-web/rsc-action?sduiid=...&parentSpanId=...
         Body: { activityId: "7477522549099220992", reactionType: "ReactionType_LIKE" }

GraphQL: POST /voyager/api/graphql?queryId=...
         Body: { backendUpdateUrn: "urn:li:activity:7477522549099220992", actionType: "likeUpdate" }
```

---

## Testing & Debugging

### 1. Test header capture

```javascript
// In popup console
chrome.runtime.sendMessage({ type: 'GET_LI_TRACK_HEADERS' }, console.log)
```

Expected output:
```json
{
  "headers": {
    "x-li-page-instance": "urn:li:page:d_flagship3_detail_base;cUD3xwN7T+u0Y5kGPQeEEw==",
    "x-li-track": "{\"clientVersion\":\"0.2.6212\",...}",
    "x-li-application-instance": "j+oB7bBGTtOfPQqvq76czA==",
    ...
  },
  "capturedAt": 1782961432000
}
```

### 2. Test CSRF token

```javascript
// In LinkedIn tab console
document.cookie.split(';').find(c => c.includes('JSESSIONID'))
// → "JSESSIONID="ajax:3216276981265175126""
```

### 3. Monitor network

Mở DevTools → Network → Filter: `rsc-action` hoặc `graphql`

Look for:
- Request headers (có đúng `x-li-*` headers không?)
- Request payload (activityId có đúng không?)
- Response status (200 OK = success)

### 4. Check logs

Popup → Terminal tab → Source `LK` (Like)

```
> 12:34 LK ▶ Auto Like — 5 bài đã chọn
> 12:34 LK session ✓ csrf-token=321627698126… (host=www.linkedin.com)
> 12:34 LK header thật bắt được: x-li-page-instance, x-li-track, x-li-application-instance
> 12:34 LK [1/5] Like → activityId=7477522549099220992 — Bài viết đầu tiên...
> 12:34 LK   SDUI API → HTTP 200 — body: {"data":...}
> 12:34 LK   ✓ SDUI request OK (HTTP 2xx)
> 12:34 LK   ⏳ đợi 312s trước lần tiếp theo…
...
> 12:39 LK ✓ Auto Like done — 5/5 thành công (SDUI: 5, GraphQL: 0)
```

---

## Troubleshooting

### Error: "chưa bắt được header thật nào"

**Nguyên nhân:** Background chưa kịp bắt request LinkedIn

**Fix:**
1. Reload trang LinkedIn (F5)
2. Navigate qua 1-2 trang feed
3. Thử lại Auto Like

### Error: HTTP 403/429 từ LinkedIn

**Nguyên nhân:** Rate limit hoặc CSRF token sai

**Fix:**
1. Check `csrf-token` header = JSESSIONID cookie
2. Tăng delay (base 600s, jitter 300s)
3. Logout → Login lại LinkedIn

### Error: SDUI fail, GraphQL cũng fail

**Nguyên nhân:** LinkedIn đổi API hoặc account bị flag

**Fix:**
1. Check DevTools Network → xem LinkedIn thật dùng endpoint nào
2. Cập nhật `LIKE_QUERY_ID` hoặc `SDUI_REQUEST_ID`
3. Thử account khác

---

## Security & Privacy

1. **Không lưu password:** Extension chỉ đọc cookie đã có, không yêu cầu login
2. **Local processing:** Mọi logic chạy client-side, không gửi data về server
3. **Google Sheets OAuth:** Dùng service account, không cần user consent lặp lại
4. **CSRF protection:** Luôn gửi đúng csrf-token từ session
5. **Rate limit:** Default delay 5-7 phút/like, tránh spam

---

## Roadmap

- [ ] Support Unlike (reactionType: "ReactionType_NONE")
- [ ] Support reaction khác (LOVE, CELEBRATE, SUPPORT...)
- [ ] Auto retry khi hit rate limit
- [ ] Batch API (like nhiều bài 1 request)
- [ ] Comment automation (tương tự Like)
- [ ] Analytics: track success rate SDUI vs GraphQL

---

## References

- LinkedIn SDUI Protocol: https://engineering.linkedin.com/blog/2024/server-driven-ui
- GraphQL API: Internal LinkedIn Voyager API (không public docs)
- Extension manifest: `manifest.json` permissions `webRequest`, `cookies`
- Google Sheets API v4: https://developers.google.com/sheets/api/reference/rest/v4

---

**Last updated:** 2026-07-02  
**Author:** Extension Crawl Team  
**Version:** 1.0 (SDUI + GraphQL dual-API)
