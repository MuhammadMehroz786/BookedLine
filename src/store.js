'use strict';
// Storage: Postgres when DATABASE_URL is set, otherwise a JSON file at data/db.json.
// Three document tables (users, agents, calls); each row is {id, owner keys, data, timestamps}.

const fs = require('fs');
const path = require('path');

const now = () => new Date().toISOString();
const copy = (v) => (v == null ? v : JSON.parse(JSON.stringify(v)));
const byNewest = (a, b) => (b.created_at || '').localeCompare(a.created_at || '');

// ---------------------------------------------------------------- file store

function fileStore(file) {
  let db = { users: {}, agents: {}, calls: {} };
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
        db = { users: {}, agents: {}, calls: {}, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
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
  };
}

module.exports = process.env.DATABASE_URL
  ? pgStore(process.env.DATABASE_URL)
  : fileStore(process.env.DATA_FILE || path.join(__dirname, '..', 'data', 'db.json'));
