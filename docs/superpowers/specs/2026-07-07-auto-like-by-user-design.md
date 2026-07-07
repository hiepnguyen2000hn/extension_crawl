# Auto Like by User — Design Spec

**Date:** 2026-07-07  
**Status:** Approved  
**Author:** Claude Code

---

## 1. Tổng quan

### 1.1. Vấn đề hiện tại

Auto Like feature hiện tại hiển thị danh sách **từng bài viết riêng lẻ** với checkbox:
- User phải scroll qua danh sách dài các bài viết
- Mỗi bài viết là 1 checkbox → nhiều click để chọn tất cả bài của cùng 1 user
- UI cluttered khi có nhiều bài (ví dụ: 9 bài từ 3 users = 9 checkboxes)

### 1.2. Giải pháp

Thay đổi UI modal Auto Like để **hiển thị theo User** thay vì theo bài viết:
- **1 user = 1 checkbox**
- Click vào user → like **tất cả bài viết** của user đó (từ urlPost1, urlPost2, urlPost3)
- UI gọn gàng hơn: 3 users = 3 checkboxes (thay vì 9)

### 1.3. Phạm vi

**In-scope:**
- Sửa UI `AutoLikeModal` component trong `src/popup/App.tsx`
- Gom nhóm `LikeableItem[]` theo user (entityUrn || name)
- Cập nhật selection state từ `Record<number, boolean>` sang `Record<string, boolean>`
- Thêm log hiển thị số users đã chọn

**Out-of-scope:**
- Không đổi backend logic (`directSheet.ts`, `service-worker.ts`)
- Không đổi content script (`content.ts`)
- Không đổi LinkedIn API calls (SDUI/GraphQL)
- Auto Comment giữ nguyên (không áp dụng group by user)

---

## 2. Kiến trúc

### 2.1. Data Flow

```
┌─────────────────────────────────────────────────────────────┐
│ Google Sheets                                                │
│ - Cột "Bài Viết" với nhiều bullets [linkPost: ...]         │
│ - Cột "entityUrn" (LinkedIn URN)                            │
│ - Cột "fullname" hoặc "name"                                │
└────────────────────────┬────────────────────────────────────┘
                         ↓
┌─────────────────────────────────────────────────────────────┐
│ readLikeableItems() (directSheet.ts) — KHÔNG ĐỔI            │
│ Returns: LikeableItem[]                                      │
│   - rowIndex, entityUrn, name, snippet, url, activityId     │
└────────────────────────┬────────────────────────────────────┘
                         ↓
┌─────────────────────────────────────────────────────────────┐
│ Background Service Worker — KHÔNG ĐỔI                        │
│ START_AUTO_LIKE_FETCH → callback(items: LikeableItem[])    │
└────────────────────────┬────────────────────────────────────┘
                         ↓
┌─────────────────────────────────────────────────────────────┐
│ Popup App.tsx — handleOpenAutoLike() — KHÔNG ĐỔI            │
│ setLikeItems(items)                                          │
│ setLikeModalOpen(true)                                       │
└────────────────────────┬────────────────────────────────────┘
                         ↓
┌─────────────────────────────────────────────────────────────┐
│ AutoLikeModal component — THAY ĐỔI                          │
│                                                              │
│ [NEW] Grouping logic:                                        │
│   const grouped = items.reduce((acc, item) => {             │
│     const key = item.entityUrn || item.name || 'Unknown'    │
│     if (!acc[key]) acc[key] = []                            │
│     acc[key].push(item)                                     │
│     return acc                                              │
│   }, {})                                                    │
│                                                              │
│ [NEW] Render:                                                │
│   {Object.entries(grouped).map(([key, posts]) => (         │
│     <UserCheckbox key={key} name={...} count={posts.length}/>│
│   ))}                                                        │
└────────────────────────┬────────────────────────────────────┘
                         ↓
┌─────────────────────────────────────────────────────────────┐
│ User clicks SUBMIT                                           │
└────────────────────────┬────────────────────────────────────┘
                         ↓
┌─────────────────────────────────────────────────────────────┐
│ handleSubmitAutoLike() — THAY ĐỔI                           │
│                                                              │
│ [NEW] Flatten selected users:                                │
│   const selectedPosts = Object.entries(grouped)             │
│     .filter(([key, _]) => likeSelected[key])                │
│     .flatMap(([_, posts]) => posts)                         │
│                                                              │
│ [NEW] Log:                                                   │
│   pushLog(`▶ Auto Like — ${selectedPosts.length} bài        │
│             (${selectedUserCount} users)`)                  │
│                                                              │
│ sendToTab({                                                  │
│   type: 'START_AUTO_LIKE_RUN',                              │
│   items: selectedPosts, // LikeableItem[] — KHÔNG ĐỔI       │
│   delayBaseMs, delayJitterMs                                │
│ })                                                           │
└────────────────────────┬────────────────────────────────────┘
                         ↓
┌─────────────────────────────────────────────────────────────┐
│ Content Script (content.ts) — KHÔNG ĐỔI                     │
│ runAutoLike(items, delayBaseMs, delayJitterMs)              │
│ → likePost() loop → SDUI/GraphQL API                        │
└─────────────────────────────────────────────────────────────┘
```

### 2.2. Grouping Logic

**Key generation:**
```typescript
function getUserKey(item: LikeableItem): string {
  return item.entityUrn || item.name || 'Unknown'
}
```

**Priority:**
1. `entityUrn` — LinkedIn unique ID (ví dụ: `urn:li:fsd_profile:ACoAABcDE...`)
2. `name` — Họ tên người dùng (ví dụ: `Nguyễn Văn A`)
3. `'Unknown'` — fallback nếu cả 2 đều rỗng

**Trade-off:**
- ✅ **Accurate** nếu có `entityUrn` (unique)
- ⚠️ **Merge conflict** nếu 2 người khác nhau cùng tên nhưng không có `entityUrn` (chấp nhận được — rare case)

### 2.3. Data Structures

**Grouped data:**
```typescript
type GroupedUsers = Record<string, LikeableItem[]>

// Example:
{
  "urn:li:fsd_profile:ACoAABcDE...": [
    { rowIndex: 0, name: "Nguyễn Văn A", url: "...", activityId: "747..." },
    { rowIndex: 0, name: "Nguyễn Văn A", url: "...", activityId: "748..." },
    { rowIndex: 0, name: "Nguyễn Văn A", url: "...", activityId: "749..." }
  ],
  "urn:li:fsd_profile:ACoXXX...": [
    { rowIndex: 1, name: "Trần Thị B", url: "...", activityId: "750..." },
    { rowIndex: 1, name: "Trần Thị B", url: "...", activityId: "751..." }
  ]
}
```

**Selection state:**
```typescript
// Before (by post index):
likeSelected: Record<number, boolean>
// { 0: true, 1: true, 2: false, ... }

// After (by user key):
likeSelected: Record<string, boolean>
// { "urn:li:fsd_profile:ACoAABcDE...": true, "urn:li:fsd_profile:ACoXXX...": false }
```

---

## 3. UI Changes

### 3.1. AutoLikeModal — Before

```tsx
<div style={modalBody}>
  {items.map((item, i) => (
    <label key={i}>
      <input type="checkbox" checked={selected[i]} onChange={() => onToggle(i)} />
      <div>
        {item.name && <div>{item.name}</div>}
        <div>row #{item.rowIndex} · {item.entityUrn.slice(0,30)}...</div>
        <div>{item.snippet}</div>
        <a href={item.url}>{item.url}</a>
      </div>
    </label>
  ))}
</div>
```

**Issues:**
- Mỗi bài viết = 1 checkbox → cluttered UI
- Snippet/URL hiển thị → chiếm nhiều chỗ
- User phải scroll nhiều

### 3.2. AutoLikeModal — After

```tsx
<div style={modalBody}>
  {Object.entries(grouped).map(([key, posts]) => {
    const displayName = posts[0].name || posts[0].entityUrn.slice(0, 30) || 'Unknown User'
    return (
      <label key={key}>
        <input type="checkbox" checked={selected[key]} onChange={() => onToggle(key)} />
        <div>
          <div style={userName}>{displayName}</div>
          <div style={postCount}>{posts.length} bài viết</div>
        </div>
      </label>
    )
  })}
</div>
```

**Improvements:**
- ✅ Gọn gàng: 3 users = 3 checkboxes (thay vì 9)
- ✅ Clear intent: "Chọn user này = like tất cả bài của họ"
- ✅ Dễ scan: Tên user + số bài

### 3.3. Visual Mockup

**Before (9 items from 3 users):**
```
┌─────────────────────────────────────────────────┐
│ Chọn bài viết để LIKE (9/9)                     │
├─────────────────────────────────────────────────┤
│ ☑ Nguyễn Văn A                                  │
│   row #0 · urn:li:fsd_profile:ACoAABcDE...     │
│   Bài 1 content snippet...                      │
│   https://linkedin.com/feed/update/...          │
├─────────────────────────────────────────────────┤
│ ☑ Nguyễn Văn A                                  │
│   row #0 · urn:li:fsd_profile:ACoAABcDE...     │
│   Bài 2 content snippet...                      │
│   https://linkedin.com/feed/update/...          │
├─────────────────────────────────────────────────┤
│ ☑ Nguyễn Văn A                                  │
│   row #0 · urn:li:fsd_profile:ACoAABcDE...     │
│   Bài 3 content snippet...                      │
│   https://linkedin.com/feed/update/...          │
├─────────────────────────────────────────────────┤
│ ☑ Trần Thị B                                    │
│   ... (repeat 3 more items)                     │
├─────────────────────────────────────────────────┤
│ ☑ Lê Văn C                                      │
│   ... (repeat 3 more items)                     │
└─────────────────────────────────────────────────┘
```

**After (3 users):**
```
┌─────────────────────────────────────────────────┐
│ Chọn user để LIKE (3/3)                         │
├─────────────────────────────────────────────────┤
│ ☑ Nguyễn Văn A                                  │
│   3 bài viết                                     │
├─────────────────────────────────────────────────┤
│ ☑ Trần Thị B                                    │
│   3 bài viết                                     │
├─────────────────────────────────────────────────┤
│ ☐ Lê Văn C                                      │
│   3 bài viết                                     │
└─────────────────────────────────────────────────┘
```

---

## 4. Implementation Details

### 4.1. Component Changes

**File:** `src/popup/App.tsx`

#### 4.1.1. AutoLikeModal Props (KHÔNG ĐỔI)

```typescript
interface AutoLikeModalProps {
  items: LikeableItem[]
  selected: Record<string, boolean>  // THAY ĐỔI: number → string
  onToggle: (key: string) => void    // THAY ĐỔI: number → string
  delayBase: string
  onDelayBaseChange: (v: string) => void
  delayJitter: string
  onDelayJitterChange: (v: string) => void
  onCancel: () => void
  onSubmit: () => void
}
```

#### 4.1.2. AutoLikeModal Body Logic

```typescript
function AutoLikeModal({ items, selected, onToggle, ... }: AutoLikeModalProps) {
  // [NEW] Group items by user
  const grouped = items.reduce((acc, item) => {
    const key = item.entityUrn || item.name || 'Unknown'
    if (!acc[key]) acc[key] = []
    acc[key].push(item)
    return acc
  }, {} as Record<string, LikeableItem[]>)

  // [NEW] Count selected users
  const selectedCount = Object.keys(grouped).filter(key => selected[key]).length

  return (
    <div style={modalOverlay}>
      <div style={modalContent}>
        {/* Header */}
        <div style={modalHeader}>
          Chọn user để LIKE ({selectedCount}/{Object.keys(grouped).length})
        </div>

        {/* Body */}
        <div style={modalBody}>
          {Object.keys(grouped).length === 0 && (
            <div style={emptyState}>Không tìm thấy bài viết nào có thể like.</div>
          )}

          {Object.entries(grouped).map(([key, posts]) => {
            const displayName = posts[0].name || posts[0].entityUrn.slice(0, 30) || 'Unknown User'
            return (
              <label key={key} style={userRow}>
                <input
                  type="checkbox"
                  checked={!!selected[key]}
                  onChange={() => onToggle(key)}
                  style={checkbox}
                />
                <div style={userInfo}>
                  <div style={userName}>{displayName}</div>
                  <div style={postCount}>{posts.length} bài viết</div>
                </div>
              </label>
            )
          })}
        </div>

        {/* Footer (delay config + buttons) — KHÔNG ĐỔI */}
        <div style={modalFooter}>...</div>
      </div>
    </div>
  )
}
```

#### 4.1.3. handleOpenAutoLike (THAY ĐỔI nhỏ)

```typescript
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

    // [NEW] Initialize selection state by user key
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
```

#### 4.1.4. handleSubmitAutoLike (THAY ĐỔI)

```typescript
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
  sendToTab({ type: 'START_AUTO_LIKE_RUN', items: selectedPosts, delayBaseMs, delayJitterMs })
    .catch(err => { setLikeStatus('error'); pushLog({ level: 'error', source: 'like', text: err.message, ts: Date.now() }) })
}, [likeItems, likeSelected, likeDelayBase, likeDelayJitter, sendToTab, pushLog])
```

### 4.2. Styles

**New styles:**
```typescript
const s = {
  // ... existing styles

  // Modal styles
  userRow: {
    display: 'flex',
    gap: '8px',
    alignItems: 'center',
    padding: '8px 0',
    borderBottom: '1px solid var(--border)',
    cursor: 'pointer'
  },
  checkbox: {
    marginTop: 0,
    flexShrink: 0
  },
  userInfo: {
    flex: 1,
    minWidth: 0
  },
  userName: {
    color: 'var(--text)',
    fontSize: '12px',
    fontWeight: 600,
    marginBottom: '2px'
  },
  postCount: {
    color: 'var(--dim)',
    fontSize: '10px'
  },
  emptyState: {
    color: 'var(--dim)',
    fontSize: '12px',
    padding: '10px 0',
    textAlign: 'center' as const
  }
}
```

---

## 5. Edge Cases

### 5.1. No items
**Scenario:** Sheet không có bài viết nào có `[linkPost: ...]`

**Behavior:**
- Modal hiển thị: "Không tìm thấy bài viết nào có thể like."
- Submit button disabled

### 5.2. Empty name + entityUrn
**Scenario:** Item có `name = ''` và `entityUrn = ''`

**Behavior:**
- Key = `'Unknown'`
- DisplayName = `'Unknown User'`
- Tất cả items không có name/entityUrn sẽ bị merge vào cùng 1 group

### 5.3. Duplicate names, no entityUrn
**Scenario:** 2 người khác nhau cùng tên "Nguyễn Văn A", nhưng không có `entityUrn`

**Behavior:**
- Bị merge thành 1 group
- User sẽ like bài viết của cả 2 người
- **Trade-off chấp nhận được** — rare case, và entityUrn thường luôn có từ LinkedIn crawl

### 5.4. Mixed urnType (activity vs ugcPost)
**Scenario:** Cùng 1 user có bài viết với `urnType: 'activity'` và `urnType: 'ugcPost'`

**Behavior:**
- Vẫn group vào cùng 1 user
- Content script sẽ gọi đúng API tùy `urnType` cho từng bài

### 5.5. Selection persistence
**Scenario:** User mở modal, chọn 2/3 users, đóng modal, mở lại

**Behavior:**
- Selection state bị reset (re-init tất cả users = checked)
- **Expected** — modal không persist state giữa các lần mở

---

## 6. Testing Plan

### 6.1. Unit Testing (Manual)

**Test 1: Normal grouping**
- Input: 9 items từ 3 users (3 bài/user)
- Expected: 3 checkboxes, mỗi checkbox hiển thị "User Name · 3 bài viết"

**Test 2: Select 1 user**
- Input: Tick 1/3 users, click Submit
- Expected: Content script nhận 3 items, log "3 bài đã chọn (1 users)"

**Test 3: Select all users**
- Input: Tick 3/3 users, click Submit
- Expected: Content script nhận 9 items, log "9 bài đã chọn (3 users)"

**Test 4: No items**
- Input: Sheet không có bài viết
- Expected: Modal hiển thị "Không tìm thấy bài viết nào có thể like."

**Test 5: Unknown user**
- Input: Items không có name/entityUrn
- Expected: Hiển thị "Unknown User · X bài viết"

### 6.2. Integration Testing

**Test 1: End-to-end Like flow**
- Setup: Sheet có 3 users, mỗi user 3 bài
- Steps:
  1. Click "AUTO LIKE"
  2. Modal mở, chọn 2/3 users
  3. Click Submit
  4. Content script gọi LinkedIn API cho 6 bài (2 users × 3 bài)
- Expected: Terminal log hiển thị "6 bài đã chọn (2 users)", sau đó "[1/6] Like → ..."

**Test 2: Error handling**
- Setup: Sheet ID invalid
- Steps:
  1. Click "AUTO LIKE"
  2. Background trả về error
- Expected: likeStatus = 'error', log "✗ Sheets API HTTP 404 — ..."

### 6.3. Regression Testing

**Checklist:**
- [ ] Auto Comment modal vẫn hoạt động bình thường (không bị ảnh hưởng)
- [ ] Terminal logs vẫn hiển thị đúng (source 'like', color accent2)
- [ ] Delay config vẫn hoạt động (delayBase, delayJitter)
- [ ] LinkedIn API calls vẫn đúng (SDUI → fallback GraphQL)

---

## 7. Deployment

### 7.1. Files Changed

- `src/popup/App.tsx` — AutoLikeModal component, handleOpenAutoLike, handleSubmitAutoLike

### 7.2. Files NOT Changed

- `src/lib/directSheet.ts` — readLikeableItems() unchanged
- `src/background/service-worker.ts` — START_AUTO_LIKE_FETCH unchanged
- `src/content/content.ts` — runAutoLike(), likePost() unchanged
- `manifest.json` — permissions unchanged

### 7.3. Migration

**No migration needed** — state không persist giữa sessions, UI change only

### 7.4. Rollback Plan

**Rollback:** Revert `src/popup/App.tsx` về commit trước đó

```bash
git log --oneline -5
git revert <commit_hash>
```

---

## 8. Future Enhancements

**Out-of-scope cho v1, có thể làm sau:**

1. **Expand/collapse user details**
   - Click vào user → hiển thị danh sách 3 bài viết bên dưới
   - Cho phép deselect từng bài riêng lẻ

2. **Filter/search users**
   - Input box "Tìm user..."
   - Filter danh sách users theo tên

3. **Persist selection state**
   - Lưu selection vào `chrome.storage.local`
   - Restore khi mở lại modal

4. **Batch limit**
   - Giới hạn số users có thể chọn cùng lúc
   - Warning nếu chọn quá nhiều (để tránh rate limit LinkedIn)

5. **Apply to Auto Comment**
   - Tương tự Auto Like, nhóm theo user cho Auto Comment

---

## 9. Success Metrics

**Pre-launch:**
- [ ] Code review passed
- [ ] Manual testing passed (all test cases)
- [ ] No console errors in browser DevTools

**Post-launch:**
- Measure: Số click để chọn tất cả bài của 3 users
  - Before: 9 clicks (9 checkboxes)
  - After: 3 clicks (3 checkboxes)
  - **Expected improvement: 67% reduction**

- Measure: Terminal log rõ ràng hơn
  - Before: "▶ Auto Like — 9 bài đã chọn"
  - After: "▶ Auto Like — 9 bài đã chọn (3 users)"
  - **Expected: User hiểu rõ hơn action sắp thực hiện**

---

## 10. Risks & Mitigations

| Risk | Impact | Probability | Mitigation |
|------|--------|-------------|------------|
| Merge conflict (duplicate names) | User like nhầm bài viết của người khác | Low | `entityUrn` thường luôn có từ LinkedIn crawl → unique key |
| Empty name + entityUrn | Items bị merge vào "Unknown" group | Low | Sheet crawl thường có đầy đủ metadata |
| UI too simple | User muốn xem chi tiết bài viết trước khi like | Medium | Future enhancement: expand/collapse |
| Regression on Auto Comment | Auto Comment bị ảnh hưởng | Low | Auto Comment dùng component riêng → không conflict |

---

## 11. References

- Original design doc: `AUTO_LIKE_ARCHITECTURE.md`
- Related code:
  - `src/popup/App.tsx` (lines 632-746) — AutoLikeModal
  - `src/lib/directSheet.ts` (lines 68-125) — readLikeableItems
  - `src/content/content.ts` (lines 326-424) — runAutoLike, likePost

---

**Approved by:** User  
**Implementation date:** 2026-07-07
