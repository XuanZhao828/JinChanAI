import { describe, it, expect, vi } from 'vitest';
import { createWecomKind, toOrchestratorTrigger } from '../plugins/jinchan-daily-report/src/wecom-source.js';
import { WecomChannel } from '../plugins/jinchan-daily-report/src/wecom.js';
import { isPrivateReportRequest } from '../plugins/jinchan-daily-report/src/chat.js';

const now = () => Math.floor(Date.now() / 1000);
const receivedAt = new Date().toISOString();
const base = { id: 'wecom:test', source: 'wecom', human: true, actor: { source: 'wecom', id: 'wo1' },
  addressed: 'mention', at: receivedAt, text: '请帮我看一下项目进度',
  meta: { direct: false, groupId: 'group1', chatId: 'wecom:hash', reqId: 'req1', receivedAt,
    responseUrl: 'https://qyapi.weixin.qq.com/cgi-bin/aibot/response?response_code=1' } };
const frame = (text, chattype) => ({ cmd: 'aibot_msg_callback', headers: { req_id: `req-${Math.random()}` },
  body: { aibotid: 'aib_test', msgid: `m-${Math.random()}`, chattype, from: { userid: 'wo1' }, msgtype: 'text', text: { content: text },
    ...(chattype === 'group' ? { chatid: 'group1' } : {}), create_time: now() } });

class FakeClient {
  constructor() { this.sent = []; this.replies = []; this.handlers = new Map(); }
  on(name, handler) { this.handlers.set(name, handler); }
  connect() {}
  async sendMessage(chatid, body) { this.sent.push({ chatid, body }); }
  async replyStream(frame, streamId, content, finish) { this.replies.push({ frame, streamId, content, finish }); }
  async updateTemplateCard() {}
}

describe('WeCom orchestrator source', () => {
  it('turns group mentions into orchestrator triggers and ignores private messages', () => {
    const trigger = toOrchestratorTrigger(base);
    expect(trigger.threads).toEqual([{ source: 'wecom', id: 'hash' }]);
    expect(trigger.channel).toEqual({ source: 'wecom', thread: 'wecom:hash', address: {
      chatId: 'wecom:hash', groupId: 'group1', userId: 'wo1', reqId: 'req1', receivedAt,
      responseUrl: 'https://qyapi.weixin.qq.com/cgi-bin/aibot/response?response_code=1' } });
    expect(trigger.meta.silentAcknowledgement).toBe(true);
    expect(toOrchestratorTrigger({ ...base, meta: { direct: true } })).toBeUndefined();
  });

  it('lists only group mentions and admits unlisted addressed members through policy', () => {
    const kind = createWecomKind({ sendTo: async () => {} });
    expect(kind.scope({ meta: { direct: false } })).toEqual({ listened: true, observed: false, row: 'group' });
    expect(kind.scope({ meta: { direct: true } }).listened).toBe(false);
    expect(kind.policy.schema.parse({}).allowed).toEqual([]);
    expect(kind.policy.rows()[0].id).toBe('group');
    expect(kind.policy.explicit.zh).toContain('@');
  });

  it('sends proactive replies through the shared connection', async () => {
    const sent = [];
    const kind = createWecomKind({ sendTo: async (address, text) => sent.push({ address, text }) });
    const message = { channel: { source: 'wecom', thread: 'wecom:hash', address: { groupId: 'group1' } }, text: '结果' };
    await expect(kind.channel.send({}, message)).resolves.toBe('sent');
    expect(sent).toEqual([{ address: { groupId: 'group1' }, text: '结果' }]);
    await expect(kind.channel.send({}, { channel: { address: {} } })).resolves.toBe('gone');
  });

  it('prefers response_url, then a passive reply, then the active send', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ errcode: 0, errmsg: 'ok' }) }));
    const previous = globalThis.fetch; globalThis.fetch = fetchMock;
    try {
      const channel = new WecomChannel({ config: { botId: 'aib_test' }, credentials: { botId: 'aib_test', secret: 'x' },
        receive: async () => 'filtered', tick: async () => {}, Client: FakeClient });
      channel.state = 'ready';
      await channel.sendTo({ groupId: 'group1', responseUrl: 'https://qyapi.weixin.qq.com/cgi-bin/aibot/response?response_code=1', reqId: 'r1', receivedAt }, 'hello');
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(channel.client.replies).toHaveLength(0);
      expect(channel.client.sent).toHaveLength(0);
      expect(channel.lastSend.mode).toBe('response_url');

      // The URL is one-shot; a fresh callback uses the passive stream instead.
      await channel.sendTo({ groupId: 'group1', reqId: 'r2', receivedAt }, 'again');
      expect(channel.client.replies).toHaveLength(1);
      expect(channel.lastSend.mode).toBe('passive');

      // An expired callback falls back to the WS active send.
      await channel.sendTo({ groupId: 'group1', reqId: 'r3', receivedAt: new Date(Date.now() - 10 * 60 * 1000).toISOString() }, 'late');
      expect(channel.client.sent).toHaveLength(1);
      expect(channel.lastSend.mode).toBe('active');
    } finally { globalThis.fetch = previous; }
  });

  it('routes group non-report mentions to orchestration and report material to the weekly flow', async () => {
    const received = []; const orchestrated = [];
    const channel = new WecomChannel({ config: { botId: 'aib_test' }, credentials: { botId: 'aib_test', secret: 'x' },
      receive: async t => { received.push(t.text); return 'stored'; },
      orchestrate: async t => { orchestrated.push(t.text); return 'stored'; },
      tick: async () => {}, cardStatus: () => undefined,
      cardJournal: { accepted: () => {}, markAccepted: () => {} }, Client: FakeClient });
    channel.state = 'ready';

    await channel.handle(frame('请帮我看一下项目进度', 'group'));
    expect(orchestrated).toEqual(['请帮我看一下项目进度']);
    expect(received).toEqual([]);
    // Group orchestration sends no immediate acknowledgement.
    expect(channel.client.replies).toHaveLength(0);

    await channel.handle(frame('查询我的周报', 'group'));
    expect(received).toEqual(['查询我的周报']);
    expect(orchestrated).toHaveLength(1);

    // Work material without the word "周报" also stays on the private report flow.
    await channel.handle(frame('本周完成联调，下周准备验收', 'group'));
    expect(received).toEqual(['查询我的周报', '本周完成联调，下周准备验收']);
    expect(orchestrated).toHaveLength(1);
    expect(isPrivateReportRequest('本周完成联调，下周准备验收')).toBe(true);
    expect(isPrivateReportRequest('请帮我看一下项目进度')).toBe(false);

    await channel.handle(frame('你好', 'single'));
    expect(received).toEqual(['查询我的周报', '本周完成联调，下周准备验收', '你好']);
    expect(orchestrated).toHaveLength(1);
  });

  it('sends active markdown to the group and splits oversized text', async () => {
    const channel = new WecomChannel({ config: { botId: 'aib_test' }, credentials: { botId: 'aib_test', secret: 'x' },
      receive: async () => 'filtered', tick: async () => {}, Client: FakeClient });
    channel.state = 'ready';
    await channel.sendActive('group1', 'x'.repeat(8000));
    expect(channel.client.sent.length).toBeGreaterThan(1);
    expect(channel.client.sent.every(item => item.chatid === 'group1' && item.body.msgtype === 'markdown')).toBe(true);
    expect(channel.client.sent.map(item => item.body.markdown.content).join('')).toHaveLength(8000);
  });
});
