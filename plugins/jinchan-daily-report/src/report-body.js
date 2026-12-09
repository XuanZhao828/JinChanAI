import { weeklyReportTemplate, validateReportTemplate } from './report-template.js';

/** Ownership/date/version stay in server-owned columns, outside the template's report body. */
export const MAX_REPORT_JSON_CHARS = weeklyReportTemplate.limits.maxJsonChars;
const invalid = () => { throw new Error('REPORT_BODY_INVALID'); };
function keys(value, expected) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.getPrototypeOf(value) !== Object.prototype
    || Object.keys(value).length !== expected.length || expected.some(key => !Object.hasOwn(value, key))) invalid();
}
function text(value, max, required = false) {
  if (typeof value !== 'string' || value.length > max || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value)
    || required && !value.trim()) invalid();
  return value;
}
function list(value, max, item) {
  if (!Array.isArray(value) || value.length > max) invalid();
  return value.map(item);
}
/** Strict JSON: no prose, fences, coercion, unknown fields, hidden metadata, or silently dropped content. */
export function createReportBodyCodec(template = weeklyReportTemplate) {
  const { sections, limits, emptySectionText } = validateReportTemplate(template);
  const render = report => sections.map(({ key, title }) => title + '\n' + (report[key].length
    ? report[key].map((item, i) => `${i + 1}. ${item}`).join('\n') : emptySectionText)).join('\n\n');
  const parse = body => {
    if (typeof body !== 'string' || body.length > limits.maxJsonChars) invalid();
    let value;
    try { value = JSON.parse(body); } catch { invalid(); }
    keys(value, sections.map(section => section.key));
    const report = Object.fromEntries(sections.map(({ key }) => [key,
      list(value[key], limits.maxItemsPerSection, item => text(item, limits.maxItemChars, true))]));
    if (!Object.values(report).some(items => items.length) || render(report).length > limits.maxDisplayChars) invalid();
    return report;
  };
  return { parse, normalize: body => JSON.stringify(parse(body)), render: body => render(parse(body)) };
}
const codec = createReportBodyCodec();
export const parseReportBody = codec.parse;
/** Canonical key order/JSON formatting; all business strings and array order are preserved. */
export const normalizeReportBody = codec.normalize;
/** Every validated business field is visible before confirmation, with no second model call. */
export const renderReportBody = codec.render;
export function isStructuredReport(body) {
  try { parseReportBody(body); return true; } catch { return false; }
}
/** Previously confirmed text stays readable, without rewriting or inventing structure for historical facts. */
export function renderStoredReport(body) {
  return isStructuredReport(body) ? renderReportBody(body) : String(body ?? '');
}
