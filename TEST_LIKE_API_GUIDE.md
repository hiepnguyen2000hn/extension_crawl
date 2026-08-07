# Test Like API - Hướng dẫn sử dụng

## Tính năng

Extension có **Test Like UI** giúp bạn kiểm tra 2 API Like LinkedIn riêng lẻ:
- **GraphQL API** (cũ) - endpoint `/voyager/api/graphql`
- **SDUI API** (mới) - endpoint `/flagship-web/rsc-action`

## Vị trí UI

**Popup → Tab SHEET → Auto mode → Section "🧪 TEST LIKE API"**

```
┌─────────────────────────────────────────┐
│ 🧪 TEST LIKE API                        │
├─────────────────────────────────────────┤
│ LINKEDIN POST URL                       │
│ [Input box]                             │
│                                         │
│ [TEST GRAPHQL] [TEST SDUI]              │
│                                         │
│ Nhập URL bài viết LinkedIn để test...  │
└─────────────────────────────────────────┘
```

## Cách sử dụng

### 1. Chuẩn bị

✅ **Đảm bảo đang ở trang LinkedIn:**
- Mở tab LinkedIn (https://www.linkedin.com)
- Đăng nhập tài khoản
- Navigate qua feed 1-2 lần để extension bắt header

### 2. Lấy URL bài viết

**Cách 1: Từ LinkedIn Feed**
- Scroll feed, tìm 1 bài viết bất kỳ
- Click vào bài viết → URL sẽ có dạng:
  ```
  https://www.linkedin.com/feed/update/urn:li:activity:7449558795913052161/
  ```

**Cách 2: Từ Google Sheet** (nếu đã có data)
- Mở sheet có cột "Bài Viết"
- Copy link từ pattern `[linkPost: url]`

**Format URL hợp lệ:**
```
✅ https://www.linkedin.com/feed/update/urn:li:activity:7449558795913052161/
✅ https://www.linkedin.com/feed/update/urn:li:ugcPost:7477522549099220992/
✅ linkedin.com/feed/update/urn:li:activity:1234567890/
❌ https://www.linkedin.com/in/someuser/  (không phải post URL)
❌ https://www.google.com  (không phải LinkedIn)
```

### 3. Test API

#### Test GraphQL API (cũ)

1. Paste URL vào ô input
2. Click button **[TEST GRAPHQL]**
3. Đợi ~ 1-3 giây
4. Xem kết quả ở Terminal (tab SHEET, source `LK`)

**Log mẫu thành công:**
```
> 12:34 LK ▶ Test GraphQL Like — activityId=7449558795913052161
> 12:34 LK   GraphQL → HTTP 200
> 12:34 LK   Response body: {"data":{"inSessionRelevance...
> 12:34 LK   ✓ GraphQL test OK
```

**Log mẫu lỗi:**
```
> 12:34 LK ▶ Test GraphQL Like — activityId=7449558795913052161
> 12:34 LK   GraphQL → HTTP 403
> 12:34 LK   Response body: {"message":"Forbidden"}
> 12:34 LK   ✗ GraphQL test FAIL: GraphQL HTTP 403
```

#### Test SDUI API (mới)

1. Paste URL vào ô input (có thể cùng URL vừa test GraphQL)
2. Click button **[TEST SDUI]**
3. Đợi ~ 1-3 giây
4. Xem kết quả ở Terminal

**Log mẫu thành công:**
```
> 12:35 LK ▶ Test SDUI Like — activityId=7449558795913052161
> 12:35 LK   SDUI → HTTP 200
> 12:35 LK   Response body: 0:{"type":"model","id":...
> 12:35 LK   ✓ SDUI test OK
```

**Log mẫu lỗi:**
```
> 12:35 LK ▶ Test SDUI Like — activityId=7449558795913052161
> 12:35 LK   SDUI → HTTP 400
> 12:35 LK   Response body: {"error":"Invalid request"}
> 12:35 LK   ✗ SDUI test FAIL: SDUI HTTP 400
```

### 4. Kiểm tra kết quả trên LinkedIn

**QUAN TRỌNG:** API trả về HTTP 200 **KHÔNG có nghĩa** bài viết đã được like thành công!

Để chắc chắn:
1. Mở URL bài viết trong tab mới
2. Kiểm tra xem icon Like có highlight (màu xanh) không
3. Click Unlike → Like lại thủ công để test

**Lý do:**
- LinkedIn có thể rate limit (HTTP 200 nhưng không thực hiện)
- Header thiếu → API accept nhưng không apply
- CSRF token sai → silently fail

## Chi tiết kỹ thuật

### Extract activityId từ URL

**Code:** `src/popup/App.tsx` dòng 391-397

```typescript
const activityMatch = url.match(/urn:li:(activity|ugcPost):(\d+)/)
if (!activityMatch) {
  pushLog({ level: 'error', source: 'like', text: '✗ URL không hợp lệ' })
  return
}
const urnType = activityMatch[1]  // "activity" hoặc "ugcPost"
const activityId = activityMatch[2]  // "7449558795913052161"
```

### Build test item

```typescript
const testItem = {
  rowIndex: 0,
  entityUrn: '',
  snippet: 'Test SDUI Like',
  url: url,
  activityId: activityId,      // ← Parse từ URL
  urnType: urnType,            // ← "activity" hoặc "ugcPost"
}
```

### Message flow

```
Popup (App.tsx)
  │ handleTestLike('graphql')
  │ Extract activityId từ URL
  └─→ sendToTab({ type: 'TEST_LIKE_GRAPHQL', item })
         │
         ▼
Content Script (content.ts)
  │ Nhận TEST_LIKE_GRAPHQL
  │ getSessionFromBrowser() → csrfToken
  │ getRealLiTrackHeaders() → x-li-* headers
  └─→ likePostGraphQL(session, backendUpdateUrn, headers)
         │
         ▼
LinkedIn GraphQL API
  POST /voyager/api/graphql?queryId=...
  Body: {
    "variables": {
      "backendUpdateUrn": "urn:li:activity:7449558795913052161",
      "actionType": "likeUpdate"
    }
  }
         │
         ▼
Response → Log terminal → Update button status
```

SDUI flow tương tự, chỉ khác endpoint và payload structure.

## Debugging

### 1. Check network requests

**DevTools → Network → Filter:**
- `graphql` → xem GraphQL request
- `rsc-action` → xem SDUI request

**Inspect headers:**
```javascript
// GraphQL request
{
  "csrf-token": "3216276981265175126",
  "x-li-lang": "en_US",
  "x-restli-protocol-version": "2.0.0",
  "x-li-page-instance": "urn:li:page:...",
  "x-li-track": "{...}"
}

// SDUI request
{
  "csrf-token": "3216276981265175126",
  "x-li-rsc-stream": "true",
  "x-li-page-instance": "urn:li:page:...",
  "x-li-track": "{...}",
  "x-li-application-instance": "j+oB7bBG..."
}
```

### 2. Check payload

**GraphQL payload:**
```json
{
  "variables": {
    "backendUpdateUrn": "urn:li:activity:7449558795913052161",
    "actionType": "likeUpdate"
  },
  "queryId": "inSessionRelevanceVoyagerFeedDashClientSignal.c1c9c08097afa4e02954945e9df54091",
  "includeWebMetadata": true
}
```

**SDUI payload:**
```json
{
  "requestId": "com.linkedin.sdui.reactions.create",
  "serverRequest": {
    "requestedArguments": {
      "payload": {
        "threadUrn": {
          "threadUrnActivityThreadUrn": {
            "activityUrn": {
              "activityId": "7449558795913052161"  ← THAY ĐỔI
            }
          }
        },
        "reactionType": "ReactionType_LIKE"
      }
    }
  }
}
```

### 3. Common errors

#### Error: "chưa bắt được header thật nào"

**Fix:**
```bash
1. Reload trang LinkedIn (F5)
2. Click qua 2-3 bài viết
3. Mở popup extension → tab SHEET → Test lại
```

#### Error: "URL không hợp lệ"

**Check:**
- URL có chứa `urn:li:activity:` hoặc `urn:li:ugcPost:` không?
- Copy full URL, không cắt bớt

#### Error: HTTP 403/401

**Nguyên nhân:** CSRF token sai hoặc session hết hạn

**Fix:**
```bash
1. Logout LinkedIn
2. Login lại
3. Clear browser cache (Ctrl+Shift+Delete)
4. Test lại
```

#### Error: HTTP 429

**Nguyên nhân:** Rate limit

**Fix:**
```bash
1. Đợi 5-10 phút
2. Test lại với URL khác
3. Dùng account khác
```

## So sánh GraphQL vs SDUI

| Tiêu chí | GraphQL | SDUI |
|----------|---------|------|
| **Endpoint** | `/voyager/api/graphql` | `/flagship-web/rsc-action` |
| **Payload size** | ~200 bytes | ~1500 bytes |
| **Headers cần** | 5 headers cơ bản | 8+ headers |
| **Response** | JSON chuẩn | React Server Components stream |
| **Độ phức tạp** | Thấp | Cao (nested protobuf-like) |
| **LinkedIn dùng** | 2020-2024 | 2025+ (mới) |
| **Rate limit** | Cao hơn | Thấp hơn (?) |

**Khuyến nghị:**
- Dùng **SDUI** cho production (API mới, ít bị block)
- Dùng **GraphQL** làm fallback khi SDUI fail

## Best practices

### ✅ DO

- Test với URL bài viết **KHÔNG phải của bạn** (tránh spam own posts)
- Test cả 2 API để so sánh response
- Check terminal log chi tiết trước khi dùng Auto Like thật
- Verify trên LinkedIn sau khi test

### ❌ DON'T

- Spam test 1 bài viết > 5 lần/phút → LinkedIn sẽ rate limit
- Test với bài viết cũ > 1 năm → có thể fail vì LinkedIn archive
- Test khi chưa login LinkedIn → 401 error chắc chắn
- Dùng test để like spam → account bị ban

## Troubleshooting checklist

Khi test fail, check theo thứ tự:

1. **LinkedIn session:**
   - [ ] Đã login LinkedIn?
   - [ ] Cookie `JSESSIONID` còn hợp lệ?
   - [ ] Không bị logout giữa chừng?

2. **URL validation:**
   - [ ] URL có pattern `urn:li:activity:` hoặc `urn:li:ugcPost:`?
   - [ ] ActivityId là số thuần (không có chữ)?
   - [ ] URL không bị cắt/thêm ký tự lạ?

3. **Header capture:**
   - [ ] Đã reload trang LinkedIn ít nhất 1 lần?
   - [ ] Extension background script đang chạy?
   - [ ] Terminal log có cảnh báo "chưa bắt được header" không?

4. **Network:**
   - [ ] Internet ổn định?
   - [ ] LinkedIn.com không bị block/firewall?
   - [ ] Proxy/VPN không làm sai header?

5. **Response:**
   - [ ] HTTP status = 200?
   - [ ] Response body có data (không rỗng)?
   - [ ] Không có error message trong body?

## Example test session

```
=== Test GraphQL ===
URL: https://www.linkedin.com/feed/update/urn:li:activity:7449558795913052161/
Extract: activityId=7449558795913052161, urnType=activity

Request:
  POST https://www.linkedin.com/voyager/api/graphql?queryId=...
  Body: {"variables":{"backendUpdateUrn":"urn:li:activity:7449558795913052161","actionType":"likeUpdate"}}
  Headers: {csrf-token, x-li-lang, x-li-page-instance, ...}

Response:
  HTTP 200
  Body: {"data":{"inSessionRelevanceVoyagerFeedDashClientSignal":{"clientSignalUrn":"urn:li:fs_clientSignal:..."}}

Result: ✓ GraphQL test OK
LinkedIn check: ✓ Bài viết đã được like


=== Test SDUI ===
URL: (same)
Extract: activityId=7449558795913052161

Request:
  POST https://www.linkedin.com/flagship-web/rsc-action/actions/server-request?sduiid=...
  Body: {"requestId":"com.linkedin.sdui.reactions.create","serverRequest":{"requestedArguments":{"payload":{"threadUrn":{"activityUrn":{"activityId":"7449558795913052161"}}}}}}
  Headers: {csrf-token, x-li-rsc-stream, x-li-application-instance, ...}

Response:
  HTTP 200
  Body: 0:{"type":"model","id":"$0","chunks":["$1"]}

Result: ✓ SDUI test OK
LinkedIn check: ✓ Bài viết vẫn đang like (từ GraphQL test trước)
```

## API response examples

### GraphQL success (HTTP 200)

```json
{
  "data": {
    "inSessionRelevanceVoyagerFeedDashClientSignal": {
      "clientSignalUrn": "urn:li:fs_clientSignal:(urn:li:activity:7449558795913052161,LIKE,1782961432000)",
      "value": "POSITIVE"
    }
  },
  "included": []
}
```

### SDUI success (HTTP 200)

```
0:{"type":"model","id":"$0","chunks":["$1"]}
1:{"id":"$1","type":"element","element":[{"$$typeof":"Symbol(react.element)","type":"div","props":{...}}]}
```

(React Server Components stream format)

### GraphQL error (HTTP 403)

```json
{
  "message": "Forbidden",
  "status": 403
}
```

### SDUI error (HTTP 400)

```json
{
  "error": "Invalid request",
  "message": "Missing required field: activityUrn"
}
```

---

**Last updated:** 2026-07-02  
**Version:** 1.0.0  
**Author:** Extension Crawl Team
