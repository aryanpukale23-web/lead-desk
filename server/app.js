import express from 'express';
import { createMailer } from './lib/mailer.js';
import { leadScope } from './lib/access.js';
import { runDigest } from './lib/digest.js';

const TEAMS = ['sales', 'accounts'];
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

function todayWindowIST(now) {
  const ymd = new Date(now.getTime() + IST_OFFSET_MS).toISOString().slice(0, 10);
  return {
    start: new Date(`${ymd}T00:00:00+05:30`).toISOString(),
    end: new Date(`${ymd}T23:59:59.999+05:30`).toISOString(),
  };
}

function isUniqueConstraintError(err) {
  return err?.errcode === 2067 || err?.code === 'SQLITE_CONSTRAINT_UNIQUE' || /UNIQUE constraint failed/i.test(err?.message ?? '');
}

export function createApp({ db, mailer = createMailer(db), clock = () => new Date() } = {}) {
  const app = express();
  app.use(express.json());

  function currentUser(req) {
    const id = Number(req.get('x-user-id'));
    if (!id) return null;
    return db.prepare('SELECT * FROM users WHERE id = ?').get(id) ?? null;
  }

  function requireUser(req, res, next) {
    const user = currentUser(req);
    if (!user) return res.status(401).json({ error: 'Not signed in' });
    req.user = user;
    next();
  }

  app.get('/api/health', (req, res) => res.json({ ok: true }));

  app.get('/api/users', (req, res) => {
    res.json(db.prepare('SELECT id, name, role, team FROM users ORDER BY id').all());
  });

  // Public enquiry form.
  app.post('/api/leads', async (req, res) => {
    const { name, email, phone, message, team, submission_id } = req.body ?? {};
    if (!name?.trim() || !email?.includes('@') || !message?.trim()) {
      return res.status(400).json({ error: 'Name, a valid email and a message are required' });
    }
    const leadTeam = TEAMS.includes(team) ? team : 'sales';
    const cleanSubmissionId = typeof submission_id === 'string' && submission_id.trim() ? submission_id.trim() : null;
    const createdAt = clock().toISOString();

    let leadId;
    try {
      const result = db
        .prepare(
          'INSERT INTO leads (name, email, phone, message, team, submission_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(name.trim(), email.trim(), phone ?? null, message.trim(), leadTeam, cleanSubmissionId, createdAt);
      leadId = Number(result.lastInsertRowid);
    } catch (err) {
      if (cleanSubmissionId && isUniqueConstraintError(err)) {
        const existing = db.prepare('SELECT id FROM leads WHERE submission_id = ?').get(cleanSubmissionId);
        return res.status(200).json({ id: existing.id, duplicate: true });
      }
      throw err;
    }

    await mailer.send({
      to: email.trim(),
      subject: 'Thanks for your enquiry',
      body: `Hi ${name.trim()}, thanks for getting in touch. Our ${leadTeam} team will reply shortly.`,
    });

    res.status(201).json({ id: leadId });
  });

  app.get('/api/stats', (req, res) => {
    const { start, end } = todayWindowIST(clock());
    const { count } = db
      .prepare('SELECT COUNT(*) AS count FROM leads WHERE created_at >= ? AND created_at <= ?')
      .get(start, end);
    res.json({ leadsToday: count });
  });

  app.get('/api/leads', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const rows = db
      .prepare(
        `SELECT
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
         ORDER BY leads.created_at DESC`,
      )
      .all(...scope.params);

    res.json(rows);
  });

  app.get('/api/leads/:id', requireUser, (req, res) => {
    const scope = leadScope(req.user);
    const lead = db
      .prepare(`SELECT * FROM leads WHERE leads.id = ? AND (${scope.where})`)
      .get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const notes = db
      .prepare(
        `SELECT notes.id, notes.content AS text, notes.created_at, users.name AS author
         FROM notes JOIN users ON users.id = notes.author_id
         WHERE notes.lead_id = ? ORDER BY notes.created_at`,
      )
      .all(lead.id);

    res.json({ ...lead, notes });
  });

  app.post('/api/leads/:id/notes', requireUser, (req, res) => {
    const text = req.body?.text?.trim();
    if (!text) return res.status(400).json({ error: 'Note text is required' });
    const scope = leadScope(req.user);
    const lead = db
      .prepare(`SELECT id FROM leads WHERE leads.id = ? AND (${scope.where})`)
      .get(Number(req.params.id), ...scope.params);
    if (!lead) return res.status(404).json({ error: 'Lead not found' });

    const result = db
      .prepare('INSERT INTO notes (lead_id, author_id, body, content) VALUES (?, ?, ?, ?)')
      .run(lead.id, req.user.id, text, text);
    res.status(201).json({ id: Number(result.lastInsertRowid) });
  });

  // Called by the scheduler every morning at 9:00 AM IST.
  app.post('/api/internal/digest', async (req, res) => {
    res.json(await runDigest(db, mailer, clock()));
  });

  return app;
}
