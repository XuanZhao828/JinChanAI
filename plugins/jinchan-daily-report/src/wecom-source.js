import { z } from 'zod';

/** Source kind ID for WeCom group messages routed into the orchestrator. */
export const WECOM_SOURCE = 'wecom';
const AllowedSchema = z.object({ id: z.string().trim().min(1).max(200), name: z.string().trim().max(100).optional() }).strict();
/** Configuration of the WeCom Source; credentials stay in the private daily-report config. */
const WecomConfigSchema = z.object({}).strict();
/** Policy part of the WeCom Source: the group admission row is added by Policy itself. */
const WecomPolicySchema = z.object({ allowed: z.array(AllowedSchema).default([]) }).strict();

/**
 * Turn a normalized group mention into an orchestrator Trigger. Direct messages are
 * weekly-report material and never reach the orchestrator.
 */
export function toOrchestratorTrigger(t) {
  if (t?.meta?.direct !== false || typeof t.meta.groupId !== 'string' || typeof t.meta.chatId !== 'string') return undefined;
  // meta.chatId is already `wecom:<stable hash>`; the ThreadRef id omits the source prefix.
  const id = t.meta.chatId.replace(/^wecom:/, '');
  return {
    ...t,
    meta: { ...t.meta, silentAcknowledgement: true },
    threads: [{ source: WECOM_SOURCE, id }],
    channel: {
      source: WECOM_SOURCE, thread: `${WECOM_SOURCE}:${id}`,
      address: {
        chatId: t.meta.chatId, groupId: t.meta.groupId, userId: String(t.actor?.id ?? ''),
        reqId: String(t.meta.reqId ?? ''), receivedAt: String(t.meta.receivedAt ?? ''),
        ...(typeof t.meta.responseUrl === 'string' ? { responseUrl: t.meta.responseUrl } : {}),
      },
    },
  };
}

/**
 * Build the WeCom Source kind. `sendActive` uses the already-open bot long connection;
 * a second connection would replace the running weekly-report channel.
 */
export function createWecomKind({ sendTo }) {
  return {
    kind: WECOM_SOURCE,
    title: { zh: '企业微信', en: 'WeCom' },
    description: {
      zh: '接收群聊中 @ 机器人的消息并进入 Superagent 编排；私聊消息仍由周报流程处理。',
      en: 'Receives group mentions into Superagent orchestration; direct messages stay with the weekly-report flow.',
    },
    schema: WecomConfigSchema,
    fields: [],
    health: [WECOM_SOURCE],
    scope({ meta }) {
      // Every group the bot has joined may address it; unaddressed traffic is not observed.
      return meta.direct === false
        ? { listened: true, observed: false, row: 'group' }
        : { listened: false, reason: 'direct_use_weekly_report' };
    },
    channel: {
      allowed(address) { return typeof address.groupId === 'string' && address.groupId.length > 0; },
      async send(_host, message) {
        const address = message.channel.address;
        if (!address.groupId) return 'gone';
        await sendTo(address, message.text);
        return 'sent';
      },
      link() { return { url: '', label: { zh: '企微群', en: 'WeCom group' } }; },
    },
    policy: {
      schema: WecomPolicySchema,
      fields: [{
        key: 'allowed', type: 'rows', label: { zh: '允许的成员', en: 'Allowed members' },
        columns: [{ key: 'id', label: { zh: '企微 userid', en: 'WeCom userid' }, type: 'text' }],
      }],
      explicit: { zh: '在群里 @ 机器人', en: 'Mentions the bot in a group chat' },
      rows() {
        return [{
          id: 'group', label: { zh: '群聊 @', en: 'Group @' },
          note: { zh: '群聊中 @ 机器人的消息', en: 'A mention in a group chat' },
          cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false },
        }];
      },
    },
  };
}
