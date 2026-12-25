import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDb, migrate } from '../server/db.js';
import { createApp } from '../server/app.js';
import { createMailer } from '../server/lib/mailer.js';
import { digestWindow } from '../server/lib/digest.js';
import { startTestServer, addUser } from './helpers.js';

// Bug 1: Leads arriving between 00:00 and 05:29 IST (18:30-23:59 UTC prev day)
// must be included in the daily summary even when the server runs in UTC.
test('Bug 1: daily summary window starts at IST midnight even under TZ=UTC', () => {
  // 2026-12-25 09:00 AM IST === 2026-12-25T03:30:00.000Z
  const script = `
    import { digestWindow } from './server/lib/digest.js';
    const w = digestWindow(new Date('2026-12-25T03:30:00.000Z'));
    console.log(JSON.stringify({ ymd: w.ymd, start: w.start.toISOString(), end: w.end.toISOString() }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: process.cwd(),
    env: { ...process.env, TZ: 'UTC' },
    encoding: 'utf8',
  });
  const w = JSON.parse(out.trim());
  assert.equal(w.ymd, '2026-12-24');
  // 2026-12-24 00:00:00.000 IST === 2026-12-23T18:30:00.000Z
  assert.equal(w.start, '2026-12-23T18:30:00.000Z');
  // 2026-12-24 23:59:59.999 IST === 2026-12-24T18:29:59.999Z
  assert.equal(w.end, '2026-12-24T18:29:59.999Z');
});

test('Bug 1: daily digest includes early-morning IST (late-night UTC) leads', async () => {
  // Run digest at 2026-12-25 09:00 AM IST
  const t = await startTestServer({ clock: () => new Date('2026-12-25T03:30:00.000Z') });
  // Lead arrived at 2026-12-24 02:15 IST === 2026-12-23T20:45:00.000Z
  t.db
    .prepare('INSERT INTO leads (name, email, message, team, created_at) VALUES (?, ?, ?, ?, ?)')
    .run('Night Lead', 'night@mail.example', 'Late enquiry', 'sales', '2026-12-23T20:45:00.000Z');

  const res = await t.request('/api/internal/digest', { method: 'POST' });
  assert.equal(res.status, 200);
  assert.equal(res.body.date, '2026-12-24');
  assert.equal(res.body.count, 1);
  assert.equal(res.body.leads[0].email, 'night@mail.example');
  await t.close();
});

// Bug 2: "Leads today" counter must survive server restarts / separate instances
// and be computed from the database rather than in-memory state.
test('Bug 2: leadsToday counter persists across fresh app instances', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-test-'));
  const dbPath = join(dir, 'test.db');
  const now = new Date('2026-12-25T06:00:00.000Z'); // 11:30 AM IST

  try {
    // Instance 1 creates 2 leads
    const db1 = openDb(dbPath);
    migrate(db1);
    const app1 = createApp({ db: db1, mailer: createMailer(db1, { delayMs: 0 }), clock: () => now });
    const s1 = await new Promise((resolve) => {
      const s = app1.listen(0, () => resolve(s));
    });
    const base1 = `http://127.0.0.1:${s1.address().port}`;
    await fetch(`${base1}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'One', email: 'one@mail.example', message: 'Hi' }),
    });
    await fetch(`${base1}/api/leads`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name: 'Two', email: 'two@mail.example', message: 'Hello' }),
    });
    s1.closeAllConnections?.();
    await new Promise((r) => s1.close(r));
    db1.close();

    // Instance 2 simulates a cold start / different Lambda container reading the same DB
    const db2 = openDb(dbPath);
    migrate(db2);
    const app2 = createApp({ db: db2, mailer: createMailer(db2, { delayMs: 0 }), clock: () => now });
    const s2 = await new Promise((resolve) => {
      const s = app2.listen(0, () => resolve(s));
    });
    const base2 = `http://127.0.0.1:${s2.address().port}`;
    const res = await fetch(`${base2}/api/stats`);
    const body = await res.json();
    s2.closeAllConnections?.();
    await new Promise((r) => s2.close(r));
    db2.close();

    assert.equal(body.leadsToday, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Bug 3: GET /api/leads must avoid N+1 queries and execute a constant number of SQL queries
// regardless of how many leads exist.
test('Bug 3: listing leads uses a constant number of DB queries (no N+1)', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 1, role: 'admin', team: 'sales' });
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });

  const insertLead = t.db.prepare(
    'INSERT INTO leads (name, email, message, team, owner_id) VALUES (?, ?, ?, ?, ?)',
  );
  const insertNote = t.db.prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)');
  for (let i = 0; i < 50; i++) {
    const { lastInsertRowid } = insertLead.run(`Lead ${i}`, `lead${i}@mail.example`, 'Msg', 'sales', 2);
    insertNote.run(lastInsertRowid, 2, 'Note text', 'Note text');
  }

  let prepareCount = 0;
  const origPrepare = t.db.prepare.bind(t.db);
  t.db.prepare = (sql) => {
    prepareCount += 1;
    return origPrepare(sql);
  };

  const res = await t.request('/api/leads', { userId: 1 });
  t.db.prepare = origPrepare;

  assert.equal(res.status, 200);
  assert.equal(res.body.length, 50);
  assert.equal(res.body[0].owner_name, 'User 2');
  assert.equal(res.body[0].notes_count, 1);
  // Expect at most 2 queries (1 for currentUser, 1 for leads+owner+notes_count)
  assert.ok(prepareCount <= 2, `Expected <= 2 queries, got ${prepareCount}`);
  await t.close();
});

// Bug 4: A sales manager must only see leads belonging to their own team (sales),
// not leads belonging to accounts.
test('Bug 4: manager can only see leads in their own team (list and detail)', async () => {
  const t = await startTestServer();
  addUser(t.db, { id: 2, role: 'manager', team: 'sales' });

  const salesLead = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Sales Lead', email: 's@mail.example', message: 'Hi', team: 'sales' },
  });
  const accountsLead = await t.request('/api/leads', {
    method: 'POST',
    body: { name: 'Accounts Lead', email: 'a@mail.example', message: 'Invoice', team: 'accounts' },
  });

  const listRes = await t.request('/api/leads', { userId: 2 });
  assert.equal(listRes.status, 200);
  assert.deepEqual(
    listRes.body.map((l) => l.team),
    ['sales'],
  );

  // Direct access to another team's lead must also be blocked
  const detailRes = await t.request(`/api/leads/${accountsLead.body.id}`, { userId: 2 });
  assert.equal(detailRes.status, 404);

  const ownDetailRes = await t.request(`/api/leads/${salesLead.body.id}`, { userId: 2 });
  assert.equal(ownDetailRes.status, 200);

  await t.close();
});

// Bug 5: Existing notes written before migration 003 must still have their text
// in `content` after running all migrations.
test('Bug 5: migrations preserve pre-existing note bodies in notes.content', () => {
  const dir = mkdtempSync(join(tmpdir(), 'lead-desk-mig-'));
  const dbPath = join(dir, 'test.db');

  try {
    const db = openDb(dbPath);
    // Simulate production state right after 001 and 002 (before 003)
    execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
        import { readFileSync } from 'node:fs';
        import { openDb } from './server/db.js';
        const db = openDb(${JSON.stringify(dbPath)});
        db.exec('CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)');
        for (const f of ['001_init.sql', '002_notes.sql']) {
          db.exec(readFileSync('./server/migrations/' + f, 'utf8'));
          db.prepare('INSERT INTO schema_migrations (name, applied_at) VALUES (?, ?)').run(f, new Date().toISOString());
        }
        db.prepare("INSERT INTO users (id, name, email, role, team) VALUES (1, 'Asha', 'asha@test.example', 'admin', 'sales')").run();
        db.prepare("INSERT INTO leads (id, name, email, message, team) VALUES (1, 'Lead', 'l@test.example', 'Hi', 'sales')").run();
        db.prepare("INSERT INTO notes (lead_id, author_id, body) VALUES (1, 1, 'Important follow-up note')").run();
        db.close();
      `,
      ],
      { cwd: process.cwd() },
    );

    // Now run all remaining migrations (including 003 and any new fix migration)
    migrate(db);
    const note = db.prepare('SELECT body, content FROM notes WHERE id = 1').get();
    db.close();

    assert.equal(note.content, 'Important follow-up note');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// Bug 6: Concurrent duplicate submissions with the same submission_id must
// only create one lead and only send one thank-you email.
test('Bug 6: duplicate submission_id creates only one lead and sends one email', async () => {
  const t = await startTestServer();
  const payload = {
    name: 'Double Tapper',
    email: 'double@mail.example',
    message: 'Need a quote',
    submission_id: 'sub-12345',
  };

  // Send two concurrent requests (simulating a mobile double-tap on a slow connection)
  const [r1, r2] = await Promise.all([
    t.request('/api/leads', { method: 'POST', body: payload }),
    t.request('/api/leads', { method: 'POST', body: payload }),
  ]);

  assert.ok([200, 201].includes(r1.status));
  assert.ok([200, 201].includes(r2.status));
  assert.equal(r1.body.id, r2.body.id);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM leads').get().n, 1);
  assert.equal(t.db.prepare('SELECT COUNT(*) AS n FROM outbox').get().n, 1);
  await t.close();
});
