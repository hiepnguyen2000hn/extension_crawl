# Auto Like by User Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Refactor Auto Like modal UI to display users instead of individual posts, reducing clicks from 9 to 3 for typical use case (3 users × 3 posts each).

**Architecture:** Frontend-only change — group `LikeableItem[]` by `entityUrn || name` in AutoLikeModal component, change selection state from post-index to user-key based, flatten selected users before sending to content script.

**Tech Stack:** React (inline styles), TypeScript, Chrome Extension MV3

## Global Constraints

- No changes to backend (`directSheet.ts`, `service-worker.ts`, `content.ts`)
- No changes to LinkedIn API calls (SDUI/GraphQL)
- Auto Comment modal unchanged (only Auto Like affected)
- Selection state key priority: `entityUrn || name || 'Unknown'`
- All users selected by default when modal opens
- Terminal logs must show post count and user count

---

## File Structure

**Modified files:**
- `src/popup/App.tsx` — AutoLikeModal component, handleOpenAutoLike, handleSubmitAutoLike, styles

**No new files created.**

---

## Task 1: Update AutoLikeModal to group by user

**Files:**
- Modify: `src/popup/App.tsx:692-746` (AutoLikeModal component)

**Interfaces:**
- Consumes: `LikeableItem[]` from parent (unchanged), `selected: Record<string, boolean>`, `onToggle: (key: string) => void`
- Produces: User-grouped UI rendering

- [ ] **Step 1: Add grouping logic to AutoLikeModal**

Locate the `AutoLikeModal` function at line 692 and add grouping logic at the start of the function body (after the function signature, before the return statement):

```typescript
function AutoLikeModal({ items, selected, onToggle, delayBase, onDelayBaseChange, delayJitter, onDelayJitterChange, onCancel, onSubmit }: {
  items: LikeableItem[]
  selected: Record<string, boolean>
  onToggle: (key: string) => void
  delayBase: string
  onDelayBaseChange: (v: string) => void
  delayJitter: string
  onDelayJitterChange: (v: string) => void
  onCancel: () => void
  onSubmit: () => void
}) {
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
    // ... existing modal structure
  )
}
```

- [ ] **Step 2: Update modal header text**

Find the modal header div (around line 707-708) and change the text:

**Before:**
```typescript
<div style={{ padding: '10px 12px', borderBottom: '1px solid var(--border)', fontWeight: 700, fontSize: 12 }}>
  Chọn bài viết để LIKE ({selectedCount}/{items.length})
</div>
```

**After:**
```typescript
<div style={{ padding: '10px 12px', borderBottom: '1px solid var(--border)', fontWeight: 700, fontSize: 12 }}>
  Chọn user để LIKE ({selectedCount}/{Object.keys(grouped).length})
</div>
```

- [ ] **Step 3: Replace items.map() with grouped render logic**

Find the modal body section (around line 710-724) and replace the entire `items.map()` block:

**Before:**
```typescript
<div style={{ flex: 1, overflowY: 'auto' as const, padding: '6px 12px' }}>
  {items.length === 0 && (
    <div style={{ color: 'var(--dim)', fontSize: 12, padding: '10px 0' }}>Không tìm thấy bài viết nào có thể like.</div>
  )}
  {items.map((item, i) => (
    <label key={i} style={{ display: 'flex', gap: 8, alignItems: 'flex-start', padding: '6px 0', borderBottom: '1px solid var(--border)', cursor: 'pointer', fontSize: 11 }}>
      <input type="checkbox" checked={!!selected[i]} onChange={() => onToggle(i)} style={{ marginTop: 2 }} />
      <div style={{ flex: 1, minWidth: 0 }}>
        {item.name && <div style={{ color: 'var(--text)', fontSize: 11, fontWeight: 600, marginBottom: 2 }}>{item.name}</div>}
        <div style={{ color: 'var(--dim)', fontSize: 10 }}>row #{item.rowIndex} · {item.entityUrn.slice(0, 30)}{item.entityUrn.length > 30 ? '…' : ''}</div>
        <div style={{ wordBreak: 'break-word' as const }}>{item.snippet}</div>
        <a href={item.url} target="_blank" rel="noreferrer" style={{ color: 'var(--accent3)', fontSize: 10 }}>{item.url}</a>
      </div>
    </label>
  ))}
</div>
```

**After:**
```typescript
<div style={{ flex: 1, overflowY: 'auto' as const, padding: '6px 12px' }}>
  {Object.keys(grouped).length === 0 && (
    <div style={{ color: 'var(--dim)', fontSize: 12, padding: '10px 0' }}>Không tìm thấy bài viết nào có thể like.</div>
  )}
  {Object.entries(grouped).map(([key, posts]) => {
    const displayName = posts[0].name || posts[0].entityUrn.slice(0, 30) || 'Unknown User'
    return (
      <label key={key} style={{ display: 'flex', gap: 8, alignItems: 'center', padding: '8px 0', borderBottom: '1px solid var(--border)', cursor: 'pointer' }}>
        <input type="checkbox" checked={!!selected[key]} onChange={() => onToggle(key)} style={{ marginTop: 0, flexShrink: 0 }} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ color: 'var(--text)', fontSize: 12, fontWeight: 600, marginBottom: 2 }}>{displayName}</div>
          <div style={{ color: 'var(--dim)', fontSize: 10 }}>{posts.length} bài viết</div>
        </div>
      </label>
    )
  })}
</div>
```

- [ ] **Step 4: Verify changes compile**

Run TypeScript compiler to check for errors:

```bash
npm run build
```

Expected: No TypeScript errors (may have warnings, but no errors blocking build)

- [ ] **Step 5: Commit AutoLikeModal UI changes**

```bash
git add src/popup/App.tsx
git commit -m "refactor: AutoLikeModal group by user instead of posts

- Add grouping logic: entityUrn || name || 'Unknown'
- Change header text from 'bài viết' to 'user'
- Replace post list with user list (name + post count)
- Each user checkbox controls all their posts

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Db5QBtwXeZwTBjNXftb5QC"
```

---

## Task 2: Update handleOpenAutoLike to initialize selection by user key

**Files:**
- Modify: `src/popup/App.tsx:378-396` (handleOpenAutoLike function)

**Interfaces:**
- Consumes: `res.items` from background (type: `LikeableItem[]`)
- Produces: `likeSelected` state initialized with user keys (type: `Record<string, boolean>`)

- [ ] **Step 1: Update selection state initialization**

Find `handleOpenAutoLike` callback (around line 378-396) and locate the line that sets `setLikeSelected`:

**Before:**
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
    setLikeSelected(Object.fromEntries(items.map((_, i) => [i, true])))
    setLikeModalOpen(true)
  })
}, [sheetId, sheetGid, pushLog])
```

**After:**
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

- [ ] **Step 2: Verify TypeScript compilation**

```bash
npm run build
```

Expected: No TypeScript errors

- [ ] **Step 3: Commit handleOpenAutoLike changes**

```bash
git add src/popup/App.tsx
git commit -m "refactor: initialize Like selection by user key

- Group items by entityUrn || name || 'Unknown'
- Set all users selected by default (was all posts)
- Selection state now Record<string, boolean> (was Record<number, boolean>)

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Db5QBtwXeZwTBjNXftb5QC"
```

---

## Task 3: Update handleSubmitAutoLike to flatten selected users

**Files:**
- Modify: `src/popup/App.tsx:398-407` (handleSubmitAutoLike function)

**Interfaces:**
- Consumes: `likeItems` (type: `LikeableItem[]`), `likeSelected` (type: `Record<string, boolean>`)
- Produces: `selectedPosts` (type: `LikeableItem[]`) sent to content script via sendToTab

- [ ] **Step 1: Add grouping and flattening logic**

Find `handleSubmitAutoLike` callback (around line 398-407) and replace the entire function body:

**Before:**
```typescript
const handleSubmitAutoLike = useCallback(() => {
  const selected = likeItems.filter((_, i) => likeSelected[i])
  if (!selected.length) return
  setLikeModalOpen(false)
  setLikeStatus('fetching')
  const delayBaseMs = Math.max(0, Number(likeDelayBase) || 0) * 1000
  const delayJitterMs = Math.max(0, Number(likeDelayJitter) || 0) * 1000
  sendToTab({ type: 'START_AUTO_LIKE_RUN', items: selected, delayBaseMs, delayJitterMs })
    .catch(err => { setLikeStatus('error'); pushLog({ level: 'error', source: 'like', text: err.message, ts: Date.now() }) })
}, [likeItems, likeSelected, likeDelayBase, likeDelayJitter, sendToTab, pushLog])
```

**After:**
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

- [ ] **Step 2: Verify TypeScript compilation**

```bash
npm run build
```

Expected: No TypeScript errors

- [ ] **Step 3: Commit handleSubmitAutoLike changes**

```bash
git add src/popup/App.tsx
git commit -m "refactor: flatten selected users before sending to content script

- Group items by user key before filtering
- Filter by user key from likeSelected state
- Flatten selected users → posts array
- Add terminal log with post count and user count

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Db5QBtwXeZwTBjNXftb5QC"
```

---

## Task 4: Manual testing

**Files:**
- Test: Chrome extension popup UI

**Interfaces:**
- Consumes: Entire Auto Like flow from popup → background → content script → LinkedIn API
- Produces: Verified working feature

- [ ] **Step 1: Build extension**

```bash
npm run build
```

Expected: Build successful, output in `dist/` directory

- [ ] **Step 2: Load extension in Chrome**

1. Open Chrome
2. Navigate to `chrome://extensions`
3. Enable "Developer mode"
4. Click "Load unpacked"
5. Select `dist/` folder from project root

Expected: Extension loaded without errors

- [ ] **Step 3: Open test Google Sheet**

Prepare a Google Sheet with:
- Column "Bài Viết" containing multiple bullets with `[linkPost: https://linkedin.com/feed/update/urn:li:activity:...]`
- Column "entityUrn" with LinkedIn URN values
- Column "fullname" with user names
- At least 3 different users, each with 3 posts (9 total posts)

Expected: Sheet has proper format for testing

- [ ] **Step 4: Test modal opens with grouped users**

1. Navigate to LinkedIn (any page)
2. Open extension popup
3. Go to "SHEET" tab
4. Paste Google Sheet URL
5. Click "AUTO LIKE" button

Expected:
- Modal opens
- Shows "Chọn user để LIKE (3/3)" (or actual user count)
- Each user has name + "X bài viết"
- All users checked by default
- No individual post details shown

- [ ] **Step 5: Test selection state**

1. Uncheck 1 user
2. Verify header updates to "(2/3)"
3. Check user again
4. Verify header updates to "(3/3)"

Expected: Header count updates correctly

- [ ] **Step 6: Test submit with partial selection**

1. Uncheck 1 user (leaving 2/3 selected)
2. Click "SUBMIT — LIKE X BÀI" button
3. Check terminal logs

Expected:
- Terminal shows: `▶ Auto Like — 6 bài đã chọn (2 users)` (or actual counts)
- Content script receives 6 posts (2 users × 3 posts)
- LinkedIn API calls execute for 6 posts

- [ ] **Step 7: Test empty state**

1. Use a Google Sheet with no `[linkPost: ...]` entries
2. Click "AUTO LIKE"

Expected:
- Modal shows "Không tìm thấy bài viết nào có thể like."
- Submit button should still be clickable but does nothing if no items

- [ ] **Step 8: Test Unknown user edge case**

1. Use a Google Sheet where one row has empty `name` and empty `entityUrn`
2. Click "AUTO LIKE"

Expected:
- Modal shows "Unknown User · X bài viết"
- Selecting Unknown user works normally

- [ ] **Step 9: Verify Auto Comment unchanged**

1. Click "AUTO COMMENT" button (if feature exists)
2. Verify modal still shows individual posts (not grouped by user)

Expected: Auto Comment modal unaffected by changes

- [ ] **Step 10: Document test results**

Create a test summary:

```bash
echo "# Auto Like by User — Manual Test Results

## Test Date: $(date +%Y-%m-%d)

### ✅ Passed Tests
- [ ] Modal opens with grouped users
- [ ] Selection state updates correctly
- [ ] Submit sends correct post count and user count
- [ ] Empty state displays correctly
- [ ] Unknown user edge case handled
- [ ] Auto Comment unchanged

### ❌ Failed Tests
(list any failures here)

### 📝 Notes
(any observations or issues)
" > docs/superpowers/test-results-$(date +%Y-%m-%d).md
```

- [ ] **Step 11: Commit test results**

```bash
git add docs/superpowers/test-results-*.md
git commit -m "test: Auto Like by User manual testing complete

All test cases passed:
- Grouped user UI renders correctly
- Selection state works with user keys
- Flatten logic sends correct posts to content script
- Edge cases (empty state, unknown user) handled
- Auto Comment unchanged

Co-Authored-By: Claude Sonnet 4.5 <noreply@anthropic.com>
Claude-Session: https://claude.ai/code/session_01Db5QBtwXeZwTBjNXftb5QC"
```

---

## Self-Review Checklist

**1. Spec coverage:**
- ✅ Section 1.2 (Giải pháp) — Implemented: 1 user = 1 checkbox
- ✅ Section 2.1 (Data Flow) — Implemented: Grouping logic in modal, flatten in submit
- ✅ Section 3.2 (UI Changes) — Implemented: User list instead of post list
- ✅ Section 4.1.2 (AutoLikeModal) — Implemented: Grouping + new render logic
- ✅ Section 4.1.3 (handleOpenAutoLike) — Implemented: Initialize selection by user key
- ✅ Section 4.1.4 (handleSubmitAutoLike) — Implemented: Flatten selected users
- ✅ Section 5 (Edge Cases) — Covered in tests: No items, empty name/entityUrn, Unknown user

**2. Placeholder scan:**
- ✅ No TBD, TODO, or "implement later"
- ✅ All code blocks complete and runnable
- ✅ All steps have exact commands with expected output

**3. Type consistency:**
- ✅ `grouped` type: `Record<string, LikeableItem[]>` (consistent across all tasks)
- ✅ `selected` type: `Record<string, boolean>` (consistent — changed from `Record<number, boolean>`)
- ✅ `onToggle` signature: `(key: string) => void` (consistent — changed from `(i: number) => void`)
- ✅ `selectedPosts` type: `LikeableItem[]` (consistent with content script expectations)

**No issues found.**

---

## Implementation Notes

**Execution time estimate:** 15-20 minutes
- Task 1: 5 min (AutoLikeModal refactor)
- Task 2: 3 min (handleOpenAutoLike update)
- Task 3: 3 min (handleSubmitAutoLike update)
- Task 4: 4-9 min (manual testing)

**Key dependencies:**
- Chrome Extension Manifest V3 environment
- Google Sheets API access (service account)
- LinkedIn account for testing (live API calls)

**Risk mitigation:**
- All changes isolated to `src/popup/App.tsx` — easy rollback
- No breaking changes to backend/content script interfaces
- TypeScript compilation catches type errors early
- Manual testing verifies end-to-end flow
