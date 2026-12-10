import { writeFileSync, renameSync } from 'node:fs';
import { join } from 'node:path';
import { loadConfig } from './config.js';
import { LocalStore } from './local-store.js';
import { ReportRepository, createPool } from './repository.js';
import { createDrafter } from './model.js';
import { DailyReportService, safeError } from './service.js';
import { dayAt, weekRange } from './intent.js';
import { createTranscriber } from './voice.js';
import { createLocalRecognizer } from './voice-local.js';
import { WecomChannel, loadWecomCredentials } from './wecom.js';
import { createWecomKind, toOrchestratorTrigger } from './wecom-source.js';
import { createChatter } from './chat.js';
import { WeeklyReportAgent } from './report-agent.js';
import { createReportAgentModel } from './report-agent-model.js';

export const inject = ['orchestrator', 'llm'];
export async function apply(ctx) {
  const config = loadConfig();
  const wecomCredentials = config.wecom?.enabled ? loadWecomCredentials(config.wecom) : null;
  const source = ctx.orchestrator.context({ kind: 'feishu', health: [] });
  const local = new LocalStore(config.stateDir);
  const repository = new ReportRepository(createPool(config.database), config.appId);
  const lifetime = new AbortController();
  const agentModel = createReportAgentModel(ctx.llm, config.model, lifetime.signal);
  let ready = false; let databaseError = null; let initializing = null;
  const service = new DailyReportService({ config, local, repository,
    appId: () => source.configured() ? source.deployment.feishu?.appId : undefined,
    allowed: () => ready && source.config('feishu')?.inbox === 'jinchan-daily-report' && source.config('feishu')?.directMessages === true && (source.processingAllowed?.() ?? true),
    draft: createDrafter(ctx.llm, config.model, lifetime.signal),
    agent: new WeeklyReportAgent({ config, local, repository, model: agentModel }),
    chat: createChatter(ctx.llm, config.model, lifetime.signal, '飞书'),
    transcribe: config.speech?.enabled ? createTranscriber(source.commands, config.stateDir, lifetime.signal, {
      recognize: config.speech.provider === 'local' ? createLocalRecognizer(config.speech.modelDir) : undefined,
    }) : undefined,
    send: async (t, text, id) => {
      await source.commands.withSignal(lifetime.signal).lark(['im', '+messages-reply', '--message-id', t.meta.messageId,
        '--text', text, '--idempotency-key', id]);
    }, log: code => ctx.logger.warn('Daily report: %s', code) });
  // Each channel keeps its own pending drafts and callback journal, but both use the same employee records.
  let wecom; let wecomService; let wecomLocal;
  // Group mentions enter the orchestrator through this kind, reusing the same bot connection.
  const wecomKind = createWecomKind({
    sendTo: async (address, text) => {
      if (!wecom) throw new Error('WECOM_OFFLINE');
      await wecom.sendTo(address, text);
    },
  });
  ctx.effect(() => ctx.orchestrator.sources.register(wecomKind), 'wecom: source kind');
  const wecomSource = ctx.orchestrator.context({ kind: 'wecom', health: ['wecom'] });
  if (wecomCredentials) {
    wecomLocal = new LocalStore(join(config.stateDir, 'wecom'));
    wecomService = new DailyReportService({ config, local: wecomLocal, repository, channel: 'wecom',
      appId: () => config.appId,
      allowed: () => ready && wecom?.state === 'ready' && (source.processingAllowed?.() ?? true),
      draft: createDrafter(ctx.llm, config.model, lifetime.signal),
      agent: new WeeklyReportAgent({ config, local: wecomLocal, repository, model: agentModel }),
      orchestrate: async t => {
        const trigger = toOrchestratorTrigger(t);
        return trigger ? wecomSource.receive(trigger) : 'filtered';
      },
      chat: createChatter(ctx.llm, config.model, lifetime.signal),
      // The official voice callback already carries voice.content; speech never authorizes a confirmation.
      transcribe: async t => {
        if (lifetime.signal.aborted) throw new Error('VOICE_STOPPED');
        if (t.source !== 'wecom' || t.meta.botId !== config.wecom.botId || t.meta.messageType !== 'audio') throw new Error('VOICE_SOURCE_MISMATCH');
        return t.text;
      },
      send: (t, text, id, card) => wecom.send(t, text, id, card), log: code => ctx.logger.warn('WeCom daily report: %s', code) });
    wecom = new WecomChannel({ config: config.wecom, credentials: wecomCredentials,
      receive: t => wecomService.receive(t), tick: () => wecomService.tick(),
      cardStatus: (t, waiting) => wecomService.cardStatus(t, waiting),
      cardJournal: { accepted: task => wecomLocal.cardAccepted(task), markAccepted: task => wecomLocal.markCardAccepted(task) },
      log: code => ctx.logger.warn('WeCom: %s', code) });
  }
  const status = () => {
    const file = join(config.stateDir, 'health.json');
    writeFileSync(`${file}.tmp`, JSON.stringify({ reportMode: 'weekly', reportAgent: true, database: ready ? 'ready' : databaseError || 'starting', model: service.modelStatus, speech: service.speechStatus,
      speechProvider: config.speech?.enabled ? config.speech.provider : null,
      routing: source.config('feishu')?.inbox === 'jinchan-daily-report', processing: service.allowed(),
      wecom: wecom ? { reportCards: true, state: wecom.state, error: wecom.error || wecomService.error, model: wecomService.modelStatus,
        receipts: wecom.receipts, cardDelivery: wecom.cardDelivery, lastSend: wecom.lastSend,
        processing: wecomService.allowed(), boundParticipants: config.participants.filter(p => p.wecomUserId).length,
        ...wecomLocal.stats() } : { state: 'disabled' },
      error: service.error, ...local.stats(), at: new Date().toISOString() }), { mode: 0o600 });
    renameSync(`${file}.tmp`, file);
  };
  const reportWecomHealth = () => {
    const state = !wecom ? 'paused' : wecom.state === 'ready' ? 'ready'
      : wecom.state === 'error' || wecom.state === 'replaced' ? 'error' : 'starting';
    wecomSource.report('wecom', { state,
      detail: !wecom ? 'WeCom is disabled' : wecom.error || (wecom.state === 'ready' ? 'Connected' : wecom.state),
      at: new Date().toISOString() });
  };
  ctx.effect(() => ctx.orchestrator.registerInbox('jinchan-daily-report', t => service.receive(t)));
  const initialize = async () => {
    if (ready || initializing || lifetime.signal.aborted) return;
    initializing = repository.initialize(config.participants).then(() => { ready = true; databaseError = null; })
      .catch(e => { databaseError = safeError(e); ctx.logger.warn('Daily report database: %s', databaseError); })
      .finally(() => { initializing = null; });
    await initializing;
  };
  const timer = setInterval(() => { void (async () => { await initialize(); await Promise.all([service.tick(), wecomService?.tick()]); if (!lifetime.signal.aborted) { status(); reportWecomHealth(); } })().catch(e => ctx.logger.warn('Daily report health: %s', safeError(e))); }, 2000);
  ctx.effect(() => async () => {
    clearInterval(timer); lifetime.abort(); await Promise.all([service.stop(), wecomService?.stop(), wecom?.stop()]); await initializing;
    await repository.close(); local.close(); wecomLocal?.close();
  });
  await source.ready;
  await initialize(); status();
  wecom?.start();
  reportWecomHealth();
  // One synthetic probe uses no employee text and never sends a Feishu message.
  if (config.probeModel) {
    void service.draft('本周完成周报功能连通性测试，下周准备验收。', weekRange(dayAt(new Date()))).then(() => { service.modelStatus = 'ready'; if (wecomService) wecomService.modelStatus = 'ready'; })
      .catch(e => { service.modelStatus = safeError(e); }).finally(() => { if (!lifetime.signal.aborted) status(); });
  }
}
