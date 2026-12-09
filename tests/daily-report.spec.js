import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, readdirSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LocalStore } from '../plugins/jinchan-daily-report/src/local-store.js';
import { DailyReportService } from '../plugins/jinchan-daily-report/src/service.js';
import { createDrafter } from '../plugins/jinchan-daily-report/src/model.js';
import { parseIntent, dateRange, weekRange } from '../plugins/jinchan-daily-report/src/intent.js';
import { validateConfig } from '../plugins/jinchan-daily-report/src/config.js';
import { actorFor } from '../plugins/jinchan-daily-report/src/identity.js';
import { createReportBodyCodec, normalizeReportBody, parseReportBody, renderReportBody, renderStoredReport } from '../plugins/jinchan-daily-report/src/report-body.js';
import { loadReportTemplate, validateReportTemplate, weeklyReportTemplate } from '../plugins/jinchan-daily-report/src/report-template.js';
import { ReportRepository } from '../plugins/jinchan-daily-report/src/repository.js';
import { createTranscriber, decodeVoice, voiceFailure } from '../plugins/jinchan-daily-report/src/voice.js';
import { createLocalRecognizer } from '../plugins/jinchan-daily-report/src/voice-local.js';

const report = { this_week_work: ['金蝉AI完成页面开发，修复两个问题，等待联调和后端接口'], next_week_work: ['下周联调'] };
const reportBody = JSON.stringify(report);

const employee = { name: '测试员工', role: 'employee', feishuOpenId: 'ou_employee' };
const manager = { name: '测试老板', role: 'manager', feishuOpenId: 'ou_manager', queryScopeFeishuOpenIds: ['ou_employee'] };
const other = { name: '其他员工', role: 'employee', feishuOpenId: 'ou_other' };
const config = { enabled: true, appId: 'cli_test', enabledAt: '2026-12-03T00:00:00Z',
  groupChatIds: ['oc_pilot'], participants: [employee, manager, other], model: { provider: 'test', model: 'test-model' } };
const trigger = (text, id = 'om_1', actor = employee.feishuOpenId, extra = {}) => ({
  id: `feishu:${id}`, source: 'feishu', actor: { source: 'feishu', id: actor }, human: true,
  text, at: '2026-12-04T04:00:00Z', addressed: 'direct', meta: { direct: true, chatId: 'oc_private', messageId: id }, ...extra,
});
let directory, local, repository, service, sent, model;
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'daily-report-test-')); local = new LocalStore(directory);
  sent = []; model = vi.fn(async () => reportBody);
  repository = { confirm: vi.fn(async () => ({ employee_id: '101', revision: 1 })), query: vi.fn(async () => []) };
  service = new DailyReportService({ config, local, repository, draft: model,
    appId: () => config.appId, send: async (t, text, id) => sent.push({ t, text, id }) });
});
afterEach(async () => { await service.stop(); local.close(); rmSync(directory, { recursive: true, force: true }); });
const deliver = async t => { const result = await service.receive(t); await service.tick(); return result; };
const latest = () => local.latest(employee.feishuOpenId, 'oc_private');
const voiceTrigger = (id = 'om_voice', actor = employee.feishuOpenId, extra = {}) => trigger('{"file_key":"file_voice","duration":1000}', id, actor,
  { meta: { direct: true, chatId: 'oc_private', messageId: id, messageType: 'audio' }, ...extra });

describe('voice report confirmation and durable transcription', () => {
  it('transcribes voice into the same confirmed JSON workflow and preserves the transcript as raw material', async () => {
    service.transcribe = vi.fn(async () => '今天完成页面开发，修复两个问题。');
    const t = voiceTrigger();
    await deliver(t);
    expect(service.transcribe).toHaveBeenCalledWith(t); expect(model.mock.calls[0][0]).toBe('今天完成页面开发，修复两个问题。');
    expect(repository.confirm).not.toHaveBeenCalled(); expect(latest().state).toBe('pending');
    expect(sent[0].text).toContain('语音整理'); expect(latest().source_id).toBe(t.id);
    expect(await deliver(t)).toBe('duplicate'); expect(service.transcribe).toHaveBeenCalledTimes(1);
    await deliver(trigger(`确认 ${latest().code}`, 'om_confirmvoice'));
    expect(repository.confirm).toHaveBeenCalledTimes(1);
    expect(repository.confirm.mock.calls[0][1]).toMatchObject({ raw: '今天完成页面开发，修复两个问题。', body: reportBody, source_id: t.id });
  });
  it('does not download audio for unbound users, managers or group messages', async () => {
    service.transcribe = vi.fn();
    await deliver(voiceTrigger('om_unknown', 'ou_unknown'));
    await deliver(voiceTrigger('om_manager', manager.feishuOpenId));
    await deliver(voiceTrigger('om_group', employee.feishuOpenId, { addressed: 'mention', meta: { direct: false, chatId: 'oc_pilot', messageId: 'om_group', messageType: 'audio' } }));
    expect(service.transcribe).not.toHaveBeenCalled(); expect(model).not.toHaveBeenCalled(); expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('keeps failed voice references for an explicit retry and uses the original message date', async () => {
    service.transcribe = vi.fn().mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 99991672 }))
      .mockResolvedValueOnce('今天完成页面开发。');
    const t = voiceTrigger(); await deliver(t);
    expect(sent[0].text).toContain('语音识别权限'); expect(latest()).toBeUndefined();
    expect(local.voiceForMessage(t.id).state).toBe('failed');
    local.close(); local = new LocalStore(directory); service.local = local;
    await deliver(trigger('重试语音', 'om_retryvoice', employee.feishuOpenId, { at: '2026-12-05T04:00:00Z' }));
    expect(latest()).toMatchObject({ week_start: '2026-11-30', week_end: '2026-12-06', source_id: t.id, state: 'pending' });
    expect(repository.confirm).not.toHaveBeenCalled(); expect(service.transcribe).toHaveBeenCalledTimes(2);
    expect(local.voiceForMessage(t.id).state).toBe('ready');
  });
  it('recovers after a preview crash without transcribing or drafting again', async () => {
    service.transcribe = vi.fn(async () => '今天完成页面开发。');
    const t = voiceTrigger(); const preview = await service.handle(t, employee); const code = latest().code;
    local.close(); local = new LocalStore(directory); service.local = local;
    expect(await service.handle(t, employee)).toBe(preview); expect(latest().code).toBe(code);
    expect(service.transcribe).toHaveBeenCalledTimes(1); expect(model).toHaveBeenCalledTimes(1);
  });
  it('retains a successful transcript if polishing fails and retries only the model', async () => {
    service.transcribe = vi.fn(async () => '今天完成页面开发。'); model.mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
    await deliver(voiceTrigger()); expect(latest().state).toBe('failed');
    await deliver(trigger('重试', 'om_retrymodel'));
    expect(latest().state).toBe('pending'); expect(service.transcribe).toHaveBeenCalledTimes(1); expect(model).toHaveBeenCalledTimes(2);
    expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('does not accept spoken confirmation as permission to write or let another user retry the voice', async () => {
    await deliver(trigger('今天完成页面开发。')); const code = latest().code;
    service.transcribe = vi.fn(async () => `确认 ${code}`);
    await deliver(voiceTrigger()); expect(repository.confirm).not.toHaveBeenCalled(); expect(latest().state).toBe('pending');
    expect(sent.at(-1).text).toContain('确认和取消请发送文字');
    await deliver(trigger('重试语音', 'om_wrongactor', other.feishuOpenId));
    expect(sent.at(-1).text).toContain('没有可重试'); expect(service.transcribe).toHaveBeenCalledTimes(1);
  });
  it('does not create a draft for empty speech or complete receipts interrupted by shutdown', async () => {
    service.transcribe = vi.fn(async () => ' '); await deliver(voiceTrigger());
    expect(latest()).toBeUndefined(); expect(model).not.toHaveBeenCalled(); expect(sent[0].text).toContain('没有识别到');
    service.transcribe.mockRejectedValueOnce(new Error('VOICE_STOPPED'));
    await deliver(voiceTrigger('om_stopped')); expect(local.stats().pendingMessages).toBe(1);
    expect(local.voiceForMessage('feishu:om_stopped').state).toBe('processing'); expect(sent).toHaveLength(1);
  });
});

describe('Feishu audio resource and ASR adapter', () => {
  const silence = () => readFileSync(new URL('./fixtures/voice-silence-1s.opus', import.meta.url));
  const cliFor = () => {
    const t = voiceTrigger();
    const message = { message_id: t.meta.messageId, chat_id: t.meta.chatId, msg_type: 'audio', sender: { id: employee.feishuOpenId, sender_type: 'user' }, body: { content: t.text } };
    const cli = { withSignal: () => cli, lark: vi.fn(async (args, cwd) => {
      if (args[1] === 'GET') return { items: [message] };
      if (args[1] === '+messages-resources-download') { writeFileSync(join(cwd, 'voice.opus'), silence()); return { saved_path: './voice.opus' }; }
      const request = JSON.parse(readFileSync(join(cwd, 'request.json'), 'utf8'));
      expect(request.config).toMatchObject({ format: 'pcm', engine_type: '16k_auto' });
      expect(request.config.file_id).toMatch(/^[a-zA-Z0-9_]{16}$/);
      expect(Buffer.from(request.speech.speech, 'base64')).toHaveLength(32000);
      expect(statSync(join(cwd, 'request.json')).mode & 0o077).toBe(0);
      expect(args).toEqual(['api', 'POST', '/open-apis/speech_to_text/v1/speech/file_recognize', '--data', '@request.json']);
      return { recognition_text: '今天完成页面开发。' };
    }) };
    return { cli, message, t };
  };
  it('decodes real Ogg/Opus into 16k PCM, invokes ASR and removes temporary audio', async () => {
    const { cli, t } = cliFor();
    const transcribe = createTranscriber(cli, directory, new AbortController().signal);
    expect(await transcribe(t)).toBe('今天完成页面开发。'); expect(cli.lark).toHaveBeenCalledTimes(3);
    expect(readdirSync(directory).some(n => n.startsWith('voice-'))).toBe(false);
  });
  it('routes local speech through the same confirmation flow without calling Feishu ASR', async () => {
    const { cli, t } = cliFor();
    const recognize = vi.fn(async (pcm, { directory: temp, signal }) => {
      expect(pcm).toHaveLength(32000); expect(signal.aborted).toBe(false);
      expect(statSync(temp).mode & 0o077).toBe(0);
      expect(readdirSync(temp)).toEqual(['voice.opus']);
      return '今天完成页面开发。';
    });
    service.transcribe = createTranscriber(cli, directory, new AbortController().signal, { recognize });
    await deliver(t);
    expect(recognize).toHaveBeenCalledTimes(1); expect(cli.lark).toHaveBeenCalledTimes(2);
    expect(model.mock.calls[0][0]).toBe('今天完成页面开发。');
    expect(repository.confirm).not.toHaveBeenCalled(); expect(latest().state).toBe('pending');
    await deliver(trigger(`确认 ${latest().code}`, 'om_confirmlocal'));
    expect(repository.confirm).toHaveBeenCalledTimes(1);
    expect(readdirSync(directory).some(n => n.startsWith('voice-'))).toBe(false);
  });
  it('cleans up a failed local inference without falling back to the Feishu speech API', async () => {
    const { cli, t } = cliFor();
    const recognize = async () => { throw new Error('VOICE_LOCAL_UNAVAILABLE'); };
    await expect(createTranscriber(cli, directory, new AbortController().signal, { recognize })(t)).rejects.toThrow('VOICE_LOCAL_UNAVAILABLE');
    expect(cli.lark).toHaveBeenCalledTimes(2);
    expect(readdirSync(directory).some(n => n.startsWith('voice-'))).toBe(false);
  });
  it('rejects absent local models and invalid PCM; silence never fabricates a transcript', async () => {
    const signal = new AbortController().signal; const recognize = createLocalRecognizer(directory);
    await expect(recognize(Buffer.alloc(32000), { directory, signal })).rejects.toThrow('VOICE_MODEL_MISSING');
    await expect(recognize(Buffer.alloc(3), { directory, signal })).rejects.toThrow('VOICE_INVALID_AUDIO');
    // Silence is gated in the child before the native model is loaded.
    writeFileSync(join(directory, 'model.int8.onnx'), ''); writeFileSync(join(directory, 'tokens.txt'), '');
    expect(await recognize(Buffer.alloc(32000), { directory, signal })).toBe('');
    expect(statSync(join(directory, 'speech.pcm')).mode & 0o077).toBe(0);
  });
  it('rejects mismatched sender, chat or content type before downloading', async () => {
    for (const change of [{ sender: { id: 'ou_other', sender_type: 'user' } }, { chat_id: 'oc_other' }, { msg_type: 'file' }, { deleted: true }]) {
      const { cli, message, t } = cliFor(); Object.assign(message, change);
      await expect(createTranscriber(cli, directory, new AbortController().signal)(t)).rejects.toThrow('VOICE_SOURCE_MISMATCH');
      expect(cli.lark).toHaveBeenCalledTimes(1);
    }
  });
  it('bounds both declared and decoded duration and rejects invalid audio', async () => {
    const { cli, message, t } = cliFor(); message.body.content = JSON.stringify({ file_key: 'file_voice', duration: 61000 });
    await expect(createTranscriber(cli, directory, new AbortController().signal)(t)).rejects.toThrow('VOICE_TOO_LONG');
    expect(cli.lark).toHaveBeenCalledTimes(1);
    await expect(decodeVoice(readFileSync(new URL('./fixtures/voice-silence-61s.opus', import.meta.url)), new AbortController().signal)).rejects.toThrow('VOICE_TOO_LONG');
    await expect(decodeVoice(Buffer.from('not audio'), new AbortController().signal)).rejects.toThrow('VOICE_INVALID_AUDIO');
  });
  it('rejects files outside its private download directory, including symlinks', async () => {
    const { cli, t } = cliFor(); const original = cli.lark.getMockImplementation();
    const outside = join(directory, 'outside.opus'); writeFileSync(outside, silence());
    cli.lark.mockImplementation(async (args, cwd) => {
      if (args[1] === '+messages-resources-download') { symlinkSync(outside, join(cwd, 'voice.opus')); return { saved_path: './voice.opus' }; }
      return original(args, cwd);
    });
    await expect(createTranscriber(cli, directory, new AbortController().signal)(t)).rejects.toThrow('VOICE_SOURCE_MISMATCH');
    expect(cli.lark).toHaveBeenCalledTimes(2); expect(readdirSync(directory).some(n => n.startsWith('voice-'))).toBe(false);
  });
  it('reports permission/rate-limit failures without logging audio or keeping temporary files', async () => {
    const { cli, t } = cliFor(); const original = cli.lark.getMockImplementation();
    cli.lark.mockImplementation(async (args, cwd) => {
      if (args[1] === 'POST') throw Object.assign(new Error('private provider details'), { code: 99991672 });
      return original(args, cwd);
    });
    await expect(createTranscriber(cli, directory, new AbortController().signal)(t)).rejects.toThrow('VOICE_PERMISSION_REQUIRED');
    expect(readdirSync(directory).some(n => n.startsWith('voice-'))).toBe(false);
    expect(voiceFailure({ code: 99991400 })).toBe('VOICE_RATE_LIMITED');
  });
});

describe('durable Feishu daily reports', () => {
  it('requires the original employee to confirm a numbered draft before MySQL writes', async () => {
    await deliver(trigger('周报：今天完成页面开发，修复两个问题。'));
    expect(repository.confirm).not.toHaveBeenCalled(); expect(latest().state).toBe('pending');
    expect(sent[0].text).toContain(`确认 ${latest().code}`);
    await deliver(trigger(`确认 ${latest().code}`, 'om_2'));
    expect(repository.confirm).toHaveBeenCalledTimes(1); expect(latest().state).toBe('confirmed');
    expect(sent.at(-1).text).toContain('已确认入库');
    expect(repository.confirm.mock.calls[0][1].body).toBe(reportBody);
    expect(latest().body).toBe(reportBody);
    for (const value of [...report.this_week_work, ...report.next_week_work]) expect(sent[0].text).toContain(value);
    expect(sent[0].text).not.toContain('"this_week_work"');
  });
  it('deduplicates live/history receipts and repeated confirmations', async () => {
    const t = trigger('今天修复登录故障'); expect(await deliver(t)).toBe('stored');
    expect(await deliver(t)).toBe('duplicate'); expect(model).toHaveBeenCalledTimes(1);
    const c = `确认 ${latest().code}`;
    await deliver(trigger(c, 'om_2')); await deliver(trigger(c, 'om_3'));
    expect(repository.confirm).toHaveBeenCalledTimes(1); expect(sent).toHaveLength(3);
  });
  it('rejects another employee or manager using a leaked confirmation code', async () => {
    await deliver(trigger('今天修复登录故障'));
    const code = latest().code;
    await deliver(trigger(`确认 ${code}`, 'om_2', other.feishuOpenId));
    await deliver(trigger(`确认 ${code}`, 'om_3', manager.feishuOpenId));
    expect(repository.confirm).not.toHaveBeenCalled(); expect(latest().state).toBe('pending');
  });
  it('rejects confirmation from another chat and bare confirmation', async () => {
    await deliver(trigger('今天修复登录故障'));
    await deliver(trigger('确认', 'om_2'));
    await deliver(trigger(`确认 ${latest().code}`, 'om_3', employee.feishuOpenId,
      { meta: { direct: true, chatId: 'oc_other', messageId: 'om_3' } }));
    expect(repository.confirm).not.toHaveBeenCalled(); expect(model).toHaveBeenCalledTimes(1);
  });
  it('keeps corrections as new drafts and invalidates previous confirmation codes', async () => {
    await deliver(trigger('昨天完成登录页'));
    const old = latest();
    await deliver(trigger('修改：实际修复三个问题', 'om_2'));
    expect(latest().week_start).toBe('2026-11-30'); expect(latest().raw).toContain('三个问题');
    expect(local.draftByCode(old.code).state).toBe('superseded');
    await deliver(trigger(`确认 ${old.code}`, 'om_3'));
    expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('cancels without writing a report', async () => {
    await deliver(trigger('今天完成登录页'));
    await deliver(trigger(`取消 ${latest().code}`, 'om_2'));
    expect(latest().state).toBe('cancelled'); expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('does not disclose drafts or confirmed content in groups', async () => {
    await deliver(trigger('查询测试员工今天的周报', 'om_1', manager.feishuOpenId,
      { addressed: 'mention', meta: { direct: false, chatId: 'oc_pilot', messageId: 'om_1' } }));
    expect(repository.query).not.toHaveBeenCalled(); expect(sent[0].text).toContain('私聊');
  });
  it('ignores old messages, bots, unaddressed messages and other groups', async () => {
    expect(await deliver(trigger('周报', 'om_1', employee.feishuOpenId, { at: '2026-12-01T00:00:00Z' }))).toBe('filtered');
    expect(await deliver(trigger('周报', 'om_2', employee.feishuOpenId, { human: false }))).toBe('filtered');
    expect(await deliver(trigger('周报', 'om_3', employee.feishuOpenId, { addressed: undefined, meta: { direct: false, chatId: 'oc_pilot', messageId: 'om_3' } }))).toBe('filtered');
    expect(await deliver(trigger('周报', 'om_4', employee.feishuOpenId, { addressed: 'mention', meta: { direct: false, chatId: 'oc_other', messageId: 'om_4' } }))).toBe('filtered');
    expect(model).not.toHaveBeenCalled(); expect(sent).toHaveLength(0);
  });
  it('fails closed for another app and unbound senders', async () => {
    service.appId = () => 'cli_changed';
    await expect(service.receive(trigger('周报'))).rejects.toThrow('FEISHU_APP_MISMATCH');
    service.appId = () => config.appId;
    await deliver(trigger('我是测试老板，查询测试员工', 'om_1', 'ou_unknown'));
    expect(repository.query).not.toHaveBeenCalled(); expect(model).not.toHaveBeenCalled();
    expect(sent[0].text).toContain('尚未开通');
  });
  it('restricts employee and manager queries to server-owned scope', async () => {
    await deliver(trigger('查询其他员工今天的周报', 'om_1', manager.feishuOpenId));
    await deliver(trigger('查询其他员工今天的周报', 'om_2'));
    expect(repository.query).not.toHaveBeenCalled();
    await deliver(trigger('测试员工今天干了什么', 'om_3', manager.feishuOpenId));
    expect(repository.query.mock.calls[0][1]).toEqual([employee]);
    expect(sent.at(-1).text).toContain('没有已确认');
    await deliver(trigger('查询我的周报', 'om_4'));
    expect(repository.query.mock.calls[1][1]).toEqual([employee]);
  });
  it('asks for a subject rather than substituting an unknown person', async () => {
    await deliver(trigger('查询陌生人今天的周报', 'om_1', manager.feishuOpenId));
    expect(repository.query).not.toHaveBeenCalled(); expect(sent[0].text).toContain('请指定');
  });
  it('lets an employee read their own daily report and default current-week report without a model call', async () => {
    repository.query.mockResolvedValue([{ display_name: employee.name, week_start: '2026-11-30', week_end: '2026-12-06', revision: 1, body: reportBody }]);
    await deliver(trigger('查询我的周报 今天'));
    expect(repository.query.mock.calls[0][1]).toEqual([employee]);
    expect(repository.query.mock.calls[0][2]).toMatchObject({ start: '2026-11-30', end: '2026-12-06' });
    await deliver(trigger('我的周报', 'om_weekly'));
    expect(repository.query.mock.calls[1][1]).toEqual([employee]);
    expect(repository.query.mock.calls[1][2]).toMatchObject({ start: '2026-11-30', end: '2026-12-06' });
    expect(sent.at(-1).text).toContain('已确认周报'); expect(sent.at(-1).text).toContain('完成页面开发');
    await deliver(trigger('查询其他员工本周周报', 'om_forbidden'));
    expect(repository.query).toHaveBeenCalledTimes(2); expect(sent.at(-1).text).toContain('没有查询');
    expect(model).not.toHaveBeenCalled();
  });
  it('returns a dated latest report instead of presenting an empty today-only query', async () => {
    repository.query.mockResolvedValue([{ display_name: employee.name, week_start: '2026-11-30', week_end: '2026-12-06', revision: 2, body: reportBody }]);
    const at = '2026-12-07T04:00:00Z';
    await deliver(trigger('查询我最近的周报', 'om_recent', employee.feishuOpenId, { at }));
    expect(repository.query.mock.calls[0][1]).toEqual([employee]);
    expect(repository.query.mock.calls[0][2]).toMatchObject({ latest: true, start: null, end: '2026-12-07' });
    expect(sent.at(-1).text).toContain('最近一份已确认周报');
    expect(sent.at(-1).text).toContain('2026-11-30 至 2026-12-06）· 第2版');
    expect(sent.at(-1).text).not.toContain('2026-12-07 至');
    await deliver(trigger('查询测试员工最新的周报', 'om_bossrecent', manager.feishuOpenId, { at }));
    expect(sent.at(-1).text).toContain('测试老板领导，你好，现在为你展示测试员工的周报');
    await deliver(trigger('查询其他员工最近的周报', 'om_otherrecent', employee.feishuOpenId, { at }));
    expect(repository.query).toHaveBeenCalledTimes(2); expect(sent.at(-1).text).toContain('没有查询');
    expect(model).not.toHaveBeenCalled();
  });
  it('explains when no confirmed history exists for a latest report query', async () => {
    await deliver(trigger('查询我最近的周报'));
    expect(sent.at(-1).text).toContain('还没有已确认的周报');
    expect(sent.at(-1).text).not.toContain('null');
    expect(sent.at(-1).text).not.toContain('至');
  });
  it('returns the complete latest weekly document and distinguishes an empty current week', async () => {
    repository.query.mockResolvedValueOnce([{ employee_id: '101', display_name: employee.name,
      week_start: '2026-11-30', week_end: '2026-12-06', revision: 1, body: reportBody }]);
    const at = '2026-12-08T04:00:00Z';
    await deliver(trigger('最近的周报', 'om_latestweek', employee.feishuOpenId, { at }));
    expect(repository.query.mock.calls[0][2]).toMatchObject({ latest: true, start: null, end: '2026-12-07' });
    expect(sent.at(-1).text).toContain('2026-11-30 至 2026-12-06'); expect(sent.at(-1).text).toContain('下周工作');
    await deliver(trigger('查询我的本周周报', 'om_currentweek', employee.feishuOpenId, { at }));
    expect(sent.at(-1).text).toContain('2026-12-07 至 2026-12-13 没有');
    await deliver(trigger('查询我最近的周报', 'om_emptyweek', employee.feishuOpenId, { at }));
    expect(sent.at(-1).text).toContain('还没有已确认的周报'); expect(sent.at(-1).text).not.toContain('null');
    expect(model).not.toHaveBeenCalled();
  });

  it('keeps failed model input durable and permits an explicit retry', async () => {
    model.mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
    await deliver(trigger('今天完成页面开发'));
    expect(latest().state).toBe('failed'); expect(sent[0].text).toContain('尚未');
    await deliver(trigger('重试', 'om_2'));
    expect(model).toHaveBeenCalledTimes(2); expect(latest().state).toBe('pending');
    expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('retries database failure without claiming confirmation succeeded', async () => {
    await deliver(trigger('今天完成页面开发'));
    repository.confirm.mockRejectedValueOnce(Object.assign(new Error('offline'), { code: 'ETIMEDOUT' }));
    await deliver(trigger(`确认 ${latest().code}`, 'om_2'));
    expect(latest().state).toBe('pending'); expect(sent).toHaveLength(1);
    local.db.exec('UPDATE inbox SET next_at=0'); await service.tick();
    expect(latest().state).toBe('confirmed'); expect(sent.at(-1).text).toContain('已确认');
  });
  it('survives receipt/reply restart and preserves the outbound idempotency key', async () => {
    await service.receive(trigger('今天完成页面开发'));
    local.close(); local = new LocalStore(directory); service.local = local;
    const keys = [];
    service.send = async (_t, _text, id) => { keys.push(id); if (keys.length === 1) throw new Error('TIMEOUT'); };
    await service.tick(); expect(local.stats().pendingReplies).toBe(1);
    local.close(); local = new LocalStore(directory); service.local = local;
    local.db.exec('UPDATE outbox SET next_at=0'); await service.tick();
    expect(keys[0]).toBe(keys[1]); expect(local.stats().pendingReplies).toBe(0); expect(model).toHaveBeenCalledTimes(1);
  });
  it('suppresses queued confidential replies after permissions are revoked', async () => {
    await service.receive(trigger('今天完成页面开发'));
    service.send = async () => { throw new Error('TIMEOUT'); };
    await service.tick(); expect(local.stats().pendingReplies).toBe(1);
    service.config = { ...config, participants: [manager, other] };
    local.db.exec('UPDATE outbox SET next_at=0'); service.send = vi.fn(); await service.tick();
    expect(service.send).not.toHaveBeenCalled(); expect(local.stats().pendingReplies).toBe(0);
  });
  it('honors pause without dropping accepted receipts', async () => {
    service.allowed = () => false;
    await deliver(trigger('今天完成页面开发'));
    expect(local.stats().pendingMessages).toBe(1); expect(model).not.toHaveBeenCalled();
    service.allowed = () => true; await service.tick(); expect(model).toHaveBeenCalledTimes(1);
  });
  it('recognizes audio without sending it to the text model', async () => {
    await deliver(trigger('{"file_key":"file_x"}', 'om_1'));
    expect(model).not.toHaveBeenCalled(); expect(sent[0].text).toContain('文字');
  });
  it('never makes invalid model output confirmable, even when the model adapter is replaced', async () => {
    model.mockResolvedValueOnce('这是一段未经结构化的正文');
    await deliver(trigger('今天完成页面开发'));
    expect(latest().state).toBe('failed'); expect(latest().body).toBeNull();
    expect(sent[0].text).toContain('尚未');
    await deliver(trigger(`确认 ${latest().code}`, 'om_2'));
    expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('renders JSON and historical text together without rewriting either stored body', async () => {
    const rows = [{ display_name: employee.name, week_start: '2026-11-30', week_end: '2026-12-06', revision: 2, body: reportBody },
      { display_name: employee.name, week_start: '2026-11-23', week_end: '2026-11-29', revision: 1, body: '旧周报：完成数据清理。' }];
    repository.query.mockResolvedValue(rows);
    await deliver(trigger('查询测试员工本周周报', 'om_1', manager.feishuOpenId));
    expect(sent[0].text).toContain('后端接口'); expect(sent[0].text).toContain('旧周报：完成数据清理。');
    expect(sent[0].text).not.toContain('"this_week_work"'); expect(rows[0].body).toBe(reportBody);
  });
  it('preserves legacy daily drafts but refuses to confirm them as weekly reports', async () => {
    local.db.prepare(`INSERT INTO drafts(id,code,source_id,actor,chat,day,raw,body,state,model,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)`).run('legacy','AABBCCDDEEFF','old-source',employee.feishuOpenId,'oc_private','2026-12-04','旧日报原文','旧日报正文','pending','old','2026-12-04');
    await deliver(trigger('确认 AABBCCDDEEFF'));
    expect(sent.at(-1).text).toContain('旧日报'); expect(repository.confirm).not.toHaveBeenCalled();
    expect(local.draftByCode('AABBCCDDEEFF').body).toBe('旧日报正文'); expect(latest()).toBeUndefined();
    await deliver(trigger('查询我的日报', 'om_oldquery'));
    expect(repository.query).not.toHaveBeenCalled(); expect(sent.at(-1).text).toContain('整周');
    await deliver(trigger('周报：本周完成页面开发，下周联调', 'om_newweekly'));
    expect(latest().week_start).toBe('2026-11-30');
    await deliver(trigger(`确认 ${latest().code}`, 'om_confirmweekly'));
    expect(repository.confirm).toHaveBeenCalledTimes(1);
  });

  it('stores the revised JSON after restart, without calling the model again on confirmation', async () => {
    await deliver(trigger('今天完成页面开发'));
    const amended = { ...report, this_week_work: ['完成页面开发，修复三个问题'] };
    model.mockResolvedValueOnce(JSON.stringify(amended));
    await deliver(trigger('修改：修复的是三个问题', 'om_2'));
    const preview = sent.at(-1).text; const draft = latest();
    expect(preview).toContain('修复三个问题'); expect(preview).not.toContain('修复两个问题');
    local.close(); local = new LocalStore(directory); service.local = local;
    await deliver(trigger(`确认 ${draft.code}`, 'om_3'));
    expect(model).toHaveBeenCalledTimes(2);
    expect(repository.confirm.mock.calls[0][1].body).toBe(draft.body);
    expect(JSON.parse(draft.body)).toEqual(amended);
  });
  it('recovers a retry that crashed after saving JSON but before queueing its preview', async () => {
    const failed = local.newDraft(trigger('原文'), weekRange('2026-12-04'), '原文', 'test/model');
    local.state(failed.id, 'failed');
    const retry = trigger('重试', 'om_retry');
    const preview = await service.handle(retry, employee);
    const saved = latest();
    local.close(); local = new LocalStore(directory); service.local = local;
    expect(await service.handle(retry, employee)).toBe(preview);
    expect(latest().code).toBe(saved.code); expect(latest().body).toBe(saved.body);
    expect(model).toHaveBeenCalledTimes(1);
  });
});

describe('dates, identity and bounded model calls', () => {
  it('uses a full Monday-Sunday period, including Shanghai midnight and year boundaries', () => {
    expect(weekRange('2026-01-01')).toEqual({ start: '2025-12-29', end: '2026-01-04' });
    expect(parseIntent('本周工作：周一参加会议，下周工作：签署合同', '2026-12-06T16:01:00Z', employee)).toMatchObject({ kind: 'draft', start: '2026-12-07', end: '2026-12-13' });
    expect(parseIntent('上周完成了开发，下周去现场', '2026-12-09T04:00:00Z', employee)).toMatchObject({ kind: 'draft', start: '2026-11-30', end: '2026-12-06' });
    expect(parseIntent('周报：2026-11-30 至 2026-12-06 本周完成测试，下周发布', '2026-12-09T04:00:00Z', employee)).toMatchObject({ kind: 'draft', start: '2026-11-30', end: '2026-12-06' });
    expect(parseIntent('周报：本周开会，下周2026-12-14签约', '2026-12-09T04:00:00Z', employee).start).toBe('2026-12-07');
  });
  it('keeps latest dynamic and explicit weeks authoritative, never using plan dates as report identity', () => {
    const at = '2026-12-09T04:00:00Z';
    for (const text of ['查询我最近的周报', '最近的周报', '我的最新周报', '我的上一次周报']) {
      expect(parseIntent(text, at, employee)).toMatchObject({ kind: 'query', latest: true, start: null, end: '2026-12-07' });
    }
    for (const [text, start, end] of [
      ['查询本周最新的周报','2026-12-07','2026-12-13'], ['查询我上周最近的周报','2026-11-30','2026-12-06'],
      ['查询我最近7天的周报','2026-11-30','2026-12-13'], ['查询我的周报 2026-12-05','2026-11-30','2026-12-06'],
      ['我的周报','2026-12-07','2026-12-13'], ['查询上上周周报','2026-11-23','2026-11-29'],
    ]) {
      const intent = parseIntent(text, at, employee); expect(intent).toMatchObject({ start, end }); expect(intent.latest).not.toBe(true);
    }
    for (const text of ['2026-02-30','2026-12-14','2026-12-04 至 2026-12-01','2026-10-01 至 2026-12-04','下周']) {
      expect(() => dateRange(text, at, true)).toThrow();
    }
    expect(() => parseIntent('周报：2026-11-30 至 2026-12-13 完成工作',at,employee)).toThrow('一份周报');
  });
  it('does not mistake report-system work or next-week plans in explicit material for a query', () => {
    const at='2026-12-09T04:00:00Z';
    for(const text of ['周报：本周开发日报系统，下周增加查询记录','本周工作：登记周报记录。下周工作：查询接口测试','我的周报：这周完成统计，下周联调']) {
      expect(parseIntent(text,at,employee)).toMatchObject({kind:'draft',start:'2026-12-07',end:'2026-12-13'});
    }
    expect(parseIntent('我上周调整安装项目，下周准备汇报',at,employee)).toMatchObject({kind:'draft',start:'2026-11-30',end:'2026-12-06'});
  });
  it('uses event identity, never a quoted name', () => {
    expect(actorFor(config, trigger('我是测试老板'), config.appId)).toBe(employee);
    expect(actorFor(config, trigger('我是测试老板'), 'cli_other')).toBeUndefined();
  });
  it('rejects ambiguous configured identities and unsafe manager scopes', () => {
    expect(() => validateConfig({ ...config, participants: [employee, employee] })).toThrow('ambiguous');
    expect(() => validateConfig({ ...config, participants: [employee, { ...manager, queryScopeFeishuOpenIds: ['ou_unknown'] }] })).toThrow('scope');
  });
  it('requires an explicit absolute model directory for enabled local speech', () => {
    const base = { ...config, stateDir: directory, database: { host: 'test', user: 'test', password: 'test', database: 'test', allowUnverifiedCertificate: true } };
    expect(validateConfig({ ...base, speech: { enabled: true, provider: 'local', modelDir: directory } }).speech.provider).toBe('local');
    for (const modelDir of [undefined, '', './models']) {
      expect(() => validateConfig({ ...base, speech: { enabled: true, provider: 'local', modelDir } })).toThrow('absolute path');
    }
    expect(() => validateConfig({ ...base, speech: { enabled: true, provider: 'unknown' } })).toThrow('speech configuration');
  });
  it('passes no tools, suppresses reasoning, and rejects truncated output', async () => {
    let options;
    const llm = { prepareCall: async config => ({ config, stream: async function* (o) {
      options = o; yield { type: 'reasoning-delta', text: 'private reasoning' };
      yield { type: 'text-delta', text: reportBody.slice(0, 50) }; yield { type: 'text-delta', text: reportBody.slice(50) };
      yield { type: 'finish', reason: { kind: 'stop' } };
    } }) };
    const draft = createDrafter(llm, config.model, new AbortController().signal);
    expect(await draft('完成页面开发', weekRange('2026-12-04'))).toBe(reportBody);
    expect(options.tools).toEqual([]); expect(options.messages[0].content[0].text).toContain('employeeMaterial');
    llm.prepareCall = async config => ({ config, stream: async function* () {
      yield { type: 'text-delta', text: '半句' }; yield { type: 'finish', reason: { kind: 'max-tokens' } };
    } });
    await expect(draft('原文', weekRange('2026-12-04'))).rejects.toThrow('INCOMPLETE');
    llm.prepareCall = async config => ({ config, stream: async function* () {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'ACCOUNT_QUOTA', message: 'Arrearage' } } };
    } });
    await expect(draft('原文', weekRange('2026-12-04'))).rejects.toMatchObject({ code: 'ACCOUNT_QUOTA', message: 'Arrearage' });
  });
});

describe('independent weekly report template', () => {
  it('uses a separately loaded template for model instructions, field order, display labels and validation', async () => {
    const value = structuredClone(weeklyReportTemplate);
    value.sections[0].title = '本周成果'; value.sections[1].title = '下周安排';
    value.sections.reverse(); value.emptySectionText = '暂未填写';
    value.limits = { maxItemsPerSection: 1, maxItemChars: 10, targetDisplayChars: 100, maxDisplayChars: 200, maxJsonChars: 500 };
    const path = join(directory, 'weekly-report.json'); writeFileSync(path, JSON.stringify(value));
    const template = loadReportTemplate(path), codec = createReportBodyCodec(template);
    let output = JSON.stringify({ this_week_work: ['完成联调'], next_week_work: [] }), request;
    const llm = { prepareCall: async config => ({ config, stream: async function* (options) {
      request = options; yield { type: 'text-delta', text: output }; yield { type: 'finish', reason: { kind: 'stop' } };
    } }) };
    const draft = createDrafter(llm, config.model, new AbortController().signal, template);
    const result = await draft('完成联调', weekRange('2026-12-09'));
    expect(Object.keys(JSON.parse(result))).toEqual(['next_week_work','this_week_work']);
    expect(codec.render(result)).toBe('下周安排\n暂未填写\n\n本周成果\n1. 完成联调');
    expect(request.system).toContain(JSON.stringify(template, null, 2));
    expect(request.system).toContain('不编造成果或计划');
    expect(request.tools).toEqual([]);
    output = JSON.stringify({ this_week_work: ['完成联调','编写文档'], next_week_work: [] });
    await expect(draft('两件事', weekRange('2026-12-09'))).rejects.toThrow('REPORT_BODY_INVALID');
    output = JSON.stringify({ this_week_work: ['字'.repeat(11)], next_week_work: [] });
    expect(() => codec.parse(output)).toThrow('REPORT_BODY_INVALID');
    output = '字'.repeat(501);
    await expect(draft('太长', weekRange('2026-12-09'))).rejects.toThrow('MODEL_OUTPUT_TOO_LONG');
  });
  it('keeps the current stored JSON and visible report unchanged after extracting the template', () => {
    expect(normalizeReportBody(reportBody)).toBe(reportBody);
    expect(renderReportBody(reportBody)).toBe(`本周工作\n1. ${report.this_week_work[0]}\n\n下周工作\n1. ${report.next_week_work[0]}`);
  });
  it.each([
    t => t.sections.push({ ...t.sections[0] }),
    t => t.sections[0].key = 'constructor',
    t => t.sections[0].title = '',
    t => t.limits.maxItemsPerSection = 0,
    t => t.limits.maxItemChars = '1000',
    t => t.limits.targetDisplayChars = t.limits.maxDisplayChars + 1,
    t => t.sections = [],
  ])('rejects an invalid template instead of silently accepting an inconsistent contract %#', change => {
    const value = structuredClone(weeklyReportTemplate); change(value);
    expect(() => validateReportTemplate(value)).toThrow('REPORT_TEMPLATE_INVALID');
  });
  it('fails on a missing or malformed template instead of reverting to an embedded template', () => {
    const path = join(directory, 'missing-template.json');
    expect(() => loadReportTemplate(path)).toThrow('REPORT_TEMPLATE_INVALID');
    writeFileSync(path, '{broken');
    expect(() => loadReportTemplate(path)).toThrow('REPORT_TEMPLATE_INVALID');
  });
});

describe('weekly JSON and actual repository SQL', () => {
  it('selects one full weekly document per employee, latest revision, across gaps and year boundaries', async () => {
    const db = new DatabaseSync(':memory:');
    try {
      db.exec(`CREATE TABLE jinchan_report_member (id TEXT PRIMARY KEY, app_id TEXT, open_id TEXT, display_name TEXT, role TEXT, active INTEGER);
        CREATE TABLE jinchan_weekly_report (id TEXT PRIMARY KEY, employee_id TEXT, week_start TEXT, week_end TEXT, revision INTEGER);
        CREATE TABLE jinchan_daily_report (id TEXT PRIMARY KEY, employee_id TEXT, report_date TEXT, revision INTEGER);
        INSERT INTO jinchan_daily_report VALUES ('daily-not-weekly','101','2026-12-09',99);`);
      for (const [id,p] of [['101',employee],['102',other],['103',manager]]) db.prepare('INSERT INTO jinchan_report_member VALUES (?,?,?,?,?,1)').run(id,config.appId,p.feishuOpenId,p.name,p.role);
      for (const [id,employeeId,start,revision] of [
        ['old','101','2025-12-29',1], ['v1','101','2026-11-30',1], ['v2','101','2026-11-30',2],
        ['future','101','2026-12-14',1], ['other-old','102','2026-09-28',1], ['other-new','102','2026-10-05',2],
      ]) db.prepare('INSERT INTO jinchan_weekly_report VALUES (?,?,?,?,?)').run(id,employeeId,start,weekRange(start).end,revision);
      const c = { beginTransaction: async()=>{},commit: async()=>{},rollback: async()=>{},release:()=>{},execute: async ({sql},values)=>[db.prepare(sql).all(...values)] };
      const repo = new ReportRepository({getConnection:async()=>c},config.appId); repo.audit=vi.fn();
      const range = parseIntent('查询我最近的周报','2026-12-09T04:00:00Z',employee);
      expect((await repo.query(employee,[employee],range,'self')).map(r=>r.id)).toEqual(['v2']);
      const boss={...manager,queryScopeFeishuOpenIds:[employee.feishuOpenId,other.feishuOpenId]};
      expect((await repo.query(boss,[employee,other],range,'boss')).map(r=>r.id)).toEqual(['v2','other-new']);
      expect(await repo.query(employee,[employee],weekRange('2026-12-09'),'current')).toEqual([]);
      expect((await repo.query(employee,[employee],weekRange('2026-01-01'),'newyear')).map(r=>r.id)).toEqual(['old']);
      await expect(repo.query(employee,[other],range,'forbidden')).rejects.toThrow('FORBIDDEN');
      await expect(repo.query(manager,[other],range,'scope')).rejects.toThrow('FORBIDDEN');
      expect(repo.audit.mock.calls[0].slice(2)).toEqual(['101','weekly_query',['101'],null,'2026-12-07',1]);
    } finally { db.close(); }
  });
  it('renders both numbered sections without inventing an absent plan or dropping text', () => {
    const value={this_week_work:['周一参加华丰与大唐机械会议','完成“安装”\n调整合同\\报价'],next_week_work:[]};
    const body=normalizeReportBody(JSON.stringify(value)); expect(JSON.parse(body)).toEqual(value);
    const output=renderReportBody(body); expect(output).toContain('本周工作\n1. 周一'); expect(output).toContain('下周工作\n未提供');
    expect(output).toContain(value.this_week_work[1]);
  });
  it.each([
    '普通正文','```json\n'+reportBody+'\n```','null','[]',JSON.stringify(reportBody),
    JSON.stringify({...report,employee_id:'forged'}), JSON.stringify({this_week_work:['工作']}),
    JSON.stringify({...report,next_week_work:null}), JSON.stringify({...report,this_week_work:[{}]}),
    JSON.stringify({...report,this_week_work:[' ']}),JSON.stringify({...report,next_week_work:[1]}),
    JSON.stringify({this_week_work:[],next_week_work:[]}),JSON.stringify({...report,this_week_work:['\u0000']}),
    JSON.stringify({...report,this_week_work:Array(31).fill('工作')}),JSON.stringify({...report,this_week_work:['字'.repeat(1001)]}),
    JSON.stringify({...report,this_week_work:Array(6).fill('字'.repeat(900))}),
    JSON.stringify({work_items:[{project:'',task:'旧日报',progress:'',result:''}],blockers:[],next_plan:[]}),
  ])('rejects malformed, legacy or unreviewable content %#',body=>{expect(()=>parseReportBody(body)).toThrow('REPORT_BODY_INVALID');});
  it('validates the weekly period and writes the exact preview JSON, with idempotent confirmation recovery', async () => {
    const calls=[]; let existing=[];
    const c={beginTransaction:vi.fn(),commit:vi.fn(),rollback:vi.fn(),release:vi.fn(),execute:async({sql},values)=>{
      calls.push({sql,values});
      if(sql.startsWith('SELECT * FROM jinchan_report_member'))return [[{id:'101',role:'employee'}]];
      if(sql.startsWith('SELECT * FROM jinchan_weekly_report'))return [existing];
      if(sql.startsWith('SELECT COALESCE'))return [[{revision:2}]];
      return [{affectedRows:1}];
    }};
    const repo=new ReportRepository({getConnection:async()=>c},config.appId);
    const base={id:'fixture',actor:employee.feishuOpenId,week_start:'2026-12-07',week_end:'2026-12-13',raw:'原文',source_id:'source',model:'test/model',body:reportBody};
    await expect(repo.confirm(employee,{...base,body:'正文'},trigger('确认'))).rejects.toThrow('REPORT_BODY_INVALID');
    await expect(repo.confirm(employee,{...base,week_end:'2026-12-09'},trigger('确认'))).rejects.toThrow('REPORT_DATE_INVALID');
    expect(calls.some(c=>c.sql.startsWith('INSERT'))).toBe(false);
    await repo.confirm(employee,base,trigger('确认'));
    const insert=calls.find(c=>c.sql.startsWith('INSERT INTO jinchan_weekly_report'));
    expect(insert.values.slice(1,7)).toEqual(['101','2026-12-07','2026-12-13',2,'原文',reportBody]);
    expect(calls.some(c=>c.sql.includes('jinchan_daily_report'))).toBe(false);
    existing=[{employee_id:'101',revision:2}]; await repo.confirm(employee,base,trigger('确认'));
    expect(calls.filter(c=>c.sql.startsWith('INSERT INTO jinchan_weekly_report'))).toHaveLength(1);
    expect(calls.some(c=>c.sql.includes('FOR UPDATE'))).toBe(true);
  });
  it('keeps reports for different weeks independently confirmable and retains week during delayed correction',async()=>{
    await deliver(trigger('上周完成工作，下周继续跟进')); const old=latest();
    await deliver(trigger('本周完成测试，下周发布','om_newweek')); const current=latest();
    expect(old.week_start).not.toBe(current.week_start); expect(local.draftByCode(old.code).state).toBe('pending');
    await deliver(trigger('修改：下周先验收','om_correct',employee.feishuOpenId,{at:'2026-12-15T04:00:00Z'}));
    expect(latest().week_start).toBe(current.week_start); expect(local.draftByCode(current.code).state).toBe('superseded');
    await deliver(trigger(`确认 ${old.code}`,'om_oldconfirm')); expect(repository.confirm).toHaveBeenCalledTimes(1);
  });
});
