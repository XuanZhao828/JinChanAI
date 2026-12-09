import { canSubmitReport, canManageReports } from './roles.js';

export const dayAt = date => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(date));
const shift = (day, n) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const validDay = s => /^\d{4}-\d{2}-\d{2}$/.test(s) && Number.isFinite(Date.parse(`${s}T00:00:00Z`)) && shift(s, 0) === s;
export function weekRange(day) {
  if (!validDay(day)) throw new Error('REPORT_DATE_INVALID');
  const weekday = new Date(`${day}T00:00:00Z`).getUTCDay() || 7;
  const start = shift(day, 1 - weekday);
  return { start, end: shift(start, 6) };
}
export function validateWeek(start, end) {
  const week = weekRange(start);
  if (week.start !== start || week.end !== end) throw new Error('REPORT_DATE_INVALID');
  return week;
}
export function dateRange(text, at, query = false) {
  const today = dayAt(at), current = weekRange(today);
  const explicit = text.match(/\d{4}-\d{1,2}-\d{1,2}/g) || [];
  if (explicit.some(d => !validDay(d)) || explicit.length > 2) throw new Error('日期请用 YYYY-MM-DD，例如 2026-12-07。');
  let start = current.start, end = current.end;
  if (explicit.length) {
    if (explicit[0] > (explicit[1] || explicit[0])) throw new Error('开始日期不能晚于结束日期。');
    start = weekRange(explicit[0]).start; end = weekRange(explicit[1] || explicit[0]).end;
  } else if (/上上周/.test(text)) ({ start, end } = weekRange(shift(today, -14)));
  else if (/上周/.test(text)) ({ start, end } = weekRange(shift(today, -7)));
  else if (/本周|这周/.test(text)) { /* Explicit current week wins over latest. */ }
  else if (/前天|昨天|昨日|今天|今日/.test(text)) ({ start, end } = weekRange(shift(today, /前天/.test(text) ? -2 : /昨天|昨日/.test(text) ? -1 : 0)));
  else if (/最近\s*[七7]\s*天/.test(text)) start = weekRange(shift(today, -6)).start;
  else if (/下周|下下周|明天|后天|\d+月\d+日|上月|本月|最近\s*[\d一二三四五六七八九十两]+\s*[天周]/.test(text)) throw new Error('请注明本周、上周或具体日期；不提交未来周的周报，下周计划写在本周周报中。');
  else if (query && /最近|最新|上一次|最后一次/.test(text)) return { start: null, end: current.start, latest: true };
  if (start > current.start || end > current.end || Date.parse(end) - Date.parse(start) > 34 * 86400000) throw new Error('请选择本周或过去的周，查询范围最多5周。');
  if (!query && shift(start, 6) !== end) throw new Error('一次提交一份周报，请注明一周的日期。');
  return { start, end };
}
export function parseIntent(text, at, actor, participants = []) {
  text = text.trim();
  if (!text || /^(帮助|周报帮助|周报|开始|你好|help)$/i.test(text)) return { kind: 'help' };
  if (/^(确认|取消)|^提交(?:\s|$)/.test(text)) {
    const match = /^(确认|提交|取消)\s+([A-F0-9]{12})$/i.exec(text);
    return match ? { kind: match[1] === '取消' ? 'cancel' : 'confirm', code: match[2].toUpperCase() } : { kind: 'confirmationHelp' };
  }
  if (/^(重试|重新整理)$/.test(text)) return { kind: 'retry' };
  const materialPrefix = /^(?:提交周报|周报\s*[:：]|(?:我|自己)的周报\s*[:：]|(?:本周|这周|上周|上上周)工作)/.test(text);
  if (!materialPrefix && /^(?:提交日报|日报(?:帮助|[:：]|$))|^(?:查询|查看|看看).*日报|^(?:我|自己|最近|最新).{0,12}日报[?？。]?$/.test(text)) return { kind: 'legacyHelp' };
  const shortReport = /^(?:最近|最新|上一次|最后一次|今天|昨天|本周|这周|上周|上上周)的?周报[?？。]?$/.test(text);
  if (shortReport && canSubmitReport(actor)) text = `我的${text}`;
  const selfReport = /^(?:我|自己)的?(?:(?:今天|昨天|昨日|前天|本周|这周|上周|上上周|最近|最新|上一次|最后一次)的?)?周报[?？。]?$/.test(text);
  const namedReport = canManageReports(actor) && participants.some(p => text.startsWith(p.name)
    && /^(?:的)?(?:(?:本周|这周|上周|上上周|最近|最新|上一次|最后一次)的?)?周报[?？。]?$/.test(text.slice(p.name.length)));
  const query = canManageReports(actor) && !canSubmitReport(actor) || !materialPrefix && (selfReport || namedReport || /^(查询|查看|看看)|我.*(干了什么|做了什么|干了啥|做了啥|的周报)|周报.*(记录|查询)/.test(text));
  if (query) return { kind: 'query', text, ...dateRange(text, at, true) };
  const material = text.replace(/^(?:提交周报|周报|我的周报|自己的周报)\s*[:：]?\s*/, '');
  // Only the leading period identifies the report week. Dates and next-week plans in the body are material.
  const header = material.match(/^(?:我(?:在)?\s*)?(?:\d{4}-\d{1,2}-\d{1,2}(?:\s*(?:至|到|~)\s*\d{4}-\d{1,2}-\d{1,2})?|上上周|上周|本周|这周|今天|昨天|昨日|前天|下下周|下周(?!工作|计划|准备)|明天|后天)/)?.[0] || '';
  return { kind: 'draft', text: material, ...dateRange(header, at) };
}
