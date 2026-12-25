# Incidents Report — Lead Desk

This document records the investigation, root cause, fix, and verification test for each of the six reported issues in Lead Desk.

All regression tests live in [`test/bugs.test.js`](test/bugs.test.js) and were run **before** applying fixes (reproducing every bug) and **after** applying fixes (verifying all 11 tests pass).

---

## Bug 1 — Daily Summary Missing Late-Night Leads

### Problem Description
> "Leads that come in late at night are missing from the next morning's summary."

### How I Investigated It
- Reviewed `server/lib/digest.js` and the production notes in `README.md`.
- `README.md` notes that the API runs on AWS Lambda in `ap-south-1` and a scheduler calls `POST /api/internal/digest` at 9:00 AM IST.
- Checked how `digestWindow(now)` constructs `start` and `end` timestamps for the previous IST day.

### Root Cause
In `server/lib/digest.js`:
```js
const start = new Date(`${ymd}T00:00:00`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```
`start` omitted the `+05:30` timezone offset, assuming the server's local timezone is IST. When the runtime timezone is UTC (as on AWS Lambda), `start` evaluates to `ymdT00:00:00.000Z` (05:30 AM IST) instead of `ymdT00:00:00+05:30` (`(ymd-1)T18:30:00.000Z`). Any lead arriving between **00:00 IST and 05:29:59.999 IST** (18:30–23:59 UTC the previous day) fell before `start` and was omitted from the digest.

### Fix Implemented
Updated `server/lib/digest.js` so `start` explicitly includes `+05:30`:
```js
const start = new Date(`${ymd}T00:00:00+05:30`);
const end = new Date(`${ymd}T23:59:59.999+05:30`);
```

### Test Added
- `Bug 1: daily summary window starts at IST midnight even under TZ=UTC` (runs `digestWindow` in a child process with `TZ=UTC`)
- `Bug 1: daily digest includes early-morning IST (late-night UTC) leads`

### Test Result
- **Before fix:** `Bug 1: daily summary window starts at IST midnight even under TZ=UTC` **FAILED** (start resolved to `2026-12-24T00:00:00.000Z` instead of `2026-12-23T18:30:00.000Z`).
- **After fix:** **PASSED**.

---

## Bug 2 — "Leads Today" Counter Drops Back to Zero

### Problem Description
> "The Leads today counter sometimes drops back to zero on the live site. It works fine on the developer's laptop."

### How I Investigated It
- Inspected `GET /api/stats` and `POST /api/leads` in `server/app.js`.
- Compared how the counter is stored against the AWS Lambda production model described in `README.md` (multiple concurrent instances that are frozen and shut down when idle).

### Root Cause
`server/app.js` stored `leadsToday` and `counterDay` in process memory:
```js
let leadsToday = 0;
let counterDay = clock().toDateString();
```
Locally, a single long-running process keeps this variable alive. In production on AWS Lambda, new/cold containers start with `leadsToday = 0`, and requests routed to different containers report inconsistent counts. Additionally, `counterDay` used the server's local timezone via `toDateString()` and `GET /api/stats` never reset on day rollover.

### Fix Implemented
- Removed the in-memory `leadsToday` and `counterDay` variables from `server/app.js`.
- Computed `GET /api/stats` directly from SQLite by counting leads whose `created_at` falls within the current IST day (`todayWindowIST(clock())`).
- Explicitly stored `created_at = clock().toISOString()` on `POST /api/leads` so timestamps are consistent and testable with an injected clock.

### Test Added
- `Bug 2: leadsToday counter persists across fresh app instances` (creates 2 leads on one app/DB instance, closes it, opens a fresh app instance against the same SQLite database, and asserts `GET /api/stats` returns `2`).

### Test Result
- **Before fix:** **FAILED** (second instance returned `0`).
- **After fix:** **PASSED**.

---

## Bug 3 — Slow Leads List

### Problem Description
> "The leads list takes several seconds to load now that we have a few hundred leads."

### How I Investigated It
- Read `GET /api/leads` in `server/app.js` and `README.md` (which notes each hosted SQLite query has ~10 ms network round-trip latency).

### Root Cause
`GET /api/leads` suffered from a classic **N+1 query problem**:
1. 1 query to fetch all leads.
2. Inside `leads.map(...)`, 1 query per lead to fetch the owner's name from `users`.
3. Inside `leads.map(...)`, 1 query per lead to count `notes`.

For 400 leads, that executes up to **801 sequential queries** (~8 seconds at 10 ms/query).

### Fix Implemented
- Replaced the loop of per-lead queries in `server/app.js` with a single SQL query using `LEFT JOIN users` and a grouped `LEFT JOIN` subquery for `notes_count`:
  ```sql
  SELECT
    leads.*,
    users.name AS owner_name,
    COALESCE(n.count, 0) AS notes_count
  FROM leads
  LEFT JOIN users ON users.id = leads.owner_id
  LEFT JOIN (
    SELECT lead_id, COUNT(*) AS count
    FROM notes
    GROUP BY lead_id
  ) n ON n.lead_id = leads.id
  WHERE ${scope.where}
  ORDER BY leads.created_at DESC
  ```
- Added migration `server/migrations/005_indexes_and_unique_submission.sql` with indexes `idx_notes_lead_id` and `idx_leads_created_at`.

### Test Added
- `Bug 3: listing leads uses a constant number of DB queries (no N+1)` (inserts 50 leads with notes and asserts `db.prepare` is called at most 2 times: 1 for `currentUser`, 1 for the leads query).

### Test Result
- **Before fix:** **FAILED** (over 100 queries for 50 leads).
- **After fix:** **PASSED** (constant 2 queries total).

---

## Bug 4 — Sales Manager Can See Accounts Team Leads

### Problem Description
> "A sales manager says she can see leads that belong to the Accounts team."

### How I Investigated It
- Inspected `server/lib/access.js` and every route in `server/app.js` that reads or mutates lead data.

### Root Cause
1. In `server/lib/access.js`, `leadScope(user)` grouped `manager` with `admin`:
   ```js
   if (user.role === 'admin' || user.role === 'manager') return { where: '1 = 1', params: [] };
   ```
   This gave managers unrestricted visibility across all teams, violating the documented rule (`manager - every lead in their team`).
2. `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js` did not apply `leadScope(req.user)` at all, allowing direct access to leads in other teams by ID.

### Fix Implemented
- Updated `server/lib/access.js` so managers are restricted to their own team:
  ```js
  if (user.role === 'admin') return { where: '1 = 1', params: [] };
  if (user.role === 'manager') {
    return { where: 'leads.team = ?', params: [user.team] };
  }
  ```
- Applied `leadScope(req.user)` to both `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js`.

### Test Added
- `Bug 4: manager can only see leads in their own team (list and detail)` (verifies a sales manager only receives sales leads from `GET /api/leads`, gets `404` for an accounts lead on `GET /api/leads/:id`, and gets `200` for a sales lead).

### Test Result
- **Before fix:** **FAILED** (sales manager saw both sales and accounts leads).
- **After fix:** **PASSED**.

---

## Bug 5 — Notes Empty After Database Migration

### Problem Description
> "After the latest database migration, the notes on every lead show up empty."

### How I Investigated It
- Read `server/migrations/001_init.sql`, `002_notes.sql`, and `003_notes_content.sql`.
- Checked `GET /api/leads/:id` and `POST /api/leads/:id/notes` in `server/app.js`.
- Verified the migration rules in `README.md` (`001` to `003` are already applied in production and must not be edited).

### Root Cause
In `server/migrations/003_notes_content.sql`:
```sql
ALTER TABLE notes ADD COLUMN content TEXT;
UPDATE notes SET content = body WHERE content IS NOT NULL;
```
After adding the new nullable `content` column, every existing row had `content = NULL`. Because the `UPDATE` mistakenly used `WHERE content IS NOT NULL` instead of `WHERE content IS NULL`, **zero rows were copied** from `body` to `content`. The app reads `notes.content AS text`, so all existing notes appeared empty.

### Fix Implemented
- Left `003_notes_content.sql` untouched (as required for already-applied production migrations).
- Added a new forward-only migration `server/migrations/004_backfill_notes_content.sql`:
  ```sql
  UPDATE notes SET content = body WHERE content IS NULL;
  ```
- Verified on the local `data/lead-desk.db`: `0` rows remain with `content IS NULL`.

### Test Added
- `Bug 5: migrations preserve pre-existing note bodies in notes.content` (applies `001` and `002`, inserts a note into `body`, then runs `migrate(db)` for `003+` and asserts `note.content` equals the original text).

### Test Result
- **Before fix:** **FAILED** (`note.content` was `null`).
- **After fix:** **PASSED**.

---

## Bug 6 — Duplicate Leads and Double Thank-You Emails

### Problem Description
> "Some people get our thank-you message twice, and their lead shows up twice in the list."

### How I Investigated It
- Inspected `POST /api/leads` in `server/app.js`, `leads` schema in `001_init.sql`, and `web/src/EnquiryForm.jsx`.

### Root Cause
1. `EnquiryForm.jsx` already sends a `submission_id` UUID, but the `leads.submission_id` column had **no unique constraint**, and `POST /api/leads` never checked for duplicates.
2. `POST /api/leads` called `await mailer.send(...)` **before** inserting the lead into the database. When a user double-tapped Send on a slow connection, two concurrent requests both sent thank-you emails and both inserted duplicate rows.
3. On the frontend, the Send button stayed enabled while the request was in flight, making accidental double submissions easy.

### Fix Implemented
1. Added a partial unique index in `server/migrations/005_indexes_and_unique_submission.sql`:
   ```sql
   CREATE UNIQUE INDEX IF NOT EXISTS idx_leads_submission_id
     ON leads(submission_id)
     WHERE submission_id IS NOT NULL;
   ```
   (Allows multiple `NULL` values for legacy callers while strictly deduplicating non-null `submission_id` values across concurrent requests and multiple Lambda instances.)
2. Reordered `POST /api/leads` in `server/app.js` to **insert first**, before sending email. On a unique constraint violation for `submission_id`, it returns `200` with `{ id: existing.id, duplicate: true }` **without** calling `mailer.send`.
3. Updated `web/src/EnquiryForm.jsx` to track `submitting` state, ignore repeat submits while in flight, and disable the Send button until the request finishes.

### Test Added
- `Bug 6: duplicate submission_id creates only one lead and sends one email` (fires two concurrent `POST /api/leads` requests with the same `submission_id` and asserts both return the same lead ID, `COUNT(*) FROM leads === 1`, and `COUNT(*) FROM outbox === 1`).

### Test Result
- **Before fix:** **FAILED** (2 leads inserted and 2 emails sent).
- **After fix:** **PASSED**.

---

## Final Verification

Command run:
```bash
node --test test/leads.test.js test/bugs.test.js
```

Result:
```
ℹ tests 11
ℹ suites 0
ℹ pass 11
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

Frontend build (`npm run build`) also succeeded cleanly.
