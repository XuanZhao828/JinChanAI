import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime, LlmAdapter } from '@deepseek-ai/dsh-llm';
import { WeeklyReportAgent, validatePlan, searchRange, evidenceFor, selectedEvidence } from '../plugins/jinchan-daily-report/src/report-agent.js';
import { createReportAgentModel } from '../plugins/jinchan-daily-report/src/report-agent-model.js';
import { DailyReportService } from '../plugins/jinchan-daily-report/src/service.js';
import { LocalStore } from '../plugins/jinchan-daily-report/src/local-store.js';
import { ReportRepository } from '../plugins/jinchan-daily-report/src/repository.js';
import { normalizeWecomMessage } from '../plugins/jinchan-daily-report/src/wecom-protocol.js';
import { weekRange } from '../plugins/jinchan-daily-report/src/intent.js';
import { renderBriefTime } from '../plugins/jinchan-daily-report/src/report-answer.js';

const at = '2026-12-10T04:00:00Z';
const employee = { name: '测试甲', role: 'employee', feishuOpenId: 'ou_a', wecomUserId: 'a' };
const other = { name: '测试乙', role: 'employee', feishuOpenId: 'ou_b', wecomUserId: 'b' };
const boss = { name: '测试负责人', role: 'manager', feishuOpenId: 'ou_boss', wecomUserId: 'boss', queryScopeFeishuOpenIds: ['ou_a','ou_b'] };
const report = { this_week_work: ['完成中期报告', '已投出期刊论文'], next_week_work: ['准备中期汇报内容', '调试设备'] };
const row = { id: 'r1', employee_id: '1', display_name: employee.name, week_start: '2026-12-07', week_end: '2026-12-13', revision: 2, body: JSON.stringify(report) };
const event = (text, id = text || 'empty-fixture', person = employee, group = false, voice = false) => normalizeWecomMessage({
  cmd: 'aibot_msg_callback', headers: { req_id: id }, body: { aibotid: 'aib_test', msgid: id, from: { userid: person.wecomUserId },
    chattype: group ? 'group' : 'single', ...(group ? { chatid: 'group1' } : {}), msgtype: voice ? 'voice' : 'text',
    [voice ? 'voice' : 'text']: { content: text }, create_time: Date.parse(at) },
}, 'aib_test', Date.parse(at));
const query = overrides => validatePlan({ action: 'query', target: 'self', terms: ['中期汇报','中期报告'], view: 'content', period: 'recent', ...overrides });
let dir, local, config, repository, model, agent, service, sent;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'report-agent-')); local = new LocalStore(dir);
  config = { appId: 'cli_test', enabledAt: '2026-01-01T00:00:00Z', groupChatIds: ['oc_group'], participants: structuredClone([employee,other,boss]), model: { provider: 'test', model: 'test' }, wecom: { enabled: true, botId: 'aib_test', enabledAt: '2026-01-01T00:00:00Z' } };
  repository = { search: vi.fn(async () => ({ rows: [row], partial: false })), confirm: vi.fn(async () => ({ revision: 1, employee_id: '1' })) };
  model = { plan: vi.fn(async () => query()), select: vi.fn(async () => ({ matches: [{ id: 'r1', this_week_work: [0], next_week_work: [0] }] })) };
  agent = new WeeklyReportAgent({ config, local, repository, model }); sent = [];
  service = new DailyReportService({ config, local, repository, agent, channel: 'wecom', appId: () => config.appId,
    draft: vi.fn(async () => row.body), chat: vi.fn(async () => '普通回答'), orchestrate: vi.fn(), transcribe: vi.fn(async t => t.text),
    send: async (t, text) => sent.push(text) });
});
afterEach(async () => { await service.stop(); local.close(); rmSync(dir, { recursive: true, force: true }); });
const deliver = async t => { await service.receive(t); await service.tick(); return sent.at(-1); };

describe('weekly report Agent routing and evidence', () => {
  it('answers a time question briefly using the preparation week without inventing an appointment', async () => {
    const reply = await deliver(event('我的中期汇报什么时候'));
    expect(repository.search).toHaveBeenCalledOnce(); expect(service.chat).not.toHaveBeenCalled();
    expect(repository.search.mock.calls[0][2]).toEqual({ start: '2026-06-15', end: '2026-12-13' });
    expect(reply).toBe('测试甲计划在12月14日至20日准备中期汇报内容。正式汇报日期未记录。');
    expect(reply).not.toContain('调试设备'); expect(repository.confirm).not.toHaveBeenCalled();
    expect(local.chatHistory('a', event('').meta.chatId)).toEqual([]);
  });
  it('lets a manager query via voice and never routes that voice into a draft', async () => {
    model.plan.mockResolvedValue(query({ target: 'named', names: [employee.name] }));
    const reply = await deliver(event('测试甲的中期汇报什么时候', 'voice-query', boss, false, true));
    expect(service.transcribe).toHaveBeenCalledOnce(); expect(service.draft).not.toHaveBeenCalled();
    expect(reply).not.toContain('领导'); expect(reply).not.toContain('来源'); expect(repository.search.mock.calls[0][1]).toEqual([employee]);
  });
  it('supports full reports without a second model selecting or rewriting confirmed text', async () => {
    model.plan.mockResolvedValue(query({ terms: [], view: 'reports', period: 'latest' }));
    const reply = await deliver(event('我最近的周报'));
    expect(repository.search.mock.calls[0][2]).toEqual({ start: null, end: '2026-12-07', latest: true });
    expect(reply).toContain('已投出期刊论文'); expect(reply).toContain('调试设备'); expect(model.select).not.toHaveBeenCalled();
  });
  it('persists target/topic context, re-reads changed DB facts and keeps self queries independent', async () => {
    model.plan.mockResolvedValueOnce(query({ target: 'named', names: [employee.name] }))
      .mockResolvedValueOnce(query({ target: 'context', terms: [], period: 'context', inheritTopic: true }))
      .mockResolvedValueOnce(query({ target: 'self' }));
    await deliver(event('测试甲的中期汇报什么时候', 'first', boss));
    const replacement = new LocalStore(dir); local.close(); local = replacement; service.local = local; agent.local = local;
    repository.search.mockResolvedValue({ rows: [{ ...row, revision: 3, body: JSON.stringify({ ...report, next_week_work: ['中期汇报定于12月18日'] }) }], partial: false });
    const reply = await deliver(event('他现在安排变了吗', 'next', boss));
    expect(reply).toContain('第3版'); expect(reply).toContain('12月18日');
    expect(repository.search.mock.calls[1][1]).toEqual([employee]); expect(repository.search.mock.calls[1][3]).toEqual(['中期汇报','中期报告']);
    expect(model.plan.mock.calls[1][0].context.names).toEqual([employee.name]);
    await deliver(event('我的中期汇报呢', 'self', other)); expect(repository.search.mock.calls[2][1]).toEqual([other]);
    expect(model.plan.mock.calls[2][0].context).toBeNull();
  });
  it('does not infer a single pronoun from several targets or inherit another chat or revoked scope', async () => {
    const t = event('他呢', 'ambiguous', boss);
    agent.remember(t, boss, { names: [employee.name,other.name], terms: ['论文'], range: weekRange('2026-12-10') });
    model.plan.mockResolvedValue(query({ target: 'context', terms: [], inheritTopic: true }));
    expect(await deliver(t)).toContain('哪位员工'); expect(repository.search).not.toHaveBeenCalled();
    expect(agent.context({ ...t, meta: { ...t.meta, chatId: 'other-chat' } }, boss)).toBeNull();
    config.participants[2].queryScopeFeishuOpenIds = [];
    expect(agent.context(t, config.participants[2])).toBeNull();
    expect(local.reportContext(boss.feishuOpenId, t.meta.chatId, agent.grant(boss), Date.now() + 25 * 3600000)).toBeNull();
  });
  it('rejects unauthorized and unknown names without querying or disclosing records', async () => {
    model.plan.mockResolvedValue(query({ target: 'self', names: [] }));
    expect(await deliver(event('测试乙的中期汇报什么时候'))).toContain('没有查询');
    model.plan.mockResolvedValue(query({ target: 'named', names: ['不存在的人'] }));
    expect(await deliver(event('不存在的人的论文呢', 'unknown'))).toContain('未找到可查询');
    expect(repository.search).not.toHaveBeenCalled(); expect(model.select).not.toHaveBeenCalled();
  });
  it('uses the explicitly named employee even if the classifier inferred self, without adding another allowed target', async () => {
    model.plan.mockResolvedValue(query({ target: 'self', names: [other.name] }));
    await deliver(event('测试甲的中期汇报什么时候', 'explicit', boss));
    expect(repository.search.mock.calls[0][1]).toEqual([employee]);
  });
  it('summarizes authorized multiple employees as separate source-backed entries', async () => {
    model.plan.mockResolvedValue(query({ target: 'all' }));
    repository.search.mockResolvedValue({ rows: [row, { ...row, id: 'r2', display_name: other.name }], partial: false });
    model.select.mockResolvedValue({ matches: [{ id: 'r1', next_week_work: [0] }, { id: 'r2', this_week_work: [0] }] });
    const reply = await deliver(event('汇总大家的中期汇报进度', 'all', boss));
    expect(repository.search.mock.calls[0][1]).toEqual([employee,other]); expect(reply).toContain('测试甲｜来源'); expect(reply).toContain('测试乙｜来源');
  });
  it('keeps semantic report questions in groups private, even for a manager, with no private context sent to the classifier', async () => {
    agent.remember(event('', 'dm', boss), boss, { names: [employee.name], terms: ['机密事项'] });
    model.plan.mockResolvedValue(query({ target: 'named', names: [employee.name] }));
    expect(await deliver(event('测试甲最近忙什么', 'group-report', boss, true))).toContain('请私聊');
    expect(model.plan.mock.calls[0][0]).toEqual({ text: '测试甲最近忙什么', group: true });
    expect(repository.search).not.toHaveBeenCalled(); expect(service.orchestrate).not.toHaveBeenCalled();
    expect(sent[0]).not.toContain('机密事项'); expect(model.select).not.toHaveBeenCalled();
  });
  it('passes ordinary group chat to the orchestrator but fails closed if classification fails', async () => {
    model.plan.mockResolvedValueOnce(validatePlan({ action: 'chat' })).mockRejectedValueOnce(new Error('timeout'));
    await deliver(event('写一个排序函数', 'code', boss, true));
    expect(service.orchestrate).toHaveBeenCalledOnce(); expect(sent).toEqual([]);
    expect(await deliver(event('这个怎么样', 'failed', boss, true))).toContain('请私聊');
    expect(service.orchestrate).toHaveBeenCalledOnce(); expect(repository.search).not.toHaveBeenCalled();
  });
  it('uses the same Agent for Feishu direct queries and group privacy', async () => {
    service.channel = 'feishu';
    const t = { id: 'f1', source: 'feishu', human: true, actor: { source: 'feishu', id: employee.feishuOpenId },
      text: '我的中期汇报什么时候', at, addressed: 'direct', meta: { direct: true, chatId: 'oc_private', messageId: 'om_first', messageType: 'text' } };
    expect(await deliver(t)).toContain('准备中期汇报');
    expect(await deliver({ ...t, id: 'f2', addressed: 'mention', meta: { ...t.meta, direct: false, chatId: 'oc_group', messageId: 'om_second' } })).toContain('请私聊');
    expect(repository.search).toHaveBeenCalledOnce();
  });
  it('creates and edits drafts through the Agent but only explicit confirmation writes', async () => {
    model.plan.mockResolvedValueOnce(validatePlan({ action: 'draft', terms: ['中期汇报'] })).mockResolvedValueOnce(validatePlan({ action: 'edit' }));
    await deliver(event('本周完成中期报告，下周准备中期汇报', 'draft', employee, false, true));
    const first = local.latest(employee.feishuOpenId, event('').meta.chatId);
    expect(first.state).toBe('pending'); expect(repository.confirm).not.toHaveBeenCalled();
    await deliver(event('论文已经投出，帮我更正一下', 'edit'));
    const second = local.latest(employee.feishuOpenId, event('').meta.chatId);
    expect(second.raw).toContain(first.raw); expect(second.raw).toContain('员工补充或更正'); expect(second.code).not.toBe(first.code);
    await deliver(event(`确认 ${second.code}`, 'voice-confirm', employee, false, true)); expect(repository.confirm).not.toHaveBeenCalled();
    await deliver(event(`确认 ${second.code}`, 'text-confirm')); expect(repository.confirm).toHaveBeenCalledOnce();
    expect(local.draftByCode(second.code).state).toBe('confirmed');
  });
  it('allows a query during card editing without consuming or confirming the draft', async () => {
    const t = event('本周完成工作'); const draft = local.newDraft(t, weekRange('2026-12-10'), t.text, 'test', employee.feishuOpenId);
    local.ready(draft, row.body); local.beginEdit(draft, 'card-edit');
    expect(await deliver(event('我的中期汇报什么时候', 'query-edit'))).toContain('12月14日至20日');
    expect(local.editing(employee.feishuOpenId, t.meta.chatId).id).toBe(draft.id); expect(service.draft).not.toHaveBeenCalled();
  });
  it('keeps the original draft week when a natural edit starts with next week', async () => {
    const t = event('上周完成工作'); const draft = local.newDraft(t, weekRange('2026-11-30'), t.text, 'test', employee.feishuOpenId);
    local.ready(draft, row.body); local.beginEdit(draft, 'edit-old');
    model.plan.mockResolvedValue(validatePlan({ action: 'edit' }));
    await deliver(event('下周改成先准备中期汇报', 'change-plan', employee, false, true));
    expect(local.latest(employee.feishuOpenId, t.meta.chatId)).toMatchObject({ week_start: '2026-11-30', state: 'pending' });
    expect(service.draft.mock.calls[0][0]).toContain('下周改成先准备中期汇报'); expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('drops a queued report reply after the target participant configuration changes', async () => {
    model.plan.mockResolvedValue(query({ target: 'named', names: [employee.name] }));
    service.send = vi.fn(async () => { throw new Error('OFFLINE'); });
    await deliver(event('测试甲的中期汇报什么时候', 'queued', boss));
    expect(local.stats().pendingReplies).toBe(1);
    config.participants = config.participants.filter(p => p.feishuOpenId !== employee.feishuOpenId);
    local.db.exec('UPDATE outbox SET next_at=0'); service.send = vi.fn();
    await service.tick(); expect(service.send).not.toHaveBeenCalled(); expect(local.stats().pendingReplies).toBe(0);
  });
  it('caches classification across retry but never accepts model writes, invented sources or arbitrary answers', async () => {
    const t = event('我的中期汇报什么时候', 'retry');
    await agent.route(t, employee, t.text); await agent.route(t, employee, t.text); expect(model.plan).toHaveBeenCalledOnce();
    model.plan.mockResolvedValue({ action: 'confirm', sql: 'DELETE FROM reports' });
    expect(await deliver(event('自动确认所有周报', 'attack'))).toContain('尚未提交'); expect(repository.confirm).not.toHaveBeenCalled();
    model.select.mockResolvedValue({ matches: [{ id: 'invented', next_week_work: [0] }] });
    expect(await deliver(t)).toContain('暂时未能完成'); expect(sent.at(-1)).not.toContain('来源');
  });
  it('does not forward empty results to ordinary chat or claim that a missing item never happened', async () => {
    repository.search.mockResolvedValue({ rows: [], partial: false });
    expect(await deliver(event('我的中期汇报什么时候'))).toBe('未查到相关时间记录。');
    expect(service.chat).not.toHaveBeenCalled(); expect(model.select).not.toHaveBeenCalled();
  });
});

describe('temporal grounding and bounded selection', () => {
  it('retains an explicit appointment and cancellation wording instead of substituting a week', () => {
    const records = evidenceFor([{ ...row, body: JSON.stringify({ this_week_work: [], next_week_work: ['中期汇报定于12月18日，原定12月16日的安排取消'] }) }], {}).records;
    expect(renderBriefTime(records, { question: '中期汇报什么时候', terms: ['中期汇报'], at }))
      .toBe('测试甲：中期汇报定于12月18日，原定12月16日的安排取消。');
  });
  it('looks in the source week for future activities and handles a year boundary', () => {
    const range = searchRange(query({ period: 'next_week', dateScope: 'activity' }), at);
    expect(range).toEqual({ start: '2026-12-07', end: '2026-12-13', activity: { start: '2026-12-14', end: '2026-12-20' } });
    expect(evidenceFor([row], range).records[0]).toMatchObject({ this_week_work: [], next_week_work: report.next_week_work });
    const r = { ...row, week_start: '2026-12-28', week_end: '2027-01-03' };
    expect(evidenceFor([r], {}).records[0].nextWeek).toEqual({ start: '2027-01-04', end: '2027-01-10' });
    expect(() => searchRange(query({ period: 'next_week' }), at)).toThrow('REPORT_FUTURE_RANGE');
  });
  it('rejects invalid dates and unsupported operations before tool execution', () => {
    expect(() => validatePlan({ action: 'query', period: 'dates', start: '2026-02-30', end: '2026-03-02' })).toThrow();
    expect(() => validatePlan({ action: 'query', sql: 'SELECT * FROM users' })).toThrow();
    expect(() => searchRange(query({ period: 'dates', start: '2020-01-01', end: '2026-12-10' }), at)).toThrow('REPORT_RANGE_TOO_LARGE');
  });
  it('only renders selected original evidence, rejects forged indices and reports truncation', () => {
    const records = evidenceFor([row], {}).records;
    expect(() => selectedEvidence({ matches: [{ id: row.id, next_week_work: [99] }] }, records)).toThrow();
    expect(() => selectedEvidence({ matches: [{ id: row.id, next_week_work: [0], answer: '汇报在周五' }] }, records)).toThrow();
    const selected = selectedEvidence({ matches: [{ id: row.id, next_week_work: [0] }] }, records);
    expect(selected[0].next_week_work).toEqual(['准备中期汇报内容']);
    expect(evidenceFor([{ ...row, body: 'x'.repeat(33000) }], {}).partial).toBe(true);
  });
  it('preserves legacy unstructured plans without asserting all their items happened during the source week', () => {
    const range = searchRange(query({ period: 'next_week', dateScope: 'activity' }), at);
    const records = evidenceFor([{ ...row, body: '下周准备中期汇报' }], range).records;
    expect(records[0]).toMatchObject({ legacy: true, this_week_work: ['下周准备中期汇报'], next_week_work: [] });
  });
});

describe('authorized content search SQL', () => {
  it('enforces scopes and active DB roles, selects latest revisions and ranks literal escaped keywords', async () => {
    const db = new DatabaseSync(':memory:');
    db.exec(`CREATE TABLE jinchan_report_member(id TEXT,app_id TEXT,open_id TEXT,display_name TEXT,role TEXT,active INTEGER);
      CREATE TABLE jinchan_weekly_report(id TEXT,employee_id TEXT,week_start TEXT,week_end TEXT,revision INTEGER,body TEXT);`);
    [employee,other,boss].forEach((p, i) => db.prepare('INSERT INTO jinchan_report_member VALUES(?,?,?,?,?,1)').run(String(i + 1),config.appId,p.feishuOpenId,p.name,p.role));
    const insert = (id, employeeId, start, revision, body) => db.prepare('INSERT INTO jinchan_weekly_report VALUES(?,?,?,?,?,?)').run(id,employeeId,start,weekRange(start).end,revision,body);
    insert('old', '1', '2026-12-07', 1, '中期汇报'); insert('current', '1', '2026-12-07', 2, '调试设备');
    insert('match', '1', '2026-11-30', 1, '完成100%_!验收'); insert('b', '2', '2026-12-07', 1, '中期汇报');
    insert('future', '1', '2026-12-14', 1, '未来');
    const calls = [];
    const c = { beginTransaction: vi.fn(), commit: vi.fn(), rollback: vi.fn(), release: vi.fn(), execute: async ({ sql }, values) => {
      calls.push({ sql, values }); return [db.prepare(sql).all(...values)];
    } };
    const pool = { getConnection: vi.fn(async () => c) }; const repo = new ReportRepository(pool, config.appId); repo.audit = vi.fn();
    try {
      const range = { start: '2026-06-15', end: '2026-12-13' };
      expect((await repo.search(employee, [employee], range, ['100%_!'], 'search')).rows.map(r => r.id)).toEqual(['match','current']);
      const sql = calls.find(c => c.sql.includes('LIMIT 65'));
      expect(sql.sql).not.toContain('100%'); expect(sql.values.at(-1)).toBe('%100!%!_!!%');
      expect((await repo.search(boss, [employee,other], { start: null, end: '2026-12-07', latest: true }, [], 'latest')).rows.map(r => r.id)).toEqual(['current','b']);
      await expect(repo.search(employee, [other], range, [], 'forbidden')).rejects.toThrow('FORBIDDEN');
      db.prepare('UPDATE jinchan_report_member SET active=0 WHERE id=?').run('1');
      await expect(repo.search(boss, [employee], range, [], 'revoked')).rejects.toThrow('IDENTITY_DISABLED');
      expect(c.rollback).toHaveBeenCalled();
      expect(repo.audit.mock.calls[0].slice(2)).toEqual(['1','weekly_query',['1'],range.start,range.end,2]);
    } finally { db.close(); }
  });
});

describe('Agent integration with the Harness model runtime', () => {
  it('provides valid message metadata and no executable tools for planning or evidence selection', async () => {
    const ctx = new Context(); const llm = new LlmRuntime(ctx); const requests = [];
    class Adapter extends LlmAdapter {
      providerInfo(provider) { return { id: provider, name: 'Test' }; }
      async *stream(request) { requests.push(request); yield { type: 'text-delta', text: JSON.stringify(requests.length === 1 ? query() : { matches: [] }) }; yield { type: 'finish', reason: { kind: 'stop' } }; }
    }
    try {
      llm.registerAdapter(['test'], new Adapter());
      const client = createReportAgentModel(llm, { provider: 'test', model: 'test' }, new AbortController().signal);
      expect(await client.plan({ text: '测试事项什么时候' })).toMatchObject({ action: 'query' });
      expect(await client.select({ records: [] })).toEqual({ matches: [] });
      expect(requests.every(r => r.tools.length === 0 && r.messages[0].id && r.messages[0].source.kind === 'user')).toBe(true);
    } finally { await ctx.fiber.dispose(); }
  });
});
