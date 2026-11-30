'use strict';
// Storage: Postgres when DATABASE_URL is set, otherwise a JSON file at data/db.json.
// Document tables (users, agents, calls, forms, submissions); each row is {id, owner keys, data, timestamps}.

const fs = require('fs');
const path = require('path');

const now = () => new Date().toISOString();
const copy = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const byNewest = (a, b) => (b.created_at || '').localeCompare(a.created_at || '');

// ---------------------------------------------------------------- file store

function fileStore(file) {
  let db = { users: {}, agents: {}, calls: {}, forms: {}, submissions: {}, bookings: {}, messages: {} };
  let timer = null;
  let writing = Promise.resolve();

  function flushNow() {
    const tmp = file + '.tmp';
    const data = JSON.stringify(db);
    writing = writing
      .then(async () => {
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        await fs.promises.writeFile(tmp, data);
        await fs.promises.rename(tmp, file);
      })
      .catch((err) => console.error('[store] write failed', err.message));
    return writing;
  }
  function persist() {
    if (timer) return;
    timer = setTimeout(() => {
      timer = null;
      flushNow();
    }, 150);
  }
  function put(table, row) {
    const prev = db[table][row.id];
    db[table][row.id] = { ...copy(row), created_at: prev?.created_at || row.created_at || now(), updated_at: now() };
    persist();
    return copy(db[table][row.id]);
  }

  return {
    kind: 'file',
    async init() {
      try {
        db = { users: {}, agents: {}, calls: {}, forms: {}, submissions: {}, bookings: {}, messages: {}, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
      } catch (err) {
        if (err.code !== 'ENOENT') console.warn('[store] could not read', file, err.message);
      }
    },
    async close() {
      if (timer) clearTimeout(timer);
      timer = null;
      await flushNow();
    },
    // users
    async getUser(id) {
      return copy(db.users[id]) || null;
    },
    async getUserByEmail(email) {
      return copy(Object.values(db.users).find((u) => u.email === email)) || null;
    },
    async saveUser(u) {
      return put('users', u);
    },
    async listUsersByAgency(agencyId) {
      return Object.values(db.users)
        .filter((u) => u.data?.agencyId === agencyId)
        .map(copy)
        .sort(byNewest);
    },
    async findAgencyByDomain(domain) {
      const host = String(domain || '').toLowerCase();
      if (!host) return null;
      return (
        copy(
          Object.values(db.users).find((u) => u.data?.role === 'agency_admin' && String(u.data?.brand?.domain || '').toLowerCase() === host),
        ) || null
      );
    },
    // agents
    async listAgents(userId) {
      return Object.values(db.agents).filter((a) => a.user_id === userId).map(copy).sort(byNewest);
    },
    async getAgent(id) {
      return copy(db.agents[id]) || null;
    },
    async saveAgent(a) {
      return put('agents', a);
    },
    async deleteAgent(id) {
      delete db.agents[id];
      for (const [k, c] of Object.entries(db.calls)) if (c.agent_id === id) delete db.calls[k];
      persist();
    },
    // calls
    async listCalls(userId, { agentId, limit = 200 } = {}) {
      return Object.values(db.calls)
        .filter((c) => c.user_id === userId && (!agentId || c.agent_id === agentId))
        .sort(byNewest)
        .slice(0, limit)
        .map(copy);
    },
    async getCall(id) {
      return copy(db.calls[id]) || null;
    },
    async getCallBySid(sid) {
      return copy(Object.values(db.calls).find((c) => c.call_sid === sid)) || null;
    },
    async saveCall(c) {
      return put('calls', c);
    },
    // Shallow merge of top-level data keys (single process, so this is already atomic).
    async patchCallData(id, patch, callSid) {
      const cur = db.calls[id];
      if (!cur) return null;
      cur.data = { ...(cur.data || {}), ...copy(patch) };
      if (callSid) cur.call_sid = callSid;
      cur.updated_at = now();
      persist();
      return copy(cur);
    },
    async claimFinalize(id, at) {
      const cur = db.calls[id];
      if (!cur || cur.data?.finalizedAt) return null;
      return this.patchCallData(id, { finalizedAt: at });
    },
    async claimCallFlag(id, key, value) {
      const cur = db.calls[id];
      if (!cur || !key || Object.prototype.hasOwnProperty.call(cur.data || {}, key)) return null;
      return this.patchCallData(id, { [key]: value });
    },
    // bookings (Jobber jobs waiting on an owner YES)
    async listBookings(userId, { limit = 100 } = {}) {
      return Object.values(db.bookings)
        .filter((b) => b.user_id === userId)
        .sort(byNewest)
        .slice(0, limit)
        .map(copy);
    },
    async getBooking(id) {
      return copy(db.bookings[id]) || null;
    },
    async saveBooking(b) {
      return put('bookings', b);
    },
    async patchBookingData(id, patch) {
      const cur = db.bookings[id];
      if (!cur) return null;
      cur.data = { ...(cur.data || {}), ...copy(patch) };
      cur.updated_at = now();
      persist();
      return copy(cur);
    },
    async latestPendingBooking(userId) {
      const list = await this.listBookings(userId, { limit: 50 });
      return list.find((b) => b.data?.status === 'pending') || null;
    },
    // SMS log
    async listMessages(userId, { limit = 100 } = {}) {
      return Object.values(db.messages)
        .filter((m) => m.user_id === userId)
        .sort(byNewest)
        .slice(0, limit)
        .map(copy);
    },
    async saveMessage(m) {
      return put('messages', m);
    },
    // forms
    async listForms(userId) {
      return Object.values(db.forms).filter((f) => f.user_id === userId).map(copy).sort(byNewest);
    },
    async getForm(id) {
      return copy(db.forms[id]) || null;
    },
    async saveForm(f) {
      return put('forms', f);
    },
    async deleteForm(id) {
      delete db.forms[id];
      for (const [k, s] of Object.entries(db.submissions)) if (s.form_id === id) delete db.submissions[k];
      persist();
    },
    // submissions (CRM leads)
    async listSubmissions(userId, { formId, limit = 500 } = {}) {
      return Object.values(db.submissions)
        .filter((s) => s.user_id === userId && (!formId || s.form_id === formId))
        .sort(byNewest)
        .slice(0, limit)
        .map(copy);
    },
    async getSubmission(id) {
      return copy(db.submissions[id]) || null;
    },
    async saveSubmission(s) {
      return put('submissions', s);
    },
    async patchSubmissionData(id, patch) {
      const cur = db.submissions[id];
      if (!cur) return null;
      cur.data = { ...(cur.data || {}), ...copy(patch) };
      cur.updated_at = now();
      persist();
      return copy(cur);
    },
    // Atomically move due scheduled follow-up calls to "dialing" and return them.
    async claimDueSubmissions(nowIso, limit) {
      const due = Object.values(db.submissions)
        .filter((s) => s.data?.callStatus === 'scheduled' && (s.data.callAt || '') <= nowIso)
        .sort((a, b) => (a.data.callAt || '').localeCompare(b.data.callAt || ''))
        .slice(0, limit);
      return Promise.all(due.map((s) => this.patchSubmissionData(s.id, { callStatus: 'dialing', claimedAt: nowIso })));
    },
  };
}

// ---------------------------------------------------------------- postgres store

function pgStore(url) {
  const { Pool } = require('pg');
  const ssl = /sslmode=require/.test(url) || process.env.PGSSL === '1' ? { rejectUnauthorized: false } : undefined;
  const pool = new Pool({ connectionString: url, ssl, max: 10 });

  const iso = (v) => (v instanceof Date ? v.toISOString() : v);
  const row = (r) => (r ? { ...r, created_at: iso(r.created_at), updated_at: iso(r.updated_at) } : null);
  const q = async (sql, args) => (await pool.query(sql, args)).rows.map(row);
  const one = async (sql, args) => (await q(sql, args))[0] || null;

  return {
    kind: 'postgres',
    async init() {
      const c = await pool.connect();
      try {
        await c.query('SELECT pg_advisory_lock(727274002)');
        await c.query(`
          CREATE TABLE IF NOT EXISTS users (
            id text PRIMARY KEY, email text UNIQUE NOT NULL, password_hash text NOT NULL,
            data jsonb NOT NULL DEFAULT '{}',
            created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
          CREATE TABLE IF NOT EXISTS agents (
            id text PRIMARY KEY, user_id text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
            created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
          CREATE INDEX IF NOT EXISTS agents_user_idx ON agents(user_id);
          CREATE TABLE IF NOT EXISTS calls (
            id text PRIMARY KEY, user_id text NOT NULL, agent_id text NOT NULL, call_sid text,
            data jsonb NOT NULL DEFAULT '{}',
            created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
          CREATE INDEX IF NOT EXISTS calls_user_idx ON calls(user_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS calls_agent_idx ON calls(agent_id);
          CREATE INDEX IF NOT EXISTS calls_sid_idx ON calls(call_sid);
          CREATE TABLE IF NOT EXISTS forms (
            id text PRIMARY KEY, user_id text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
            created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
          CREATE INDEX IF NOT EXISTS forms_user_idx ON forms(user_id);
          CREATE TABLE IF NOT EXISTS submissions (
            id text PRIMARY KEY, user_id text NOT NULL, form_id text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
            created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
          CREATE INDEX IF NOT EXISTS submissions_user_idx ON submissions(user_id, created_at DESC);
          CREATE INDEX IF NOT EXISTS submissions_form_idx ON submissions(form_id);
          CREATE INDEX IF NOT EXISTS submissions_due_idx ON submissions ((data->>'callStatus'), (data->>'callAt'));
          CREATE TABLE IF NOT EXISTS bookings (
            id text PRIMARY KEY, user_id text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
            created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
          CREATE INDEX IF NOT EXISTS bookings_user_idx ON bookings(user_id, created_at DESC);
          CREATE TABLE IF NOT EXISTS messages (
            id text PRIMARY KEY, user_id text NOT NULL, data jsonb NOT NULL DEFAULT '{}',
            created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
          CREATE INDEX IF NOT EXISTS messages_user_idx ON messages(user_id, created_at DESC);
        `);
      } finally {
        await c.query('SELECT pg_advisory_unlock(727274002)').catch(() => {});
        c.release();
      }
    },
    async close() {
      await pool.end();
    },
    async getUser(id) {
      return one('SELECT * FROM users WHERE id=$1', [id]);
    },
    async getUserByEmail(email) {
      return one('SELECT * FROM users WHERE email=$1', [email]);
    },
    async saveUser(u) {
      return one(
        `INSERT INTO users (id, email, password_hash, data) VALUES ($1,$2,$3,$4)
         ON CONFLICT (id) DO UPDATE SET email=EXCLUDED.email, password_hash=EXCLUDED.password_hash, data=EXCLUDED.data, updated_at=now()
         RETURNING *`,
        [u.id, u.email, u.password_hash, JSON.stringify(u.data || {})],
      );
    },
    async listUsersByAgency(agencyId) {
      return q(`SELECT * FROM users WHERE data->>'agencyId' = $1 ORDER BY created_at DESC`, [agencyId]);
    },
    async findAgencyByDomain(domain) {
      const host = String(domain || '').toLowerCase();
      if (!host) return null;
      return one(`SELECT * FROM users WHERE data->>'role' = 'agency_admin' AND lower(data->'brand'->>'domain') = $1 LIMIT 1`, [host]);
    },
    async listAgents(userId) {
      return q('SELECT * FROM agents WHERE user_id=$1 ORDER BY created_at DESC', [userId]);
    },
    async getAgent(id) {
      return one('SELECT * FROM agents WHERE id=$1', [id]);
    },
    async saveAgent(a) {
      return one(
        `INSERT INTO agents (id, user_id, data) VALUES ($1,$2,$3)
         ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data, updated_at=now() RETURNING *`,
        [a.id, a.user_id, JSON.stringify(a.data || {})],
      );
    },
    async deleteAgent(id) {
      await pool.query('DELETE FROM calls WHERE agent_id=$1', [id]);
      await pool.query('DELETE FROM agents WHERE id=$1', [id]);
    },
    async listCalls(userId, { agentId, limit = 200 } = {}) {
      return agentId
        ? q('SELECT * FROM calls WHERE user_id=$1 AND agent_id=$2 ORDER BY created_at DESC LIMIT $3', [userId, agentId, limit])
        : q('SELECT * FROM calls WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2', [userId, limit]);
    },
    async getCall(id) {
      return one('SELECT * FROM calls WHERE id=$1', [id]);
    },
    async getCallBySid(sid) {
      return one('SELECT * FROM calls WHERE call_sid=$1 ORDER BY created_at DESC LIMIT 1', [sid]);
    },
    async saveCall(c) {
      return one(
        `INSERT INTO calls (id, user_id, agent_id, call_sid, data) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (id) DO UPDATE SET call_sid=EXCLUDED.call_sid, data=EXCLUDED.data, updated_at=now() RETURNING *`,
        [c.id, c.user_id, c.agent_id, c.call_sid || null, JSON.stringify(c.data || {})],
      );
    },
    // Atomic top-level merge, safe when several instances write the same call.
    async patchCallData(id, patch, callSid) {
      return one(
        `UPDATE calls SET data = data || $2::jsonb, call_sid = COALESCE($3, call_sid), updated_at = now()
         WHERE id = $1 RETURNING *`,
        [id, JSON.stringify(patch || {}), callSid || null],
      );
    },
    // Sets finalizedAt only if absent; returns the row to exactly one caller across all instances.
    async claimFinalize(id, at) {
      return one(
        `UPDATE calls SET data = data || jsonb_build_object('finalizedAt', $2::text), updated_at = now()
         WHERE id = $1 AND NOT (data ? 'finalizedAt') RETURNING *`,
        [id, at],
      );
    },
    async claimCallFlag(id, key, value) {
      if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(key || '')) return null;
      return one(
        `UPDATE calls SET data = data || jsonb_build_object($2::text, $3::text), updated_at = now()
         WHERE id = $1 AND NOT (data ? $2) RETURNING *`,
        [id, key, value],
      );
    },
    async listBookings(userId, { limit = 100 } = {}) {
      return q('SELECT * FROM bookings WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2', [userId, limit]);
    },
    async getBooking(id) {
      return one('SELECT * FROM bookings WHERE id=$1', [id]);
    },
    async saveBooking(b) {
      return one(
        `INSERT INTO bookings (id, user_id, data) VALUES ($1,$2,$3)
         ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data, updated_at=now() RETURNING *`,
        [b.id, b.user_id, JSON.stringify(b.data || {})],
      );
    },
    async patchBookingData(id, patch) {
      return one(`UPDATE bookings SET data = data || $2::jsonb, updated_at = now() WHERE id = $1 RETURNING *`, [id, JSON.stringify(patch || {})]);
    },
    async latestPendingBooking(userId) {
      return one(
        `SELECT * FROM bookings WHERE user_id=$1 AND data->>'status' = 'pending' ORDER BY created_at DESC LIMIT 1`,
        [userId],
      );
    },
    async listMessages(userId, { limit = 100 } = {}) {
      return q('SELECT * FROM messages WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2', [userId, limit]);
    },
    async saveMessage(m) {
      return one(
        `INSERT INTO messages (id, user_id, data) VALUES ($1,$2,$3)
         ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data, updated_at=now() RETURNING *`,
        [m.id, m.user_id, JSON.stringify(m.data || {})],
      );
    },
    // forms
    async listForms(userId) {
      return q('SELECT * FROM forms WHERE user_id=$1 ORDER BY created_at DESC', [userId]);
    },
    async getForm(id) {
      return one('SELECT * FROM forms WHERE id=$1', [id]);
    },
    async saveForm(f) {
      return one(
        `INSERT INTO forms (id, user_id, data) VALUES ($1,$2,$3)
         ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data, updated_at=now() RETURNING *`,
        [f.id, f.user_id, JSON.stringify(f.data || {})],
      );
    },
    async deleteForm(id) {
      await pool.query('DELETE FROM submissions WHERE form_id=$1', [id]);
      await pool.query('DELETE FROM forms WHERE id=$1', [id]);
    },
    // submissions (CRM leads)
    async listSubmissions(userId, { formId, limit = 500 } = {}) {
      return formId
        ? q('SELECT * FROM submissions WHERE user_id=$1 AND form_id=$2 ORDER BY created_at DESC LIMIT $3', [userId, formId, limit])
        : q('SELECT * FROM submissions WHERE user_id=$1 ORDER BY created_at DESC LIMIT $2', [userId, limit]);
    },
    async getSubmission(id) {
      return one('SELECT * FROM submissions WHERE id=$1', [id]);
    },
    async saveSubmission(s) {
      return one(
        `INSERT INTO submissions (id, user_id, form_id, data) VALUES ($1,$2,$3,$4)
         ON CONFLICT (id) DO UPDATE SET data=EXCLUDED.data, updated_at=now() RETURNING *`,
        [s.id, s.user_id, s.form_id, JSON.stringify(s.data || {})],
      );
    },
    async patchSubmissionData(id, patch) {
      return one(`UPDATE submissions SET data = data || $2::jsonb, updated_at = now() WHERE id = $1 RETURNING *`, [id, JSON.stringify(patch || {})]);
    },
    // Atomically move due scheduled follow-up calls to "dialing" and return them. SKIP LOCKED lets several
    // instances poll at once without double-dialing anyone.
    async claimDueSubmissions(nowIso, limit) {
      return q(
        `UPDATE submissions SET data = data || jsonb_build_object('callStatus', 'dialing', 'claimedAt', $1::text), updated_at = now()
         WHERE id IN (
           SELECT id FROM submissions
           WHERE data->>'callStatus' = 'scheduled' AND data->>'callAt' <= $1
           ORDER BY data->>'callAt' LIMIT $2 FOR UPDATE SKIP LOCKED)
         RETURNING *`,
        [nowIso, limit],
      );
    },
  };
}

module.exports = process.env.DATABASE_URL
  ? pgStore(process.env.DATABASE_URL)
  : fileStore(process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'db.json'));
