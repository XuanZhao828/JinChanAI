import mysql from 'mysql2/promise';
import { readFileSync } from 'node:fs';
import { parseReportBody } from './report-body.js';
import { validateWeek } from './intent.js';
import { canSubmitReport, readableEmployeeIds } from './roles.js';

export function createPool(config) {
  return mysql.createPool({ host: config.host, port: config.port || 3306, user: config.user, password: config.password,
    database: config.database, charset: 'utf8mb4', timezone: 'Z', dateStrings: true,
    supportBigNumbers: true, bigNumberStrings: true, connectTimeout: 7000,
    connectionLimit: 3, queueLimit: 10, waitForConnections: true, multipleStatements: false,
    ssl: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.2',
      rejectUnauthorized: config.allowUnverifiedCertificate !== true,
      ...(config.caFile ? { ca: readFileSync(config.caFile) } : {}) } });
}
export class ReportRepository {
  constructor(pool, appId) { this.pool = pool; this.appId = appId; }
  async rows(db, sql, values = []) { return (await db.execute({ sql, timeout: 10000 }, values))[0]; }
  async initialize(participants) {
    const c = await this.pool.getConnection();
    try {
      const tls = await this.rows(c, "SHOW SESSION STATUS LIKE 'Ssl_version'");
      if (tls[0]?.Value !== 'TLSv1.2') throw new Error('DATABASE_TLS_REQUIRED');
      await this.rows(c, 'SELECT id,week_start,week_end,body FROM jinchan_weekly_report LIMIT 0');
      await c.beginTransaction();
      await this.rows(c, 'UPDATE jinchan_report_member SET active=0 WHERE app_id=?', [this.appId]);
      for (const p of participants) await this.rows(c, `INSERT INTO jinchan_report_member(app_id,open_id,display_name,role,active)
        VALUES(?,?,?,?,1) ON DUPLICATE KEY UPDATE display_name=VALUES(display_name),role=VALUES(role),active=1`, [this.appId, p.feishuOpenId, p.name, p.role]);
      await c.commit();
    } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  }
  async member(db, actor, lock = false) {
    const rows = await this.rows(db, `SELECT * FROM jinchan_report_member WHERE app_id=? AND open_id=? AND active=1${lock ? ' FOR UPDATE' : ''}`, [this.appId, actor.feishuOpenId]);
    const member = rows[0];
    if (!member || member.role !== actor.role) throw new Error('IDENTITY_DISABLED');
    return member;
  }
  async confirm(actor, draft, trigger) {
    if (!canSubmitReport(actor) || draft.actor !== actor.feishuOpenId) throw new Error('FORBIDDEN');
    const c = await this.pool.getConnection();
    try {
      await c.beginTransaction();
      const member = await this.member(c, actor, true);
      const old = await this.rows(c, 'SELECT * FROM jinchan_weekly_report WHERE id=?', [draft.id]);
      if (old.length) {
        if (String(old[0].employee_id) !== String(member.id)) throw new Error('FORBIDDEN');
        await c.commit(); return old[0];
      }
      // Validate before every new write, even when callers bypass the normal draft flow.
      // Existing rows return above so a committed legacy confirmation remains idempotent.
      parseReportBody(draft.body);
      validateWeek(draft.week_start, draft.week_end);
      const revisions = await this.rows(c, 'SELECT COALESCE(MAX(revision),0)+1 revision FROM jinchan_weekly_report WHERE employee_id=? AND week_start=?', [member.id, draft.week_start]);
      const revision = Number(revisions[0].revision);
      await this.rows(c, `INSERT INTO jinchan_weekly_report(id,employee_id,week_start,week_end,revision,raw_text,body,source_message_id,confirmation_message_id,model_route,confirmed_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,UTC_TIMESTAMP(3))`, [draft.id, member.id, draft.week_start, draft.week_end, revision, draft.raw, draft.body, draft.source_id, trigger.id, draft.model]);
      await this.audit(c, trigger.id, member.id, 'weekly_confirm', [member.id], draft.week_start, draft.week_end, 1);
      await c.commit(); return { employee_id: member.id, revision, week_start: draft.week_start, week_end: draft.week_end };
    } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  }
  async audit(db, id, actor, action, targets, start, end, count) {
    await this.rows(db, `INSERT IGNORE INTO jinchan_report_audit(event_id,actor_id,action,target_ids,range_start,range_end,result_count,created_at)
      VALUES(?,?,?,?,?,?,?,UTC_TIMESTAMP(3))`, [id, actor, action, JSON.stringify(targets), start, end, count]);
  }
  async query(actor, targets, range, eventId) {
    const allowed = readableEmployeeIds(actor);
    if (!targets.length || targets.some(p => !canSubmitReport(p) || !allowed.includes(p.feishuOpenId))) throw new Error('FORBIDDEN');
    const c = await this.pool.getConnection();
    try {
      await c.beginTransaction();
      const member = await this.member(c, actor);
      const ids = [];
      for (const p of targets) ids.push((await this.member(c, p)).id);
      const latest = range.latest === true;
      const dateFilter = latest ? 'r.week_start <= ?' : 'r.week_start BETWEEN ? AND ?';
      const newerFilter = latest
        ? 'newer.week_start <= ? AND (newer.week_start > r.week_start OR (newer.week_start=r.week_start AND newer.revision>r.revision))'
        : 'newer.week_start=r.week_start AND newer.revision>r.revision';
      const reports = await this.rows(c, `SELECT r.*,m.display_name FROM jinchan_weekly_report r
        JOIN jinchan_report_member m ON m.id=r.employee_id
        WHERE r.employee_id IN (${ids.map(() => '?').join(',')}) AND ${dateFilter}
        AND NOT EXISTS (SELECT 1 FROM jinchan_weekly_report newer WHERE newer.employee_id=r.employee_id
          AND ${newerFilter})
        ORDER BY r.week_start DESC,r.employee_id LIMIT 32`, [...ids, ...(latest ? [range.end, range.end] : [range.start, range.end])]);
      await this.audit(c, eventId, member.id, 'weekly_query', ids, range.start, range.end, reports.length);
      await c.commit(); return reports;
    } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  }
  async close() { await this.pool.end(); }
  /** Bounded, parameterized retrieval. The LLM never supplies SQL or employee IDs. */
  async search(actor, targets, range, terms, eventId) {
    const allowed = readableEmployeeIds(actor);
    if (!targets.length || targets.length > 100 || targets.some(p => !canSubmitReport(p) || !allowed.includes(p.feishuOpenId))) throw new Error('FORBIDDEN');
    const validDay = day => typeof day === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(day)
      && Number.isFinite(Date.parse(day)) && new Date(day).toISOString().slice(0, 10) === day;
    if (!range || !validDay(range.end) || range.latest !== true && (!validDay(range.start) || range.start > range.end
      || Date.parse(range.end) - Date.parse(range.start) > 373 * 86400000)
      || !Array.isArray(terms) || terms.length > 6 || terms.some(s => typeof s !== 'string' || !s.trim() || s.length > 60)) throw new Error('REPORT_SEARCH_INVALID');
    const c = await this.pool.getConnection();
    try {
      await c.beginTransaction();
      const member = await this.member(c, actor); const ids = [];
      for (const p of targets) ids.push((await this.member(c, p)).id);
      const latest = range.latest === true;
      const filter = latest ? 'r.week_start <= ?' : 'r.week_start BETWEEN ? AND ?';
      const newer = latest ? 'newer.week_start <= ? AND (newer.week_start>r.week_start OR (newer.week_start=r.week_start AND newer.revision>r.revision))'
        : 'newer.week_start=r.week_start AND newer.revision>r.revision';
      // Keywords rank candidates, rather than excluding semantic matches. Recent rows remain a fallback.
      // Escape SQL LIKE metacharacters using a fixed escape character; values remain bound parameters.
      const patterns = terms.map(term => `%${term.replace(/[!%_]/g, char => `!${char}`)}%`);
      const rank = patterns.length ? `(${patterns.map(() => "r.body LIKE ? ESCAPE '!'").join(' OR ')}) DESC,` : '';
      const rows = await this.rows(c, `SELECT r.id,r.employee_id,r.week_start,r.week_end,r.revision,r.body,m.display_name
        FROM jinchan_weekly_report r JOIN jinchan_report_member m ON m.id=r.employee_id
        WHERE r.employee_id IN (${ids.map(() => '?').join(',')}) AND ${filter}
        AND NOT EXISTS (SELECT 1 FROM jinchan_weekly_report newer WHERE newer.employee_id=r.employee_id AND ${newer})
        ORDER BY ${rank}r.week_start DESC,r.employee_id LIMIT 65`,
      [...ids, ...(latest ? [range.end, range.end] : [range.start, range.end]), ...patterns]);
      await this.audit(c, eventId, member.id, 'weekly_query', ids, range.start, range.end, Math.min(rows.length, 64));
      await c.commit(); return { rows: rows.slice(0, 64), partial: rows.length > 64 };
    } catch (e) { await c.rollback(); throw e; } finally { c.release(); }
  }
}
