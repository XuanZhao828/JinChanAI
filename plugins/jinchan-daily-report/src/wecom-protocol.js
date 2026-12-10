import { createHash } from 'node:crypto';
import { isReportCardTask, cardActions } from './wecom-cards.js';

const hash = values => createHash('sha256').update(JSON.stringify(values)).digest('hex');
const identifier = (s, max = 512) => typeof s === 'string' && s.length > 0 && s.length <= max && !/[\u0000-\u001f\u007f]/.test(s);
export const wecomMessageId = (bot, message) => `wecom:${hash([bot, message])}`;
export const wecomCardEventId = (bot, message) => `wecom-card:${hash([bot, message])}`;
export const wecomChatId = (bot, user) => `wecom:${hash([bot, user])}`;
export const wecomGroupChatId = (bot, group) => `wecom:${hash(['group', bot, group])}`;
/** Only the official WeCom active-reply URL may be POSTed back; ignore any other callback URL. */
export function trustedResponseUrl(value) {
  if (typeof value !== 'string') return undefined;
  try {
    const parsed = new URL(value);
    return parsed.protocol === 'https:' && parsed.hostname === 'qyapi.weixin.qq.com'
      && parsed.pathname === '/cgi-bin/aibot/response' ? value : undefined;
  } catch { return undefined; }
}

/** Template-card events arrive on the same authenticated socket, not as user-supplied text. */
export function normalizeWecomCardEvent(frame, botId, now = Date.now()) {
  const b = frame?.body, e = b?.event;
  const action = e?.template_card_event || e;
  if (frame?.cmd !== 'aibot_event_callback' || b?.aibotid !== botId || b.msgtype !== 'event'
    || e?.eventtype !== 'template_card_event' || !isReportCardTask(action?.task_id)
    || !cardActions.includes(action?.event_key) || action.card_type && action.card_type !== 'button_interaction'
    || b.chattype !== 'single' && !(b.chattype === undefined && !b.chatid)) return null;
  const t = normalizeWecomMessage({ ...frame, cmd: 'aibot_msg_callback', body: { ...b, chattype: 'single', msgtype: 'text', text: { content: '' } } }, botId, now);
  if (!t) return null;
  t.id = wecomCardEventId(botId, b.msgid);
  t.meta.messageType = 'card'; t.meta.cardTaskId = action.task_id; t.meta.cardAction = action.event_key;
  return t;
}

/** Only authenticated SDK callbacks enter here; names, quotes and URLs never confer identity. */
export function normalizeWecomMessage(frame, botId, now = Date.now()) {
  const b = frame?.body;
  if (frame?.cmd !== 'aibot_msg_callback' || b?.aibotid !== botId || !['single', 'group'].includes(b.chattype)
    || !identifier(b.from?.userid) || !identifier(b.msgid) || !identifier(frame.headers?.req_id)) return null;
  const direct = b.chattype === 'single';
  if (!direct && !identifier(b.chatid)) return null;
  const rawTime = b.create_time;
  const time = rawTime === undefined ? now : typeof rawTime === 'number' ? rawTime * (rawTime < 1e11 ? 1000 : 1) : NaN;
  if (!Number.isFinite(time) || time <= 0 || time > now + 300000) return null;
  const text = b.msgtype === 'text' ? b.text?.content : b.msgtype === 'voice' ? b.voice?.content : '';
  if (typeof text !== 'string') return null;
  return {
    id: wecomMessageId(botId, b.msgid), source: 'wecom', human: true,
    actor: { source: 'wecom', id: b.from.userid }, addressed: direct ? 'direct' : 'mention', at: new Date(time).toISOString(),
    text: text.slice(0, 8001), meta: {
      botId, direct, chatId: direct ? wecomChatId(botId, b.from.userid) : wecomGroupChatId(botId, b.chatid), messageId: b.msgid,
      ...(!direct ? { groupId: b.chatid } : {}),
      ...(trustedResponseUrl(b.response_url) ? { responseUrl: trustedResponseUrl(b.response_url) } : {}),
      reqId: frame.headers.req_id, receivedAt: new Date(now).toISOString(),
      messageType: b.msgtype === 'voice' ? 'audio' : b.msgtype === 'text' ? 'text' : 'unsupported',
    },
  };
}

export function validWecomTrigger(config, t) {
  return config.wecom?.enabled === true && t.source === 'wecom' && t.actor?.source === 'wecom'
    && t.human === true && identifier(t.actor.id) && t.meta?.botId === config.wecom.botId
    && identifier(t.meta.messageId) && identifier(t.meta.reqId)
    && (t.meta.messageType === 'card'
      ? t.meta.direct === true && isReportCardTask(t.meta.cardTaskId) && cardActions.includes(t.meta.cardAction)
        && t.id === wecomCardEventId(config.wecom.botId, t.meta.messageId)
      : t.id === wecomMessageId(config.wecom.botId, t.meta.messageId) && !t.meta.cardTaskId && !t.meta.cardAction)
    && (t.meta.direct === true && t.addressed === 'direct' && t.meta.chatId === wecomChatId(config.wecom.botId, t.actor.id)
      || t.meta.direct === false && t.addressed === 'mention' && identifier(t.meta.groupId)
        && t.meta.chatId === wecomGroupChatId(config.wecom.botId, t.meta.groupId))
    && Number.isFinite(Date.parse(t.meta.receivedAt));
}
