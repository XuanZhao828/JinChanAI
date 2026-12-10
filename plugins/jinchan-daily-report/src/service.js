import { createHash } from 'node:crypto';
import { actorFor, readableEmployees } from './identity.js';
import { parseIntent } from './intent.js';
import { isStructuredReport, renderReportBody, renderStoredReport } from './report-body.js';
import { MAX_TRANSCRIPT_CHARS, voiceFailure, voiceFailureReply } from './voice.js';
import { reportCard } from './wecom-cards.js';
import { validWecomTrigger } from './wecom-protocol.js';
import { isReportRequest, isWorkMaterial, isPrivateReportRequest } from './chat.js';
import { canSubmitReport, canManageReports } from './roles.js';
import { privateReportNotice } from './report-agent.js';

const help = (actor, voiceEnabled, cards = false, agent = false) => [canSubmitReport(actor)
  ? '周报：描述本周工作、下周工作，我会整理整份草稿。' + (cards ? '核对后点击卡片“确认提交”；点“修改内容”后直接补充文字或语音，点“放弃”取消。发送“查看草稿”可取回待确认的卡片。' : '回复“确认 编号”入库，修改发“修改：补充内容”。')
    + '默认本周一至周日；补交请在开头注明“上周”或具体日期。查询发“查询我最近的周报”或“查询我的本周周报”。'
    + (voiceEnabled ? '支持文字或语音；语音失败可发“重试语音”。' + (agent ? '也可语音查询工作安排；入库仍须点击卡片或发送确认指令。' : '查询请发文字。') : '')
  : '', canManageReports(actor) ? '负责人查询：例如“查询赵轩最近的周报”“查询全部员工最近的周报”。仅返回授权员工已确认的整份周报，请在私聊操作。' : ''].filter(Boolean).join('\n');
const periodOf = draft => ({ start: draft.week_start, end: draft.week_end });
const periodLabel = draft => `${draft.week_start} 至 ${draft.week_end}`;
const grantKey = (c, actor) => createHash('sha256').update(JSON.stringify([c.appId, actor || null, c.participants])).digest('hex');
export const safeError = e => /arrearage|insufficient.?balance|欠费/i.test(String(e?.message || '')) ? 'MODEL_BILLING_REQUIRED'
  : /^[A-Z_0-9]+$/.test(e?.code || e?.message || '') ? (e.code || e.message).slice(0, 80) : 'SERVICE_UNAVAILABLE';

export class DailyReportService {
  constructor({ config, local, repository, draft, chat, agent, orchestrate, transcribe, send, appId, channel = 'feishu', allowed = () => true, log = () => {} }) {
    Object.assign(this, { config, local, repository, draft, chat, agent, orchestrate, transcribe, send, appId, channel, allowed, log });
    this.running = null; this.stopped = false; this.error = null; this.modelStatus = 'untested';
    this.speechStatus = transcribe ? 'untested' : 'disabled';
  }
  async receive(t) {
    if (this.stopped) throw new Error('INBOX_STOPPED');
    if (this.appId() !== this.config.appId) throw new Error('FEISHU_APP_MISMATCH');
    if (t.source !== this.channel) return 'filtered';
    if (this.channel === 'wecom') {
      if (!validWecomTrigger(this.config, t)) return 'filtered';
    } else {
      if (!t.human || t.actor?.source !== 'feishu') return 'filtered';
      const direct = t.meta.direct === true && t.addressed === 'direct';
      if (!direct && (!this.config.groupChatIds.includes(t.meta.chatId) || t.addressed !== 'mention')) return 'filtered';
      if (!/^om_[a-z0-9]+$/i.test(t.meta.messageId) || !/^oc_[a-z0-9]+$/i.test(t.meta.chatId)) return 'filtered';
    }
    const enabledAt = this.channel === 'wecom' ? this.config.wecom.enabledAt : this.config.enabledAt;
    if (!Number.isFinite(Date.parse(t.at)) || Date.parse(t.at) < Date.parse(enabledAt)) return 'filtered';
    const bounded = { ...t, text: String(t.text).slice(0, 8001) };
    return this.local.enqueue(bounded);
  }
  tick() {
    if (this.stopped || this.running) return this.running;
    this.running = this.drain().catch(e => { this.error = safeError(e); this.log(this.error); }).finally(() => { this.running = null; });
    return this.running;
  }
  async drain() {
    if (!this.allowed() || this.appId() !== this.config.appId) return;
    // Bounded batches release the event loop and make shutdown/config changes observable.
    for (let n = 0; n < 8 && !this.stopped && this.allowed(); n++) {
      const item = this.local.next();
      if (!item) break;
      const t = JSON.parse(item.payload); const actor = actorFor(this.config, t, this.appId());
      try {
        const reply = await this.handle(t, actor);
        this.local.finish(item, reply, grantKey(this.config, actor)); this.error = null;
      } catch (e) { this.error = safeError(e); this.local.fail('inbox', item, this.error); this.log(this.error); }
    }
    for (let n = 0; n < 8 && !this.stopped && this.allowed(); n++) {
      const reply = this.local.pendingReply(); if (!reply) break;
      const t = JSON.parse(reply.payload); const actor = actorFor(this.config, t, this.appId());
      // A restart with revoked permissions must not deliver an old confidential response.
      if (reply.grant_key !== grantKey(this.config, actor)) { this.local.sent(reply.id); continue; }
      try { await this.send(t, reply.text, reply.id, reply.reply_card ? JSON.parse(reply.reply_card) : undefined); this.local.sent(reply.id); }
      catch (e) {
        if ([230011, 230006].includes(e?.code) || e.message === 'WECOM_REPLY_EXPIRED') {
          this.local.sent(reply.id);
          if (e.message === 'WECOM_REPLY_EXPIRED') { this.error = e.message; this.log(e.message); }
        }
        else { this.error = safeError(e); this.local.fail('outbox', reply, this.error); this.log(this.error); }
      }
    }
  }
  async handle(t, actor) {
    if (this.agent && t.meta.direct !== true) {
      // Classify before handing group text to the coding orchestrator. No private context or DB reads here.
      if (t.meta.messageType === 'card' || await this.agent.group(t)) return privateReportNotice;
      if (this.orchestrate) { await this.orchestrate(t); return ''; }
      return this.converse(t);
    }
    if (this.channel === 'wecom') {
      if (t.meta.messageType === 'card') return this.handleCard(t, actor);
      const text = t.text.trim();
      if (t.meta.direct !== true) {
        if (isPrivateReportRequest(text)) return '周报提交、确认、查询和身份绑定请私聊机器人。群里可以 @我进行普通聊天。';
        return this.converse(t);
      }
      // Explicit report requests and employee work material keep the existing confirmation workflow.
      if (!this.agent && this.chat && !isReportRequest(text) && !(actor && this.local.editing(actor.feishuOpenId, t.meta.chatId)) && !((!actor || canSubmitReport(actor)) && isWorkMaterial(text))) return this.converse(t);
    }
    if (!actor) {
      if (this.agent && !await this.agent.group(t)) return this.converse(t);
      if (this.channel === 'wecom') {
        const code = this.local.observeWecom(t.meta.botId, t.actor.id);
        return `企业微信机器人已连接，当前账号尚未绑定员工身份。\n你的绑定码：${code}\n请将绑定码提供给管理员，核对姓名后开通周报权限。`;
      }
      return '当前账号尚未开通周报权限，请联系管理员绑定飞书账号。';
    }
    if (t.meta.direct !== true) return '周报提交和查询请私聊机器人，以免在群里公开员工的工作记录。私聊发送“周报帮助”即可开始。';
    if (t.meta.messageType && !['text', 'audio'].includes(t.meta.messageType)) return '请发送文字或语音记录工作，图片和文件附件暂不支持。';
    let text = t.text.trim();
    if (this.channel === 'wecom' && t.meta.messageType === 'text' && /^(绑定测试|我的身份)$/.test(text)) {
      const roles = [canSubmitReport(actor) && '员工', canManageReports(actor) && '负责人'].filter(Boolean).join('、');
      return `已绑定：${actor.name}。角色：${roles}。\n` + help(actor, Boolean(this.transcribe), this.channel === 'wecom', Boolean(this.agent));
    }
    if (this.channel === 'wecom' && t.meta.messageType === 'text' && /^(查看|显示)草稿$/.test(text)) {
      const draft = this.local.latest(actor.feishuOpenId, t.meta.chatId);
      if (!draft || !['pending','editing'].includes(draft.state)) return '暂无待确认的草稿，请先发送本周工作和下周计划。';
      return this.preview(t, actor, draft);
    }
    // The CLI normally prints plain text; accept historical JSON-wrapped text too.
    if (t.meta.messageType !== 'audio' && text.startsWith('{')) {
      try { const data = JSON.parse(text); if (typeof data.text === 'string') text = data.text; else return '请发送文字或语音，图片和文件附件暂不支持。'; }
      catch { /* A plain-text report may contain a brace. */ }
    }
    const voiceInput = t.meta.messageType === 'audio' || text === '重试语音';
    let materialTrigger = t;
    if (voiceInput) {
      if (!this.agent && !canSubmitReport(actor)) return '目前语音用于员工记录周报，查询请发送文字。' + help(actor, Boolean(this.transcribe), this.channel === 'wecom');
      if (!this.transcribe) return voiceFailureReply('VOICE_DISABLED');
      if (t.meta.messageType !== 'audio') {
        const previous = this.local.latestVoice(actor.feishuOpenId, t.meta.chatId);
        if (!previous) return '当前私聊没有可重试的语音，请先发送语音。';
        materialTrigger = JSON.parse(previous.payload);
      }
      const voice = this.local.beginVoice(materialTrigger, actor.feishuOpenId);
      if (voice.actor !== actor.feishuOpenId || voice.chat !== t.meta.chatId) return '未找到你在当前私聊中的语音。';
      if (voice.transcript === null) {
        try {
          const transcript = await this.transcribe(materialTrigger);
          if (typeof transcript !== 'string' || !transcript.trim()) throw new Error('VOICE_EMPTY');
          if (transcript.length > MAX_TRANSCRIPT_CHARS) throw new Error('VOICE_TEXT_TOO_LONG');
          this.local.voiceReady(voice.source_id, transcript.trim()); this.speechStatus = 'ready';
        } catch (e) {
          if (e.message === 'VOICE_STOPPED') throw e;
          const code = voiceFailure(e); this.local.voiceFailed(voice.source_id, code); this.speechStatus = code; this.log(code);
          return voiceFailureReply(code);
        }
      }
      text = this.local.voiceForMessage(voice.source_id).transcript;
      const previousDraft = this.local.draftForMessage(materialTrigger.id);
      if (previousDraft && ['confirmed', 'cancelled', 'superseded'].includes(previousDraft.state)) return '这条语音已经处理过，请发送新的工作记录；查看周报可发送“查询我最近的周报”。';
    }
    if (text.length > 8000) return '内容过长，请将一次周报控制在8000字以内。';
    if (/^(?:提交日报|日报(?:帮助|[:：]|$))|^(?:查询|查看|看看).*日报/.test(text)) return '现在按整周提交和查询周报。请发送本周工作、下周工作，或发送“查询我最近的周报”。旧日报不作为周报返回。';
    let intent; let plan;
    // Confirmation/cancellation remains literal text or an authenticated card, never a model decision.
    const control = /^(确认|取消)|^提交(?:\s|$)|^(重试|重新整理|帮助|周报帮助|周报|开始|help)$/i.test(text);
    try {
      if (this.agent && !control) {
        plan = await this.agent.route({ ...t, at: materialTrigger.at }, actor, text);
        if (plan.action === 'chat') return this.converse({ ...t, text });
        if (plan.action === 'clarify') return '请说明要整理周报，还是查询某位员工的哪个事项；查询可直接说“我的中期汇报什么时候”。';
        if (plan.action === 'query') {
          const reply = await this.agent.query(t, actor, text, plan); this.modelStatus = 'ready'; return reply;
        }
        intent = this.agent.draftIntent(text, materialTrigger.at, plan.action === 'edit' || Boolean(this.local.editing(actor.feishuOpenId, t.meta.chatId)));
      } else intent = parseIntent(text, materialTrigger.at, actor, this.config.participants);
    }
    catch (e) {
      if (!this.agent) return e.message;
      this.modelStatus = safeError(e); this.log(`report-agent:${this.modelStatus}`);
      return '周报助手暂时未能完成本次理解或查询，请稍后重试，或补充员工姓名、事项和周次。尚未提交任何周报。';
    }
    // The Agent has already handled read-only voice queries. Speech never authorizes confirm/cancel.
    if (voiceInput && this.agent && intent.kind !== 'draft') return '语音可用于记录、修改或查询工作安排；确认、取消请使用草稿卡片按钮或完整文字指令。';
    if (voiceInput && intent.kind !== 'draft' && this.channel === 'wecom') return '语音已转成文字。语音用于记录或补充工作；请点击草稿卡片确认或放弃，查询请发送文字。';
    if (voiceInput && intent.kind !== 'draft') return '语音已转成文字。语音用于记录工作内容；查询、确认和取消请发送文字，确认时请复制草稿末尾的完整编号。';
    if (intent.kind === 'legacyHelp') return '现在按整周提交和查询周报。请发送本周工作、下周工作，或发送“查询我最近的周报”。旧日报不作为周报返回。';
    if (intent.kind === 'help') return help(actor, Boolean(this.transcribe), this.channel === 'wecom', Boolean(this.agent));
    if (intent.kind === 'confirmationHelp') return '请复制草稿末尾的完整确认指令，例如“确认 A1B2C3D4E5F6”，避免误提交其他草稿。';
    if (intent.kind === 'confirm' || intent.kind === 'cancel') return this.confirm(t, actor, intent);
    if (intent.kind === 'query') return this.query(t, actor, intent);
    if (!canSubmitReport(actor)) return help(actor, Boolean(this.transcribe), this.channel === 'wecom');
    let draft;
    if (intent.kind === 'retry') {
      // Bind each retry to its own receipt so a crash after generation can replay the same preview/code.
      draft = this.local.draftForMessage(t.id);
      if (!draft) {
        const previous = this.local.latest(actor.feishuOpenId, t.meta.chatId);
        const legacy = previous?.state === 'pending' && !isStructuredReport(previous.body);
        if (!previous || !legacy && !['failed', 'generating'].includes(previous.state)) return '没有整理失败的周报。请发送新的工作记录。';
        // Never rewrite content under a previously issued confirmation code, including across upgrades.
        draft = this.local.newDraft(t, periodOf(previous), previous.raw, `${this.config.model.provider}/${this.config.model.model}`, actor.feishuOpenId);
      }
    } else {
      let raw = intent.text;
      const editing = this.channel === 'wecom' ? this.local.editing(actor.feishuOpenId, t.meta.chatId) : null;
      if (/^修改\s*[:：]/.test(text) || editing || plan?.action === 'edit') {
        const previous = editing || this.local.latest(actor.feishuOpenId, t.meta.chatId);
        if (!previous) return '还没有可修改的周报，请先发送工作记录。';
        raw = `${previous.raw}\n员工补充或更正：${text.replace(/^修改\s*[:：]\s*/, '')}`;
        intent.start = previous.week_start; intent.end = previous.week_end;
      }
      if (!raw.trim() || raw.length > 12000) return '请发送具体工作内容；累计修改内容过长时请重新发送完整周报。';
      draft = this.local.newDraft(materialTrigger, { start: intent.start, end: intent.end }, raw, `${this.config.model.provider}/${this.config.model.model}`, actor.feishuOpenId);
      if (editing) this.local.clearEdit(actor.feishuOpenId, t.meta.chatId, editing.id);
    }
    if (!draft.body) {
      try {
        const body = await this.draft(draft.raw, periodOf(draft));
        this.local.ready(draft, body); this.modelStatus = 'ready';
        draft = this.local.draftByCode(draft.code);
      } catch (e) {
        this.local.state(draft.id, 'failed'); this.modelStatus = safeError(e); this.log(`model:${this.modelStatus}`);
        return '已收到原始记录，但AI整理暂时失败，尚未作为正式周报入库。稍后可回复“重试”；确认前老板不会查到这条草稿。';
      }
    }
    if (!isStructuredReport(draft.body)) return '这份草稿使用旧格式，请回复“重新整理”，查看新草稿后再确认。';
    if (this.agent) this.agent.remember(t, actor, { names: [actor.name], terms: plan?.terms || [], action: 'draft', range: periodOf(draft) });
    return this.preview(t, actor, draft, voiceInput);
  }
  preview(t, actor, draft, voice = false) {
    const text = `${actor.name} · ${periodLabel(draft)} 周报草稿（${voice ? '语音整理，' : ''}待你确认）\n\n${renderReportBody(draft.body)}`;
    const fallbackText = `${text}\n\n确认无误请回复：确认 ${draft.code}\n需要修改请回复：修改：具体补充或更正\n放弃请回复：取消 ${draft.code}\n同一周重新提交并确认会保存为新版本；同周新草稿会替代旧草稿的确认编号。`;
    if (this.channel !== 'wecom') return fallbackText;
    const task = this.local.bindCard(t, draft);
    return { text: `${text}\n\n请通过下方卡片选择操作。`, card: { template: reportCard(task, draft), fallbackText } };
  }
  ownedCard(t, actor = actorFor(this.config, t, this.appId())) {
    if (this.channel !== 'wecom' || !validWecomTrigger(this.config, t) || t.meta.messageType !== 'card'
      || !canSubmitReport(actor)) return null;
    const draft = this.local.cardDraft(t.meta.cardTaskId);
    return draft && draft.actor === actor.feishuOpenId && draft.chat === t.meta.chatId ? draft : null;
  }
  cardStatus(t, waiting = false) {
    const draft = this.ownedCard(t);
    return reportCard(t.meta.cardTaskId, draft, !draft ? '请使用本人私聊中的卡片。'
      : waiting && draft.state === 'pending' ? '操作正在处理，请稍后点击“查看状态”。' : undefined, { waiting });
  }
  async handleCard(t, actor) {
    const draft = this.ownedCard(t, actor);
    let text;
    if (!draft) text = '这张卡片不属于你当前的员工身份或私聊。';
    else if (t.meta.cardAction === 'confirm' || t.meta.cardAction === 'cancel') {
      text = await this.confirm(t, actor, { kind: t.meta.cardAction, code: draft.code });
    } else if (t.meta.cardAction === 'edit' && draft.state === 'pending') {
      this.local.beginEdit(draft, t.id); text = '直接发送文字或语音说明要修改的内容。';
    }
    const current = this.ownedCard(t, actor);
    return { text: text || '周报状态已更新。', card: { template: reportCard(t.meta.cardTaskId, current, text) } };
  }

  async confirm(t, actor, intent) {
    const draft = this.local.draftByCode(intent.code);
    if (!canSubmitReport(actor) || !draft || draft.actor !== actor.feishuOpenId || draft.chat !== t.meta.chatId) return '未找到你在当前私聊中的这份草稿，请使用自己收到的确认编号。';
    if (draft.report_kind === 'daily') return '这是旧日报的编号，不能作为周报确认。请重新发送完整的本周工作和下周工作，核对周报草稿后再确认。';
    if (draft.state === 'confirmed') return `这份 ${periodLabel(draft)} 周报已经确认入库，无需重复提交。`;
    if (intent.kind === 'cancel' && draft.state === 'editing') { this.local.state(draft.id, 'cancelled'); return '已放弃这份草稿，没有新增周报。'; }
    if (draft.state === 'editing') return '正在修改，请发送补充内容，核对新草稿后再确认。';
    if (draft.state !== 'pending') return '这个草稿编号已经失效或尚未整理成功，请使用最新草稿的编号。';
    if (intent.kind === 'cancel') { this.local.state(draft.id, 'cancelled'); return '已取消这份草稿，没有新增正式周报。'; }
    let result;
    try { result = await this.repository.confirm(actor, draft, t); }
    catch (e) {
      if (e.message === 'REPORT_BODY_INVALID') return '这份草稿格式需要更新，请回复“重新整理”，查看新草稿后再确认。';
      throw e;
    }
    this.local.state(draft.id, 'confirmed');
    return `已确认入库：${actor.name}，${periodLabel(draft)}，第${result.revision}版。员工ID：${result.employee_id}。有权限的负责人现在可以查询。`;
  }
  async converse(t) {
    if (!['text', 'audio'].includes(t.meta.messageType)) return '目前普通聊天支持文字和语音，请用文字描述图片或文件中的问题。';
    if (!t.text.trim()) return '没有收到清晰的内容，请重新发送文字或语音。';
    if (t.text.length > 8000) return '内容较长，请控制在8000字以内再发送。';
    if (!this.chat) return '普通聊天暂未启用，请稍后再试。';
    const cached = this.local.chatForMessage(t.id); if (cached) return cached;
    try {
      const output = await this.chat(t.text, this.local.chatHistory(t.actor.id, t.meta.chatId), t.meta.direct !== true);
      if (typeof output !== 'string' || !output.trim() || output.length > 6500) throw new Error('CHAT_UNAVAILABLE');
      this.local.saveChat(t, output); this.modelStatus = 'ready'; return output;
    } catch (e) {
      this.modelStatus = safeError(e); this.log(`chat:${this.modelStatus}`);
      return '普通聊天暂时未能完成，请稍后再发送一次。';
    }
  }
  async query(t, actor, intent) {
    const permitted = readableEmployees(this.config, actor);
    const mentioned = this.config.participants.filter(p => intent.text.includes(p.name));
    if (mentioned.some(p => !permitted.includes(p))) return '你没有查询该员工周报的权限。';
    let targets = permitted.filter(p => intent.text.includes(p.name));
    if (!targets.length && /全部|所有|大家/.test(intent.text)) targets = permitted;
    else if (!targets.length && canSubmitReport(actor) && /我|自己/.test(intent.text)) targets = permitted.filter(p => p.feishuOpenId === actor.feishuOpenId);
    if (!targets.length) return canManageReports(actor) ? '请指定授权范围内的员工，例如“查询赵轩本周的周报”。' : '你可以查询自己的周报，例如“查询我的本周周报”。';
    const rows = await this.repository.query(actor, targets, intent, t.id);
    const targetNames = targets.map(p => p.name).join('、');
    const greeting = canManageReports(actor) ? `${actor.name}领导，你好，` : '';
    if (!rows.length) return intent.latest
      ? `${greeting}${targetNames}还没有已确认的周报。草稿不计入查询结果。`
      : `${greeting}${targetNames}在 ${intent.start} 至 ${intent.end} 没有已确认的周报。草稿不计入查询结果。`;
    let reply = greeting ? `${greeting}现在为你展示${targetNames}的周报。\n\n` : '';
    reply += intent.latest ? '最近一份已确认周报（每人最近一周的最新版本）\n' : `已确认周报（${intent.start} 至 ${intent.end}，每周最新版本）\n`;
    let included = 0;
    for (const row of rows) {
      const section = `\n${row.display_name} · 周报（${periodLabel(row)}）· 第${row.revision}版\n${renderStoredReport(row.body)}\n`;
      if (reply.length + section.length > 6500) break;
      reply += section; included++;
    }
    if (included < rows.length || rows.length === 32) reply += '\n结果较多，本条仅展示部分周报；请指定更少的员工或缩小周范围。';
    return reply;
  }
  async stop() { this.stopped = true; await this.running; }
}
