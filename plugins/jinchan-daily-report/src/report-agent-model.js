import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const planPrompt = readFileSync(new URL('../prompts/report-agent-plan.md', import.meta.url), 'utf8');
const evidencePrompt = readFileSync(new URL('../prompts/report-agent-evidence.md', import.meta.url), 'utf8');

/** Models propose a typed intent or source indices; they receive no executable tools. */
export function createReportAgentModel(llm, route, lifetime) {
  const json = async (system, input) => {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(90000)]);
    const call = await llm.prepareCall({ ...route, maxTokens: 2400 }, signal);
    let text = ''; let stopped = false;
    for await (const chunk of call.stream({ ...call.config, signal, system, tools: [], messages: [
      { id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text: JSON.stringify(input) }] },
    ] })) {
      if (chunk.type === 'text-delta') text += chunk.text;
      if (text.length > 16000) throw new Error('REPORT_AGENT_INVALID_OUTPUT');
      if (chunk.type === 'finish') {
        if (['error', 'aborted'].includes(chunk.reason.kind)) {
          const error = new Error('REPORT_AGENT_UNAVAILABLE');
          error.code = chunk.reason.failure?.code || 'REPORT_AGENT_UNAVAILABLE'; throw error;
        }
        stopped = chunk.reason.kind === 'stop';
      }
    }
    if (!stopped) throw new Error('REPORT_AGENT_UNAVAILABLE');
    try { return JSON.parse(text.trim().replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/, '$1')); }
    catch { throw new Error('REPORT_AGENT_INVALID_OUTPUT'); }
  };
  return { plan: input => json(planPrompt, input), select: input => json(evidencePrompt, input) };
}
