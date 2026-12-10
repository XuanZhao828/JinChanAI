import { createHash } from 'node:crypto';
import { dayAt, weekRange, validateWeek, dateRange } from './intent.js';
import { readableEmployees } from './identity.js';
import { canManageReports } from './roles.js';
import { isPrivateReportRequest } from './chat.js';
import { parseReportBody, renderStoredReport } from './report-body.js';
import { wantsBriefTime, renderBriefTime } from './report-answer.js';

export const privateReportNotice = '周报、员工工作安排和进度查询请私聊机器人。群里不展示员工记录；私聊可直接问“我的中期汇报什么时候”或“查询某人的安排”。';
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const invalid = () => { throw new Error('REPORT_AGENT_INVALID_OUTPUT'); };
const choices = (value, list, fallback) => list.includes(value ?? fallback) ? value ?? fallback : invalid();
const strings = (value, max, length) => {
  if (!Array.isArray(value) || value.length > max || value.some(s => typeof s !== 'string' || !s.trim() || s.length > length || /[\u0000-\u001f]/.test(s))) invalid();
  return [...new Set(value.map(s => s.trim()))];
};
export function validatePlan(value) {
  if (!value || Array.isArray(value) || typeof value !== 'object' || Object.keys(value).some(k => !['action','target','names','terms','view','period','dateScope','start','end','inheritTopic'].includes(k))) invalid();
  if (value.inheritTopic !== undefined && typeof value.inheritTopic !== 'boolean') invalid();
  const plan = {
    action: choices(value.action, ['draft','edit','query','chat','clarify']),
    target: choices(value.target, ['self','named','all','context'], 'self'),
    names: strings(value.names ?? [], 20, 80), terms: strings(value.terms ?? [], 6, 60),
    view: choices(value.view, ['reports','content'], 'content'),
    period: choices(value.period, ['recent','latest','this_week','last_week','two_weeks_ago','next_week','dates','context'], 'recent'),
    dateScope: choices(value.dateScope, ['report','activity'], 'report'),
    inheritTopic: value.inheritTopic === true,
  };
  if (plan.period === 'dates') {
    // weekRange strictly validates YYYY-MM-DD, including leap days.
    weekRange(value.start); weekRange(value.end);
    if (value.start > value.end) invalid();
    plan.start = value.start; plan.end = value.end;
  }
  return plan;
}
export function searchRange(plan, at, previous) {
  const current = weekRange(dayAt(at));
  if (plan.period === 'context') {
    if (!previous?.range) throw new Error('REPORT_CONTEXT_REQUIRED');
    return previous.range;
  }
  if (plan.period === 'latest') return { start: null, end: current.start, latest: true };
  let start, end;
  if (plan.period === 'recent') return { start: shift(current.start, -25 * 7), end: current.end };
  if (plan.period === 'dates') ({ start, end } = plan);
  else {
    const offset = { this_week: 0, last_week: -7, two_weeks_ago: -14, next_week: 7 }[plan.period];
    ({ start, end } = weekRange(shift(current.start, offset)));
  }
  if (Date.parse(end) - Date.parse(start) > 365 * 86400000) throw new Error('REPORT_RANGE_TOO_LARGE');
  if (plan.dateScope === 'activity') {
    if (start > shift(current.end, 7)) throw new Error('REPORT_FUTURE_RANGE');
    return { start: shift(weekRange(start).start, -7), end: end < current.end ? end : current.end, activity: { start, end } };
  }
  if (start > current.end || end > current.end) throw new Error('REPORT_FUTURE_RANGE');
  return { start: weekRange(start).start, end: weekRange(end).end };
}
const overlap = (a, b) => !b || a.start <= b.end && a.end >= b.start;
export function evidenceFor(rows, range) {
  const records = []; let length = 0; let partial = false;
  for (const row of rows) {
    validateWeek(row.week_start, row.week_end);
    let body; let legacy = false;
    try { body = parseReportBody(row.body); }
    catch { legacy = true; body = { this_week_work: [renderStoredReport(row.body)], next_week_work: [] }; }
    const thisWeek = { start: row.week_start, end: row.week_end };
    const nextWeek = { start: shift(row.week_start, 7), end: shift(row.week_end, 7) };
    const record = { id: String(row.id), name: row.display_name, revision: row.revision, thisWeek, nextWeek, legacy,
      this_week_work: overlap(thisWeek, range.activity) || legacy && overlap(nextWeek, range.activity) ? body.this_week_work : [],
      next_week_work: overlap(nextWeek, range.activity) ? body.next_week_work : [] };
    const size = JSON.stringify(record).length;
    if (length + size > 32000) { partial = true; continue; }
    length += size; records.push(record);
  }
  return { records, partial };
}
export function selectedEvidence(output, records) {
  if (!output || Object.keys(output).some(k => k !== 'matches') || !Array.isArray(output.matches) || output.matches.length > records.length) invalid();
  const seen = new Set();
  return output.matches.map(match => {
    if (!match || Object.keys(match).some(k => !['id','this_week_work','next_week_work'].includes(k))) invalid();
    const record = records.find(r => r.id === match.id);
    if (!record || seen.has(record.id)) invalid(); seen.add(record.id);
    const selected = { ...record };
    for (const key of ['this_week_work','next_week_work']) {
      const indices = match[key] ?? [];
      if (!Array.isArray(indices) || indices.length > record[key].length || new Set(indices).size !== indices.length
        || indices.some(i => !Number.isInteger(i) || i < 0 || i >= record[key].length)) invalid();
      selected[key] = indices.map(i => record[key][i]);
    }
    return selected;
  }).filter(r => r.this_week_work.length || r.next_week_work.length);
}

/** A bounded business Agent: intent -> authorized retrieval -> source selection -> evidence rendering.
 * Writes remain the existing human-confirmed service workflow; the model cannot call confirm or SQL.
 */
export class WeeklyReportAgent {
  constructor({ config, local, repository, model }) { Object.assign(this, { config, local, repository, model }); }
  grant(actor) { return createHash('sha256').update(JSON.stringify([this.config.appId, actor, this.config.participants])).digest('hex'); }
  context(t, actor) { return this.local.reportContext(actor.feishuOpenId, t.meta.chatId, this.grant(actor)); }
  remember(t, actor, context) { this.local.saveReportContext(actor.feishuOpenId, t.meta.chatId, this.grant(actor), context); }
  async group(t) {
    if (isPrivateReportRequest(t.text) || /安排|进度|汇报|报告|论文|什么时候|何时/.test(t.text)) return true;
    try { return validatePlan(await this.model.plan({ text: t.text, group: true })).action !== 'chat'; }
    catch { return true; } // Uncertain routing never gives the coding orchestrator employee questions.
  }
  async route(t, actor, text) {
    const context = this.context(t, actor);
    const stored = this.local.reportPlan(t.id, this.grant(actor));
    if (stored) return stored;
    const editing = this.local.editing(actor.feishuOpenId, t.meta.chatId);
    const plan = /^修改\s*[:：]/.test(text) ? validatePlan({ action: 'edit' }) : validatePlan(await this.model.plan({
      text, today: dayAt(t.at), group: false, self: actor.name,
      names: this.config.participants.map(p => p.name), context, editing: Boolean(editing),
    }));
    this.local.saveReportPlan(t.id, this.grant(actor), plan);
    if (plan.action === 'chat') this.local.clearReportContext(actor.feishuOpenId, t.meta.chatId);
    return plan;
  }
  draftIntent(text, at, editing = false) {
    const material = text.replace(/^(?:提交周报|周报|我的周报|自己的周报)\s*[:：]?\s*/, '');
    const header = material.match(/^(?:我(?:在)?\s*)?(?:\d{4}-\d{1,2}-\d{1,2}(?:\s*(?:至|到|~)\s*\d{4}-\d{1,2}-\d{1,2})?|上上周|上周|本周|这周|今天|昨天|昨日|前天|下下周|下周(?!工作|计划|准备)|明天|后天)/)?.[0] || '';
    return { kind: 'draft', text: material, ...dateRange(editing ? '' : header, at) };
  }
  async query(t, actor, text, plan) {
    if (t.meta.direct !== true) return privateReportNotice;
    const context = this.context(t, actor);
    const permitted = readableEmployees(this.config, actor);
    // Explicit configured names are checked even if the model dropped them.
    if (this.config.participants.some(p => text.includes(p.name) && !permitted.some(a => a.feishuOpenId === p.feishuOpenId))) return '你没有查询该员工周报的权限，请联系管理员。';
    let names = plan.names;
    if (plan.target === 'self' || /(?:我的|我自己|查询我|查看我|我这|我下|我上)/.test(text)) names = [actor.name];
    else if (plan.target === 'all') names = permitted.map(p => p.name);
    else if (plan.target === 'context') {
      if (!context?.names?.length || context.names.length > 1 && /他|她|这个|那个人/.test(text)) return '请说明要查询哪位员工、哪个事项，我会按权限查询已确认的周报。';
      names = context.names;
    }
    const explicit = this.config.participants.filter(p => text.includes(p.name)).map(p => p.name);
    if (explicit.length && plan.target !== 'all' && !/(?:我的|我自己|查询我|查看我)/.test(text)) {
      // A new explicit person replaces a stale inferred target. Keep unknown model-parsed names
      // so a request containing an unrecognized second person cannot silently become a partial query.
      names = [...new Set([...explicit, ...plan.names.filter(name => !this.config.participants.some(p => p.name === name))])];
    }
    if (!names.length) return '请说明要查询的员工姓名，或说“查询我自己的安排”。';
    const targets = names.map(name => permitted.find(p => p.name === name));
    if (targets.some(p => !p)) return '未找到可查询的员工，或你没有查询权限。请核对姓名并联系管理员确认授权。';
    let range;
    try { range = searchRange(plan, t.at, context); }
    catch { return '请明确查询的周次或日期（YYYY-MM-DD），一次最多查询一年；追问需要先确定人员和事项。'; }
    const terms = plan.terms.length ? plan.terms : plan.inheritTopic ? context?.terms || [] : [];
    if (plan.inheritTopic && !terms.length) return '请补充你想追问的具体事项，例如“中期汇报”，我会重新查询已确认的记录。';
    const result = await this.repository.search(actor, targets, range, terms, t.id);
    const { records, partial } = evidenceFor(result.rows, range);
    const selected = plan.view === 'reports' || !records.length ? records : selectedEvidence(await this.model.select({ question: text, terms, records }), records);
    this.remember(t, actor, { names, terms, range, action: 'query' });
    if (plan.view === 'content' && wantsBriefTime(text)) return renderBriefTime(selected, { question: text, terms, at: t.at, partial: result.partial || partial });
    const intro = canManageReports(actor) ? `${actor.name}领导，你好，现在为你展示${names.join('、')}的${plan.view === 'reports' ? '周报' : '工作记录'}。\n\n` : '';
    const scope = range.latest ? `截至 ${range.end} 的最近一份已确认周报` : `${range.start} 至 ${range.end} 的已确认周报`;
    if (!selected.length) return intro + `在${names.join('、')}的${scope}中，未检索到与本次问题相关的内容。草稿不计入查询；这不代表该事项从未发生。` + (result.partial || partial ? '候选较多，请缩小日期范围或补充事项关键词后再查。' : '');
    const parts = selected.map(record => {
      const sections = [record.this_week_work.length ? `${record.legacy ? '历史周报原文（未分栏，不能据此分配计划周次）' : `本周工作（${record.thisWeek.start} 至 ${record.thisWeek.end}）`}：\n${record.this_week_work.map(s => `• ${s}`).join('\n')}` : '',
        record.next_week_work.length ? `下周计划（${record.nextWeek.start} 至 ${record.nextWeek.end}）：\n${record.next_week_work.map(s => `• ${s}`).join('\n')}` : ''].filter(Boolean);
      return `${record.name}｜来源：${record.thisWeek.start} 至 ${record.thisWeek.end} 周报，第${record.revision}版\n${sections.join('\n')}`;
    });
    let body = intro; let shown = 0;
    for (const part of parts) { if (body.length + part.length > 5800) break; body += part + '\n\n'; shown++; }
    if (/什么时候|何时|哪天|几号|时间|日期/.test(text)) body += '以上日期是工作/计划所属的周次。“准备汇报”不等于正式汇报已排期；具体日期以原文明确记载为准，未写明就无法确认。\n';
    if (result.partial || partial || shown < parts.length) body += '结果较多，本次只展示部分候选记录；请指定员工、周次或更具体的事项继续查询。\n';
    return body.trim();
  }
}
