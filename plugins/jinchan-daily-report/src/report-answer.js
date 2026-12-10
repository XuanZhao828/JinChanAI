import { dayAt } from './intent.js';

export const wantsBriefTime = text => /什么时候|何时|哪天|几号|几点|时间|日期/.test(text)
  && !/来源|出处|依据|原文|详细|完整/.test(text);

function shortRange(range, at) {
  const [y, m, d] = range.start.split('-').map(Number);
  const [ey, em, ed] = range.end.split('-').map(Number);
  const year = Number(dayAt(at).slice(0, 4));
  const start = `${y !== year || y !== ey ? `${y}年` : ''}${m}月${d}日`;
  const end = `${ey !== y ? `${ey}年` : ''}${em !== m || ey !== y ? `${em}月` : ''}${ed}日`;
  return `${start}至${end}`;
}

/** Compact answers still use confirmed original text and source-relative weeks, never invented dates. */
export function renderBriefTime(records, { question, terms, at, partial = false }) {
  const mentionedTerms = terms.filter(term => question.includes(term));
  const entries = records.flatMap(r => [
    ...r.this_week_work.map(text => ({ name: r.name, text, range: r.thisWeek, legacy: r.legacy, planned: false })),
    ...r.next_week_work.map(text => ({ name: r.name, text, range: r.nextWeek, planned: true })),
  ]);
  const lines = [];
  for (const name of new Set(entries.map(e => e.name))) {
    const own = entries.filter(e => e.name === name);
    // Prefer the asked-about event over a synonym describing a different stage (报告 vs 汇报).
    const direct = own.filter(e => mentionedTerms.some(term => e.text.includes(term)));
    for (const entry of direct.length ? direct : own) {
      const text = entry.text.trim().replace(/[。；;\s]+$/, '');
      const dated = /\d{1,2}月\d{1,2}[日号]|\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(text);
      // Explicit dates retain their original context: e.g. a postponed/cancelled appointment is not a confirmed date.
      const line = dated || entry.legacy ? `${name}：${text}。`
        : entry.planned ? `${name}计划在${shortRange(entry.range, at)}${text}。`
          : `${name}：${shortRange(entry.range, at)}，${text}。`;
      if (!lines.includes(line)) lines.push(line);
    }
  }
  if (!lines.length) return '未查到相关时间记录。' + (partial ? '请缩小查询范围后再查。' : '');
  let reply = ''; let shown = 0;
  for (const line of lines) {
    if (reply.length + line.length > 5800) break;
    reply += (reply ? '\n' : '') + line; shown++;
  }
  // A preparation week answers when preparation is planned, not when the actual presentation happens.
  if (lines.length === 1 && /汇报/.test(question) && /准备|筹备/.test(lines[0])
    && !entries.some(e => /\d{1,2}月\d{1,2}[日号]|\d{4}[-/]\d{1,2}[-/]\d{1,2}/.test(e.text))) reply += '正式汇报日期未记录。';
  if (partial || shown < lines.length) reply += '\n结果较多，请缩小范围。';
  return reply;
}
