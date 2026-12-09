import SDK from '@wecom/aibot-node-sdk';
import { readFileSync, statSync } from 'node:fs';
import { normalizeWecomMessage, normalizeWecomCardEvent } from './wecom-protocol.js';
import { createHash } from 'node:crypto';

export function loadWecomCredentials(config) {
  if (statSync(config.credentialsFile).mode & 0o077) throw new Error('WECOM_CREDENTIALS_NOT_PRIVATE');
  const value = JSON.parse(readFileSync(config.credentialsFile, 'utf8'));
  if (value.botId !== config.botId || typeof value.secret !== 'string' || !value.secret.trim()) throw new Error('WECOM_CREDENTIALS_INVALID');
  return { botId: value.botId, secret: value.secret };
}
const streamId = t => 'jdr-' + createHash('sha256').update(t.id).digest('hex').slice(0, 32);

export class WecomChannel {
  constructor({ config, credentials, receive, tick, cardStatus, cardJournal, log = () => {}, Client = SDK.WSClient }) {
    Object.assign(this, { config, receive, tick, cardStatus, cardJournal, log });
    this.state = 'starting'; this.error = null; this.stopped = false; this.active = new Set();
    this.cardReplies = new Map();
    this.receipts = { direct: 0, group: 0, lastAt: null };
    this.cardDelivery = { mode: 'standalone', accepted: 0, fallbacks: 0, lastAcceptedAt: null, lastError: null };
    // SDK diagnostics can include callback content. Expose only bounded error codes in our health file.
    const quiet = { debug() {}, info() {}, warn() {}, error() {} };
    this.client = new Client({ ...credentials, logger: quiet, maxAuthFailureAttempts: 3,
      maxReconnectAttempts: -1, requestTimeout: 10000, maxReplyQueueSize: 32 });
    this.client.on('authenticated', () => { this.state = 'ready'; this.error = null; });
    this.client.on('reconnecting', () => { if (!this.stopped) this.state = 'reconnecting'; });
    this.client.on('disconnected', () => { if (!this.stopped && this.state !== 'replaced') this.state = 'disconnected'; });
    this.client.on('event.disconnected_event', () => { this.state = 'replaced'; this.error = 'WECOM_CONNECTION_REPLACED'; });
    this.client.on('error', e => {
      if (this.stopped) return;
      this.error = e?.code === 'WS_AUTH_FAILURE_EXHAUSTED' ? 'WECOM_AUTH_FAILED' : 'WECOM_CONNECTION_ERROR';
      if (this.error === 'WECOM_AUTH_FAILED') this.state = 'error';
      this.log(this.error);
    });
    const handle = frame => {
      const work = this.handle(frame).catch(() => { this.error = 'WECOM_RECEIVE_FAILED'; this.log(this.error); });
      this.active.add(work); void work.finally(() => this.active.delete(work));
    };
    this.client.on('message', handle);
    this.client.on('event.template_card_event', handle);
  }
  start() { this.client.connect(); }
  async handle(frame) {
    if (this.stopped || this.state !== 'ready') return;
    const t = normalizeWecomCardEvent(frame, this.config.botId) || normalizeWecomMessage(frame, this.config.botId);
    if (!t) return;
    this.receipts[t.meta.direct ? 'direct' : 'group']++; this.receipts.lastAt = new Date().toISOString();
    const result = await this.receive(t);
    if (result === 'filtered') return;
    if (t.meta.messageType === 'card') {
      if (!this.cardStatus) return;
      const state = this.cardReplies.get(t.meta.reqId) || { claimed: false };
      this.cardReplies.set(t.meta.reqId, state);
      // Event updates have a five-second window. Long work gets an honest pending card,
      // and its status button uses a fresh callback to retrieve the durable result.
      const update = waiting => this.updateCard(t, this.cardStatus(t, waiting)).catch(() => { this.error = 'WECOM_CARD_UPDATE_FAILED'; });
      let pendingUpdate;
      const timer = setTimeout(() => { pendingUpdate = update(true); }, 3000);
      try {
        if (!this.stopped) await this.tick();
        if (!state.claimed) await update(true);
      } finally { clearTimeout(timer); await pendingUpdate; this.cardReplies.delete(t.meta.reqId); }
      return;
    }
    if (result === 'stored') {
      // Progress and the complete draft share one text stream. Cards are delivered
      // separately: the live long-connection endpoint silently ignored combined cards.
      try { await this.replyText(t, '正在处理…', false); }
      catch { this.error = 'WECOM_REPLY_FAILED'; }
    }
    if (!this.stopped) await this.tick();
  }
  async updateCard(t, template) {
    if (this.stopped || this.state !== 'ready') throw new Error('WECOM_OFFLINE');
    const state = this.cardReplies.get(t.meta.reqId);
    if (state?.claimed) return;
    if (Date.now() - Date.parse(t.meta.receivedAt) > 4500) throw new Error('WECOM_REPLY_EXPIRED');
    if (state) state.claimed = true;
    await this.client.updateTemplateCard({ headers: { req_id: t.meta.reqId } }, template, [t.actor.id]);
  }
  replyText(t, content, finish) {
    const frame = { headers: { req_id: t.meta.reqId } };
    return this.client.replyStream(frame, streamId(t), content, finish);
  }
  async send(t, text, _id, card) {
    if (this.stopped || this.state !== 'ready') throw new Error('WECOM_OFFLINE');
    if (t.source !== 'wecom' || t.meta.botId !== this.config.botId) throw new Error('WECOM_REPLY_EXPIRED');
    // Bound passive retries; do not turn an expired callback into an unsolicited active push.
    if (Date.now() - Date.parse(t.meta.receivedAt) > 5 * 60 * 1000) throw new Error('WECOM_REPLY_EXPIRED');
    if (t.meta.messageType === 'card') {
      if (!card?.template || card.template.task_id !== t.meta.cardTaskId) throw new Error('WECOM_REPLY_EXPIRED');
      await this.updateCard(t, card.template); this.error = null; return;
    }
    const content = Buffer.byteLength(text) <= 20000 ? text : '回复内容较长，请缩小查询日期或员工范围后重试。';
    try {
      if (card?.template && content === text) {
        if (!t.meta.direct || !t.actor?.id) throw new Error('WECOM_CARD_REQUIRES_PRIVATE_CHAT');
        // Show all reviewed content before enabling actions. Keep the stream open
        // until delivery completes so an API rejection can finish it with usable text.
        await this.replyText(t, content, false);
        let finalText = content;
        try {
          if (!this.cardJournal?.accepted(card.template.task_id)) {
            // This is a bounded response to this sender's current request, never a
            // scheduled push or a message to a group or a different employee.
            await this.client.sendMessage(t.actor.id, { msgtype: 'template_card', template_card: card.template });
            this.cardJournal?.markAccepted(card.template.task_id);
            this.cardDelivery.accepted++; this.cardDelivery.lastAcceptedAt = new Date().toISOString();
          }
          // An API acknowledgement is not proof of client rendering. Keep only safe
          // delivery metadata so a missing-card report can be diagnosed separately.
          this.cardDelivery.lastError = null;
        } catch (e) {
          // A rejected/unsupported card must still leave a usable reviewed confirmation path.
          this.cardDelivery.fallbacks++;
          this.cardDelivery.lastError = Number.isSafeInteger(e?.errcode) ? e.errcode : 'WECOM_CARD_SEND_FAILED';
          this.log('WECOM_CARD_FALLBACK');
          const fallback = card.fallbackText || content;
          finalText = Buffer.byteLength(fallback) <= 20000 ? fallback : content;
        }
        await this.replyText(t, finalText, true);
      } else await this.replyText(t, content, true);
      this.error = null;
    } catch { throw new Error('WECOM_REPLY_FAILED'); }
  }
  async stop() {
    this.stopped = true; this.state = 'stopped'; this.client.disconnect();
    await Promise.allSettled([...this.active]);
  }
}
