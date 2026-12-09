import { readFileSync } from 'node:fs';
import { createReportBodyCodec } from './report-body.js';
import { weeklyReportTemplate, validateReportTemplate } from './report-template.js';
const instructions = readFileSync(new URL('../prompts/weekly-report.md', import.meta.url), 'utf8').trim();
export function createDrafter(llm, route, lifetime, template = weeklyReportTemplate) {
  const definition = validateReportTemplate(template);
  const codec = createReportBodyCodec(definition);
  const system = `${instructions}\n\n独立周报模板定义（只用于约束输出，不要原样返回）：\n${JSON.stringify(definition, null, 2)}`;
  return async (raw, period) => {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(90000)]);
    const call = await llm.prepareCall({ ...route, maxTokens: 2400 }, signal);
    let text = ''; let finished = false;
    for await (const chunk of call.stream({ ...call.config, signal, system,
      messages: [{ role: 'user', content: [{ type: 'text', text: JSON.stringify({ weekStart: period.start, weekEnd: period.end, employeeMaterial: raw }) }] }], tools: [] })) {
      if (chunk.type === 'text-delta') text += chunk.text;
      if (text.length > definition.limits.maxJsonChars) throw new Error('MODEL_OUTPUT_TOO_LONG');
      if (chunk.type === 'finish') {
        if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
          const error = new Error(chunk.reason.failure?.message || 'MODEL_UNAVAILABLE');
          error.code = chunk.reason.failure?.code || 'MODEL_UNAVAILABLE';
          throw error;
        }
        finished = chunk.reason.kind === 'stop';
      }
    }
    if (!finished || !text.trim()) throw new Error('MODEL_OUTPUT_INCOMPLETE');
    return codec.normalize(text);
  };
}
