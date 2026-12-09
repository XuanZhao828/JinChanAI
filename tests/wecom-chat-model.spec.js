import { describe, it, expect } from 'vitest';
import { Context } from '@deepseek-ai/cordis';
import { LlmRuntime, LlmAdapter } from '@deepseek-ai/dsh-llm';
import { createChatter } from '../plugins/jinchan-daily-report/src/chat.js';

describe('WeCom ordinary chat through the Harness model runtime', () => {
  it.each([true, false])('retains multi-turn history without failing before dispatch (group=%s)', async group => {
    const ctx = new Context();
    const llm = new LlmRuntime(ctx);
    const requests = [];
    class ChatAdapter extends LlmAdapter {
      providerInfo(provider) { return { id: provider, name: 'Test' }; }
      async *stream(request) {
        requests.push(request);
        yield { type: 'text-delta', text: '你好，我是金蝉AI助手。' };
        yield { type: 'finish', reason: { kind: 'stop' } };
      }
    }
    try {
      llm.registerAdapter(['test'], new ChatAdapter());
      const chat = createChatter(llm, { provider: 'test', model: 'chat' }, new AbortController().signal);
      const first = await chat('你好', [], group);
      await expect(chat('请继续介绍', [{ input: '你好', output: first }], group)).resolves.toBe(first);
      expect(requests).toHaveLength(2);
      const second = requests[1];
      expect(second.messages.map(m => m.role)).toEqual(['user', 'assistant', 'user']);
      expect(second.messages[1].content).toEqual([{ type: 'text', text: first }]);
      expect(second.messages[1].source).toMatchObject({ kind: 'model', provider: 'test', model: 'chat' });
      expect(second.messages.every(m => typeof m.id === 'string' && m.id.length > 0)).toBe(true);
      expect(second.tools).toEqual([]);
      expect(second.system).toContain(group ? '企业微信群聊' : '企业微信私聊');
    } finally { await ctx.fiber.dispose(); }
  });

  it.each(['error', 'aborted'])('preserves diagnostic failure codes for %s finishes without accepting partial output', async kind => {
    const llm = { prepareCall: async config => ({ config, stream: async function* () {
      yield { type: 'text-delta', text: '未完成的内容' };
      yield { type: 'finish', reason: { kind, failure: { code: 'TIMEOUT', message: 'Model request timed out' } } };
    } }) };
    const chat = createChatter(llm, { provider: 'test', model: 'chat' }, new AbortController().signal);
    await expect(chat('你好', [], true)).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});
