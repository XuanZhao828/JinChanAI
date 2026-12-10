import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { cardTaskId } from './wecom-cards.js';
import { normalizeReportBody } from './report-body.js';

/** Durable local receipt/draft/outbox journal. Confirmed business records live in MySQL. */
export class LocalStore {
  constructor(directory) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    const file = join(directory, 'daily-report.sqlite');
    this.db = new DatabaseSync(file); chmodSync(file, 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS inbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,
        actor TEXT NOT NULL, payload TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, error TEXT);
      CREATE TABLE IF NOT EXISTS drafts (id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, source_id TEXT UNIQUE NOT NULL,
        actor TEXT NOT NULL, chat TEXT NOT NULL, day TEXT NOT NULL, raw TEXT NOT NULL, body TEXT,
        state TEXT NOT NULL, model TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS weekly_drafts (id TEXT PRIMARY KEY, code TEXT UNIQUE NOT NULL, source_id TEXT UNIQUE NOT NULL,
        actor TEXT NOT NULL, chat TEXT NOT NULL, week_start TEXT NOT NULL, week_end TEXT NOT NULL, raw TEXT NOT NULL, body TEXT,
        state TEXT NOT NULL, model TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, inbox_id TEXT UNIQUE NOT NULL, payload TEXT NOT NULL,
        text TEXT NOT NULL, grant_key TEXT NOT NULL, reply_card TEXT, sent INTEGER NOT NULL DEFAULT 0,
        attempts INTEGER NOT NULL DEFAULT 0, next_at INTEGER NOT NULL DEFAULT 0, error TEXT);
      CREATE TABLE IF NOT EXISTS voice_inputs (source_id TEXT PRIMARY KEY, actor TEXT NOT NULL, chat TEXT NOT NULL,
        payload TEXT NOT NULL, transcript TEXT, state TEXT NOT NULL, error TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS wecom_contacts (bot_id TEXT NOT NULL, user_id TEXT NOT NULL,
        binding_code TEXT NOT NULL UNIQUE, first_seen TEXT NOT NULL, last_seen TEXT NOT NULL,
        PRIMARY KEY(bot_id,user_id));
      CREATE TABLE IF NOT EXISTS chat_turns (source_id TEXT PRIMARY KEY, actor TEXT NOT NULL, chat TEXT NOT NULL,
        input TEXT NOT NULL, output TEXT NOT NULL, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS report_cards (task_id TEXT PRIMARY KEY, draft_id TEXT NOT NULL, source_id TEXT UNIQUE NOT NULL);
      CREATE TABLE IF NOT EXISTS report_edits (actor TEXT NOT NULL, chat TEXT NOT NULL, draft_id TEXT NOT NULL,
        event_id TEXT NOT NULL, PRIMARY KEY(actor,chat));
      CREATE TABLE IF NOT EXISTS report_agent_context (actor TEXT NOT NULL, chat TEXT NOT NULL, grant_key TEXT NOT NULL,
        context TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(actor,chat));
      CREATE TABLE IF NOT EXISTS report_agent_plans (source_id TEXT PRIMARY KEY, grant_key TEXT NOT NULL, plan TEXT NOT NULL);`);
    if (!this.db.prepare('PRAGMA table_info(outbox)').all().some(c => c.name === 'reply_card')) this.db.exec('ALTER TABLE outbox ADD COLUMN reply_card TEXT');
    if (!this.db.prepare('PRAGMA table_info(report_cards)').all().some(c => c.name === 'accepted_at')) this.db.exec('ALTER TABLE report_cards ADD COLUMN accepted_at TEXT');
  }
  atomic(work) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = work(); this.db.exec('COMMIT'); return result; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  enqueue(trigger) {
    return this.db.prepare('INSERT OR IGNORE INTO inbox(id,actor,payload) VALUES(?,?,?)')
      .run(trigger.id, trigger.actor.id, JSON.stringify(trigger)).changes ? 'stored' : 'duplicate';
  }
  next(now = Date.now()) {
    return this.db.prepare(`SELECT i.* FROM inbox i WHERE i.done=0 AND i.next_at<=?
      AND NOT EXISTS(SELECT 1 FROM inbox p WHERE p.actor=i.actor AND p.done=0 AND p.seq<i.seq)
      ORDER BY i.seq LIMIT 1`).get(now);
  }
  finish(item, reply, grantKey) {
    const text = typeof reply === 'string' ? reply : reply?.text;
    const card = typeof reply === 'object' && reply?.card ? JSON.stringify(reply.card) : null;
    this.atomic(() => {
      if (text) {
        const id = 'jdr-' + createHash('sha256').update(item.id).digest('hex').slice(0, 32);
        this.db.prepare('INSERT OR IGNORE INTO outbox(id,inbox_id,payload,text,grant_key,reply_card) VALUES(?,?,?,?,?,?)')
          .run(id, item.id, item.payload, text, grantKey, card);
      }
      this.db.prepare('UPDATE inbox SET done=1,error=NULL WHERE id=?').run(item.id);
    });
  }
  pendingReply(now = Date.now()) {
    return this.db.prepare(`SELECT o.* FROM outbox o JOIN inbox i ON i.id=o.inbox_id
      WHERE o.sent=0 AND o.next_at<=? AND NOT EXISTS(SELECT 1 FROM outbox p JOIN inbox pi ON pi.id=p.inbox_id
        WHERE p.sent=0 AND pi.actor=i.actor AND pi.seq<i.seq) ORDER BY i.seq LIMIT 1`).get(now);
  }
  sent(id) { this.db.prepare('UPDATE outbox SET sent=1,error=NULL WHERE id=?').run(id); }
  fail(table, item, code) {
    if (!['inbox', 'outbox'].includes(table)) throw new Error('Invalid journal');
    const next = Date.now() + Math.min(300000, 5000 * 2 ** Math.min(item.attempts, 6));
    this.db.prepare(`UPDATE ${table} SET attempts=attempts+1,next_at=?,error=? WHERE id=?`).run(next, code, item.id);
  }
  draftForMessage(id) { return this.db.prepare('SELECT * FROM weekly_drafts WHERE source_id=?').get(id); }
  reportContext(actor, chat, grantKey, now = Date.now()) {
    const row = this.db.prepare('SELECT context FROM report_agent_context WHERE actor=? AND chat=? AND grant_key=? AND updated_at>?')
      .get(actor, chat, grantKey, now - 24 * 3600000);
    return row ? JSON.parse(row.context) : null;
  }
  clearReportContext(actor, chat) { this.db.prepare('DELETE FROM report_agent_context WHERE actor=? AND chat=?').run(actor, chat); }
  saveReportContext(actor, chat, grantKey, context) {
    this.db.prepare(`INSERT INTO report_agent_context(actor,chat,grant_key,context,updated_at) VALUES(?,?,?,?,?)
      ON CONFLICT(actor,chat) DO UPDATE SET grant_key=excluded.grant_key,context=excluded.context,updated_at=excluded.updated_at`)
      .run(actor, chat, grantKey, JSON.stringify(context), Date.now());
  }
  reportPlan(id, grantKey) {
    const row = this.db.prepare('SELECT plan FROM report_agent_plans WHERE source_id=? AND grant_key=?').get(id, grantKey);
    return row ? JSON.parse(row.plan) : null;
  }
  saveReportPlan(id, grantKey, plan) {
    this.db.prepare('INSERT INTO report_agent_plans(source_id,grant_key,plan) VALUES(?,?,?) ON CONFLICT(source_id) DO UPDATE SET grant_key=excluded.grant_key,plan=excluded.plan')
      .run(id, grantKey, JSON.stringify(plan));
  }
  chatForMessage(id) { return this.db.prepare('SELECT output FROM chat_turns WHERE source_id=?').get(id)?.output; }
  chatHistory(actor, chat) {
    const rows = this.db.prepare('SELECT input,output FROM chat_turns WHERE actor=? AND chat=? ORDER BY rowid DESC LIMIT 6').all(actor, chat);
    let length = 0; const recent = [];
    for (const row of rows) { length += row.input.length + row.output.length; if (length > 16000) break; recent.unshift(row); }
    return recent;
  }
  saveChat(t, output) {
    this.db.prepare('INSERT OR IGNORE INTO chat_turns(source_id,actor,chat,input,output,created_at) VALUES(?,?,?,?,?,?)')
      .run(t.id, t.actor.id, t.meta.chatId, t.text, output, new Date().toISOString());
  }
  voiceForMessage(id) { return this.db.prepare('SELECT * FROM voice_inputs WHERE source_id=?').get(id); }
  latestVoice(actor, chat) { return this.db.prepare('SELECT * FROM voice_inputs WHERE actor=? AND chat=? ORDER BY rowid DESC LIMIT 1').get(actor, chat); }
  observeWecom(botId, userId) {
    const now = new Date().toISOString();
    this.db.prepare(`INSERT INTO wecom_contacts(bot_id,user_id,binding_code,first_seen,last_seen) VALUES(?,?,?,?,?)
      ON CONFLICT(bot_id,user_id) DO UPDATE SET last_seen=excluded.last_seen`)
      .run(botId, userId, randomBytes(6).toString('hex').toUpperCase(), now, now);
    return this.db.prepare('SELECT binding_code FROM wecom_contacts WHERE bot_id=? AND user_id=?').get(botId, userId).binding_code;
  }
  beginVoice(t, actorId = t.actor.id) {
    this.db.prepare("INSERT OR IGNORE INTO voice_inputs(source_id,actor,chat,payload,state,created_at) VALUES(?,?,?,?,'processing',?)")
      .run(t.id, actorId, t.meta.chatId, JSON.stringify(t), new Date().toISOString());
    return this.voiceForMessage(t.id);
  }
  voiceReady(id, text) {
    this.db.prepare("UPDATE voice_inputs SET transcript=?,state='ready',error=NULL WHERE source_id=?").run(text, id);
  }
  voiceFailed(id, code) { this.db.prepare("UPDATE voice_inputs SET state='failed',error=? WHERE source_id=?").run(code, id); }
  draftByCode(code) { return this.db.prepare('SELECT * FROM weekly_drafts WHERE code=?').get(code)
    || this.db.prepare("SELECT *, 'daily' report_kind FROM drafts WHERE code=?").get(code); }
  latest(actor, chat) { return this.db.prepare('SELECT * FROM weekly_drafts WHERE actor=? AND chat=? ORDER BY rowid DESC LIMIT 1').get(actor, chat); }
  bindCard(t, draft) {
    const task = cardTaskId(t.id, draft.id);
    this.db.prepare('INSERT OR IGNORE INTO report_cards(task_id,draft_id,source_id) VALUES(?,?,?)').run(task, draft.id, t.id);
    return this.db.prepare('SELECT task_id FROM report_cards WHERE source_id=?').get(t.id).task_id;
  }
  cardDraft(task) { return this.db.prepare('SELECT d.* FROM report_cards c JOIN weekly_drafts d ON d.id=c.draft_id WHERE c.task_id=?').get(task); }
  cardAccepted(task) { return Boolean(this.db.prepare('SELECT accepted_at FROM report_cards WHERE task_id=?').get(task)?.accepted_at); }
  markCardAccepted(task) { this.db.prepare('UPDATE report_cards SET accepted_at=COALESCE(accepted_at,?) WHERE task_id=?').run(new Date().toISOString(), task); }
  editing(actor, chat) { return this.db.prepare("SELECT d.* FROM report_edits e JOIN weekly_drafts d ON d.id=e.draft_id WHERE e.actor=? AND e.chat=? AND d.state='editing'").get(actor, chat); }
  beginEdit(draft, eventId) {
    this.atomic(() => {
      const previous = this.editing(draft.actor, draft.chat);
      if (previous && previous.id !== draft.id) this.db.prepare("UPDATE weekly_drafts SET state='pending' WHERE id=?").run(previous.id);
      this.db.prepare("UPDATE weekly_drafts SET state='editing' WHERE id=? AND state='pending'").run(draft.id);
      this.db.prepare('INSERT INTO report_edits(actor,chat,draft_id,event_id) VALUES(?,?,?,?) ON CONFLICT(actor,chat) DO UPDATE SET draft_id=excluded.draft_id,event_id=excluded.event_id')
        .run(draft.actor, draft.chat, draft.id, eventId);
    });
  }
  clearEdit(actor, chat, draftId) { this.db.prepare('DELETE FROM report_edits WHERE actor=? AND chat=? AND draft_id=?').run(actor, chat, draftId); }
  newDraft(trigger, period, raw, model, actorId = trigger.actor.id) {
    const existing = this.draftForMessage(trigger.id);
    if (existing) return existing;
    const id = randomUUID(); const code = randomBytes(6).toString('hex').toUpperCase();
    this.db.prepare('INSERT INTO weekly_drafts(id,code,source_id,actor,chat,week_start,week_end,raw,state,model,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      .run(id, code, trigger.id, actorId, trigger.meta.chatId, period.start, period.end, raw, 'generating', model, new Date().toISOString());
    return this.draftByCode(code);
  }
  ready(draft, body) {
    const json = normalizeReportBody(body);
    this.atomic(() => {
      this.db.prepare("UPDATE weekly_drafts SET state='superseded' WHERE actor=? AND chat=? AND week_start=? AND state IN ('pending','editing') AND id<>?").run(draft.actor, draft.chat, draft.week_start, draft.id);
      this.db.prepare("UPDATE weekly_drafts SET body=?,state='pending' WHERE id=?").run(json, draft.id);
    });
  }
  state(id, state) { this.atomic(() => { this.db.prepare('UPDATE weekly_drafts SET state=? WHERE id=?').run(state, id);
    if (['confirmed','cancelled','superseded'].includes(state)) this.db.prepare('DELETE FROM report_edits WHERE draft_id=?').run(id); }); }
  stats() {
    const count = sql => this.db.prepare(sql).get().n;
    return { pendingMessages: count('SELECT COUNT(*) n FROM inbox WHERE done=0'), pendingReplies: count('SELECT COUNT(*) n FROM outbox WHERE sent=0'),
      drafts: count("SELECT COUNT(*) n FROM weekly_drafts WHERE state='pending'"), failedDrafts: count("SELECT COUNT(*) n FROM weekly_drafts WHERE state='failed'"),
      failedVoices: count("SELECT COUNT(*) n FROM voice_inputs WHERE state='failed'") };
  }
  close() { this.db.close(); }
}
