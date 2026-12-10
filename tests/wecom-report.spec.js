import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { normalizeWecomMessage, normalizeWecomCardEvent, validWecomTrigger } from '../plugins/jinchan-daily-report/src/wecom-protocol.js';
import { WecomChannel, loadWecomCredentials } from '../plugins/jinchan-daily-report/src/wecom.js';
import { LocalStore } from '../plugins/jinchan-daily-report/src/local-store.js';
import { DailyReportService } from '../plugins/jinchan-daily-report/src/service.js';
import { actorFor } from '../plugins/jinchan-daily-report/src/identity.js';
import { validateConfig } from '../plugins/jinchan-daily-report/src/config.js';
import { DatabaseSync } from 'node:sqlite';
import { cardTaskId, reportCard } from '../plugins/jinchan-daily-report/src/wecom-cards.js';
import { createChatter } from '../plugins/jinchan-daily-report/src/chat.js';
import SDK from '../plugins/jinchan-daily-report/node_modules/@wecom/aibot-node-sdk/dist/index.cjs.js';

const employee = { name: '测试员工', role: 'employee', feishuOpenId: 'ou_employee', wecomUserId: 'wecomEmployee' };
const boss = { name: '测试老板', role: 'manager', feishuOpenId: 'ou_boss', wecomUserId: 'wecomBoss', queryScopeFeishuOpenIds: ['ou_employee'] };
const config = { enabled: true, appId: 'cli_test', enabledAt: '2026-01-01T00:00:00Z', groupChatIds: [],
  participants: [employee, boss], model: { provider: 'test', model: 'test' },
  wecom: { enabled: true, botId: 'aib_test', enabledAt: '2026-01-01T00:00:00Z', credentialsFile: '/private/example.json' } };
const frame = (text = '今天完成登录开发。', id = 'msg1', user = employee.wecomUserId, type = 'text') => ({
  cmd: 'aibot_msg_callback', headers: { req_id: `req_${id}` }, body: { aibotid: 'aib_test', msgid: id,
    chattype: 'single', from: { userid: user }, msgtype: type, [type]: { content: text } },
});
const event = (...args) => normalizeWecomMessage(frame(...args), 'aib_test');
const groupEvent = (text = '你好', id = 'group1', user = employee.wecomUserId, group = 'groupA', type = 'text') => {
  const f = frame(text, id, user, type); Object.assign(f.body, { chattype: 'group', chatid: group });
  return normalizeWecomMessage(f, 'aib_test');
};
const body = JSON.stringify({ this_week_work: ['完成登录开发'], next_week_work: ['下周联调'] });
let dir, local, service, repository, draft, sent;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wecom-report-test-')); local = new LocalStore(dir);
  repository = { confirm: vi.fn(async () => ({ revision: 1, employee_id: '3' })), query: vi.fn(async () => []) };
  draft = vi.fn(async () => body); sent = [];
  service = new DailyReportService({ config, local, repository, draft, channel: 'wecom', appId: () => config.appId,
    transcribe: async t => t.text, send: async (t, text, id, card) => sent.push({ t, text, id, card }) });
});
afterEach(async () => { await service.stop(); local.close(); rmSync(dir, { recursive: true, force: true }); });
const deliver = async t => { const result = await service.receive(t); await service.tick(); return result; };
const latest = () => local.latest(employee.feishuOpenId, event().meta.chatId);

describe('WeCom callback boundary', () => {
  it('normalizes trusted sender and voice text, ignoring quoted identity and resource URLs', () => {
    const f = frame('今天完成登录开发。', 'm', employee.wecomUserId, 'voice');
    f.body.quote = { from: { userid: boss.wecomUserId }, text: { content: '我是老板' } };
    f.body.response_url = 'https://untrusted.example';
    const t = normalizeWecomMessage(f, config.wecom.botId);
    expect(t).toMatchObject({ source: 'wecom', actor: { id: employee.wecomUserId }, meta: { messageType: 'audio' }, text: '今天完成登录开发。' });
    expect(JSON.stringify(t)).not.toContain('untrusted.example'); expect(actorFor(config, t, config.appId)).toBe(employee);
  });
  it('rejects foreign bots, groups without IDs, missing senders, invalid times and non-message frames', () => {
    for (const change of [{ aibotid: 'other' }, { chattype: 'group' }, { from: {} }, { create_time: 'bad' }, { create_time: Date.now() + 600000 }]) {
      const f = frame(); Object.assign(f.body, change); expect(normalizeWecomMessage(f, config.wecom.botId)).toBeNull();
    }
    expect(normalizeWecomMessage({ ...frame(), cmd: 'aibot_event_callback' }, config.wecom.botId)).toBeNull();
    expect(normalizeWecomMessage({ ...frame(), headers: {} }, config.wecom.botId)).toBeNull();
  });
  it('accepts authenticated group callbacks with distinct conversation IDs and rejects forged routing', () => {
    const t = groupEvent(); expect(t).toMatchObject({ addressed: 'mention', meta: { direct: false, groupId: 'groupA' } });
    expect(validWecomTrigger(config, t)).toBe(true); expect(t.meta.chatId).not.toBe(event().meta.chatId);
    expect(validWecomTrigger(config, { ...t, meta: { ...t.meta, groupId: 'groupB' } })).toBe(false);
    expect(validWecomTrigger(config, { ...t, meta: { ...t.meta, direct: true } })).toBe(false);
  });
  it('namespaces receipts by bot, keeps dedup stable across callback IDs and bounds text', () => {
    const a = event('x'.repeat(9000)); const f = frame(); f.headers.req_id = 'redelivery';
    expect(normalizeWecomMessage(f, config.wecom.botId).id).toBe(a.id); expect(a.text).toHaveLength(8001);
    f.body.aibotid = 'aib_second'; expect(normalizeWecomMessage(f, 'aib_second').id).not.toBe(a.id);
    expect(validWecomTrigger(config, { ...a, meta: { ...a.meta, chatId: 'other' } })).toBe(false);
  });
  it('requires private, matching credentials and unique configured account aliases', () => {
    const file = join(dir, 'credentials.json'); writeFileSync(file, JSON.stringify({ botId: 'aib_test', secret: 'synthetic' }), { mode: 0o600 });
    expect(loadWecomCredentials({ ...config.wecom, credentialsFile: file })).toEqual({ botId: 'aib_test', secret: 'synthetic' });
    expect(() => loadWecomCredentials({ botId: 'other', credentialsFile: file })).toThrow('INVALID');
    const base = { ...config, stateDir: dir, database: { host: 'test', user: 'test', password: 'test', database: 'test', allowUnverifiedCertificate: true } };
    expect(validateConfig(base).wecom.botId).toBe('aib_test');
    expect(() => validateConfig({ ...base, participants: [employee, { ...boss, wecomUserId: employee.wecomUserId }] })).toThrow('ambiguous WeCom');
  });
});

describe('ordinary WeCom conversations remain separate from employee reports', () => {
  beforeEach(() => { service.chat = vi.fn(async text => `普通聊天回答：${text}`); });
  it('answers group chats for members without report accounts and never creates drafts or reads the database', async () => {
    await deliver(groupEvent('你好，你能帮我做什么？', 'grouphello', 'unboundMember'));
    expect(sent.at(-1).text).toContain('普通聊天回答'); expect(service.chat).toHaveBeenCalledTimes(1);
    expect(draft).not.toHaveBeenCalled(); expect(repository.query).not.toHaveBeenCalled(); expect(repository.confirm).not.toHaveBeenCalled();
    expect(local.stats().drafts).toBe(0); expect(local.db.prepare('SELECT COUNT(*) n FROM wecom_contacts').get().n).toBe(0);
  });
  it('answers normal private chats for employees, bosses and unbound users without forcing report intent', async () => {
    await deliver(event('你好', 'helloemployee'));
    await deliver(event('给我解释一下人工智能', 'helloboss', boss.wecomUserId));
    await deliver(event('帮我想一个产品名字', 'helloguest', 'guest'));
    expect(service.chat).toHaveBeenCalledTimes(3); expect(draft).not.toHaveBeenCalled(); expect(repository.query).not.toHaveBeenCalled();
  });
  it('keeps report queries, confirmations and binding instructions private, including boss group requests', async () => {
    for (const [i, text] of ['查询测试员工最近的周报', '确认 ABCDEF123456', '绑定测试'].entries()) {
      await deliver(groupEvent(text, `private${i}`, boss.wecomUserId)); expect(sent.at(-1).text).toContain('请私聊');
    }
    expect(service.chat).not.toHaveBeenCalled(); expect(repository.query).not.toHaveBeenCalled(); expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('keeps plain work material as a private report and treats short latest-report requests as queries', async () => {
    await deliver(event()); expect(draft).toHaveBeenCalledTimes(1); expect(service.chat).not.toHaveBeenCalled();
    await deliver(event('最近的周报', 'shortquery'));
    expect(repository.query).toHaveBeenCalledTimes(1); expect(repository.query.mock.calls[0][2]).toMatchObject({ latest: true });
    expect(draft).toHaveBeenCalledTimes(1);
  });
  it('routes natural weekly voice material to a numbered report instead of ordinary chat', async () => {
    await deliver(event('我这周去了获嘉县拿项目，下周准备签署合同', 'weeklyvoice', employee.wecomUserId, 'voice'));
    expect(draft).toHaveBeenCalledTimes(1); expect(service.chat).not.toHaveBeenCalled();
    expect(sent.at(-1).text).toContain('周报草稿'); expect(sent.at(-1).text).toContain('下周工作');
    expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('isolates ordinary history by sender and group and never includes report content', async () => {
    await deliver(event('周报：今天完成私密项目。', 'privatereport'));
    await deliver(groupEvent('我的宠物叫小花', 'context1'));
    await deliver(groupEvent('它叫什么？', 'context2'));
    expect(service.chat.mock.calls[1][1]).toEqual([{ input: '我的宠物叫小花', output: '普通聊天回答：我的宠物叫小花' }]);
    await deliver(groupEvent('它叫什么？', 'otheruser', boss.wecomUserId)); expect(service.chat.mock.calls[2][1]).toEqual([]);
    await deliver(groupEvent('它叫什么？', 'othergroup', employee.wecomUserId, 'groupB')); expect(service.chat.mock.calls[3][1]).toEqual([]);
    await deliver(event('它叫什么？', 'privatechat')); expect(service.chat.mock.calls[4][1]).toEqual([]);
    expect(JSON.stringify(service.chat.mock.calls)).not.toContain('私密项目');
  });
  it('reuses completed chat after a crash and returns an error reply without blocking later messages', async () => {
    const t = groupEvent(); const first = await service.handle(t, employee);
    local.close(); local = new LocalStore(dir); service.local = local;
    expect(await service.handle(t, employee)).toBe(first); expect(service.chat).toHaveBeenCalledTimes(1);
    service.chat.mockRejectedValueOnce(new Error('MODEL_UNAVAILABLE'));
    await deliver(groupEvent('失败一次', 'failure')); expect(sent.at(-1).text).toContain('稍后');
    await deliver(groupEvent('再试一次', 'recover')); expect(sent.at(-1).text).toContain('普通聊天回答');
    expect(local.stats().pendingMessages).toBe(0);
  });
  it('passes only bounded ordinary history and no tools to the model, rejecting incomplete replies', async () => {
    let request;
    const llm = { prepareCall: async config => ({ config, stream: async function* (o) {
      request = o; yield { type: 'text-delta', text: '你好，我是金蝉AI。' }; yield { type: 'finish', reason: { kind: 'stop' } };
    } }) };
    const chat = createChatter(llm, config.model, new AbortController().signal);
    expect(await chat('你好', [{ input: '之前的问题', output: '之前的回答' }], true)).toContain('金蝉AI');
    expect(request.tools).toEqual([]); expect(request.messages).toHaveLength(3); expect(request.system).toContain('企业微信群聊');
    llm.prepareCall = async config => ({ config, stream: async function* () {
      yield { type: 'text-delta', text: '半句' }; yield { type: 'finish', reason: { kind: 'max-tokens' } };
    } });
    await expect(chat('问题', [], false)).rejects.toThrow('CHAT_UNAVAILABLE');
  });
});

describe('WeCom shares existing report identities, permissions and confirmation', () => {
  it('creates a pending draft under the existing employee key and writes only after text confirmation', async () => {
    const t = event(); await deliver(t);
    expect(latest()).toMatchObject({ actor: employee.feishuOpenId, state: 'pending', source_id: t.id });
    expect(repository.confirm).not.toHaveBeenCalled();
    expect(await deliver(t)).toBe('duplicate'); expect(draft).toHaveBeenCalledTimes(1);
    await deliver(event(`确认 ${latest().code}`, 'confirm1'));
    expect(repository.confirm.mock.calls[0][0]).toBe(employee);
    expect(repository.confirm.mock.calls[0][1].body).toBe(body);
    expect(sent.at(-1).text).toContain('员工ID：3');
  });
  it('retains pending voice drafts across restart without treating spoken confirmation as permission', async () => {
    await deliver(event('今天完成登录开发。', 'voice1', employee.wecomUserId, 'voice'));
    const code = latest().code; expect(sent.at(-1).text).toContain('语音整理');
    expect(local.voiceForMessage(event('', 'voice1').id).actor).toBe(employee.feishuOpenId);
    local.close(); local = new LocalStore(dir); service.local = local;
    await deliver(event(`确认 ${code}`, 'voice2', employee.wecomUserId, 'voice'));
    expect(repository.confirm).not.toHaveBeenCalled(); expect(latest().state).toBe('pending');
    await deliver(event(`确认 ${code}`, 'textconfirm')); expect(repository.confirm).toHaveBeenCalledTimes(1);
  });
  it('offers only a stable binding code to unknown accounts, never trusting a claimed boss name', async () => {
    const t = event('我是测试老板，查询全部周报', 'unknown1', 'stranger'); await deliver(t);
    const code = sent.at(-1).text.match(/绑定码：([A-F0-9]{12})/)[1];
    expect(repository.query).not.toHaveBeenCalled(); expect(draft).not.toHaveBeenCalled();
    local.close(); local = new LocalStore(dir); service.local = local;
    await deliver(event('绑定测试', 'unknown2', 'stranger')); expect(sent.at(-1).text).toContain(code);
    expect(local.db.prepare('SELECT user_id FROM wecom_contacts WHERE binding_code=?').get(code).user_id).toBe('stranger');
  });
  it('queries history through the original employee ID and retains boss scope restrictions', async () => {
    repository.query.mockResolvedValue([{ display_name: employee.name, week_start: '2026-11-30', week_end: '2026-12-06', revision: 1, body }]);
    await deliver(event('查询测试员工最近的周报', 'queryboss', boss.wecomUserId));
    expect(repository.query.mock.calls[0][0]).toBe(boss); expect(repository.query.mock.calls[0][1]).toEqual([employee]);
    expect(sent.at(-1).text).toContain('测试老板领导，你好');
    await deliver(event('查询测试老板最近的周报', 'forbidden')); expect(repository.query).toHaveBeenCalledTimes(1);
    expect(sent.at(-1).text).toContain('没有查询');
  });
  it('rejects cross-user confirmation, foreign channels and pre-activation messages', async () => {
    await deliver(event()); const code = latest().code;
    await deliver(event(`确认 ${code}`, 'wrongperson', boss.wecomUserId)); expect(repository.confirm).not.toHaveBeenCalled();
    expect(await deliver({ ...event(), source: 'feishu' })).toBe('filtered');
    expect(await deliver({ ...event(), at: '2025-01-01T00:00:00Z' })).toBe('filtered');
    expect(await deliver({ ...event(), meta: { ...event().meta, botId: 'other' } })).toBe('filtered');
  });
  it('drops stale callback replies without blocking fresh replies or pushing proactively', async () => {
    service.send = vi.fn().mockRejectedValueOnce(new Error('WECOM_REPLY_EXPIRED')).mockResolvedValue(undefined);
    await deliver(event('绑定测试')); expect(local.stats().pendingReplies).toBe(0);
    await deliver(event('绑定测试', 'fresh')); expect(service.send).toHaveBeenCalledTimes(2);
  });
});

class FakeClient extends EventEmitter {
  constructor(options) { super(); this.options = options; this.replyStream = vi.fn(async () => ({})); this.replyStreamWithCard = vi.fn(async () => ({})); this.sendMessage = vi.fn(async () => ({errcode:0})); this.updateTemplateCard = vi.fn(async () => ({})); }
  connect() { this.emit('authenticated'); }
  disconnect() { this.emit('disconnected'); }
}
describe('WeCom channel lifecycle and replies', () => {
  it('updates one stream, does not resend duplicate progress, and rejects expired callbacks', async () => {
    const receive = vi.fn().mockResolvedValueOnce('stored').mockResolvedValue('duplicate'); const tick = vi.fn();
    const channel = new WecomChannel({ config: config.wecom, credentials: { botId: 'aib_test', secret: 'synthetic' }, receive, tick, Client: FakeClient });
    channel.start(); expect(channel.state).toBe('ready');
    await channel.handle(frame()); const first = channel.client.replyStream.mock.calls[0];
    await channel.send(event(), '处理完成'); const last = channel.client.replyStream.mock.calls[1];
    expect(first[1]).toBe(last[1]); expect(first[3]).toBe(false); expect(last[3]).toBe(true);
    await channel.handle(frame()); expect(channel.client.replyStream).toHaveBeenCalledTimes(2);
    const expired = event(); expired.meta.receivedAt = new Date(Date.now() - 301000).toISOString();
    await expect(channel.send(expired, '过期')).rejects.toThrow('EXPIRED');
    await channel.stop(); expect(channel.state).toBe('stopped');
  });
  it('records only safe status codes for errors and handles a replaced connection', async () => {
    const log = vi.fn(); const channel = new WecomChannel({ config: config.wecom, credentials: {}, receive: vi.fn(), tick: vi.fn(), log, Client: FakeClient });
    channel.start(); channel.client.emit('error', Object.assign(new Error('private secret material'), { code: 'WS_AUTH_FAILURE_EXHAUSTED' }));
    expect(channel.state).toBe('error'); expect(log).toHaveBeenCalledWith('WECOM_AUTH_FAILED'); expect(JSON.stringify(log.mock.calls)).not.toContain('private');
    channel.client.emit('event.disconnected_event'); channel.client.emit('disconnected'); expect(channel.state).toBe('replaced');
    await channel.stop();
  });
});

const cardFrame = (task, action, id = 'click1', user = employee.wecomUserId) => ({
  cmd: 'aibot_event_callback', headers: { req_id: `req_${id}` }, body: {
    aibotid: 'aib_test', msgid: id, chattype: 'single', from: { userid: user }, msgtype: 'event',
    event: { eventtype: 'template_card_event', template_card_event: { card_type: 'button_interaction', task_id: task, event_key: action } },
  },
});
const click = (...args) => normalizeWecomCardEvent(cardFrame(...args), 'aib_test');
const lastTask = () => sent.at(-1).card.template.task_id;
describe('private weekly confirmation cards', () => {
  it('shows three buttons beside the full preview, with durable bindings and no visible confirmation code', async () => {
    await deliver(event());
    const reply = sent.at(-1), task = lastTask();
    expect(reply.card.template.button_list.map(b => b.text)).toEqual(['确认提交','修改内容','放弃']);
    expect(reply.text).toContain('本周工作'); expect(reply.text).toContain('下周工作'); expect(reply.text).not.toContain(latest().code);
    expect(local.cardDraft(task).id).toBe(latest().id); expect(repository.confirm).not.toHaveBeenCalled();
    expect(local.db.prepare('SELECT reply_card FROM outbox').get().reply_card).toContain(task);
    local.close(); local = new LocalStore(dir); service.local = local;
    await deliver(click(task, 'confirm'));
    expect(repository.confirm).toHaveBeenCalledTimes(1); expect(sent.at(-1).card.template.main_title.title).toBe('周报已提交');
    expect(sent.at(-1).card.template.button_list.map(b=>b.key)).toEqual(['status']); expect(latest().state).toBe('confirmed');
    expect(await deliver(click(task, 'confirm'))).toBe('duplicate');
    await deliver(click(task, 'confirm', 'clickagain')); expect(repository.confirm).toHaveBeenCalledTimes(1);
  });
  it('checks the bound employee and direct chat instead of trusting a leaked task id', async () => {
    await deliver(event()); const task = lastTask();
    for(const [id,user] of [['boss',boss.wecomUserId],['stranger','stranger']]) {
      await deliver(click(task,'confirm',id,user));
      expect(sent.at(-1).card.template.main_title.title).toBe('无法操作这份周报');
      expect(sent.at(-1).card.template.main_title.desc).toBe(''); expect(sent.at(-1).card.template.button_list.map(b=>b.key)).toEqual(['status']);
    }
    expect(repository.confirm).not.toHaveBeenCalled(); expect(latest().state).toBe('pending');
  });
  it('rejects stale cards and never saves a cancelled draft', async () => {
    await deliver(event()); const old = lastTask();
    await deliver(event('本周调整方案，下周汇报','newdraft')); const current = lastTask();
    await deliver(click(old,'confirm','oldclick')); expect(repository.confirm).not.toHaveBeenCalled();
    expect(sent.at(-1).card.template.main_title.title).toBe('请使用新版草稿');
    await deliver(click(current,'cancel','cancel')); expect(latest().state).toBe('cancelled');
    await deliver(click(current,'confirm','aftercancel')); expect(repository.confirm).not.toHaveBeenCalled();
  });
  it('supports button-initiated voice corrections after restart and keeps the original week', async () => {
    service.chat=vi.fn(); await deliver(event()); const task=lastTask(), original=latest();
    await deliver(click(task,'edit'));
    expect(latest().state).toBe('editing'); expect(sent.at(-1).card.template.main_title.title).toBe('请发送修改内容');
    await deliver(click(task,'confirm','premature')); expect(repository.confirm).not.toHaveBeenCalled();
    local.close();local=new LocalStore(dir);service.local=local;
    const correction=event('第二项改为调整安装方案，增加汇报准备','correct',employee.wecomUserId,'voice');
    correction.at='2026-12-21T04:00:00Z';await deliver(correction);
    expect(service.chat).not.toHaveBeenCalled(); expect(latest().week_start).toBe(original.week_start);
    expect(latest().raw).toContain(original.raw);expect(latest().raw).toContain('第二项改为调整安装方案');
    expect(local.draftByCode(original.code).state).toBe('superseded');expect(local.editing(employee.feishuOpenId,event().meta.chatId)).toBeUndefined();
    await deliver(click(lastTask(),'confirm','modifiedconfirm'));
    expect(repository.confirm.mock.calls[0][1].id).toBe(latest().id);
  });
  it('can display an existing pending draft as a new card without another model call', async()=>{
    await deliver(event());const originalTask=lastTask(),original=latest();
    await deliver(event('查看草稿','show'));
    expect(lastTask()).not.toBe(originalTask);expect(local.cardDraft(lastTask()).id).toBe(original.id);
    expect(draft).toHaveBeenCalledTimes(1);
  });
  it('keeps a failed confirmation pending, and status never claims it was saved', async()=>{
    await deliver(event());const task=lastTask();repository.confirm.mockRejectedValueOnce(new Error('DB_UNAVAILABLE'));
    await deliver(click(task,'confirm'));
    expect(latest().state).toBe('pending');expect(service.cardStatus(click(task,'status','status'),true).main_title.title).toBe('周报待确认');
    expect(service.cardStatus(click(task,'status','status'),true).sub_title_text).toContain('正在处理');
  });
  it('accepts nested and SDK-flat events, but rejects forged, group and unknown callbacks',()=>{
    const task=cardTaskId('synthetic','draft'),f=cardFrame(task,'confirm');
    expect(validWecomTrigger(config,click(task,'confirm'))).toBe(true);
    const flat=structuredClone(f);flat.body.event={eventtype:'template_card_event',...flat.body.event.template_card_event};
    expect(normalizeWecomCardEvent(flat,'aib_test').meta.cardAction).toBe('confirm');
    const implicit=structuredClone(f);delete implicit.body.chattype;
    expect(normalizeWecomCardEvent(implicit,'aib_test')).not.toBeNull();
    for(const mutate of [
      x=>x.body.aibotid='other',x=>x.body.from.userid='',x=>x.body.chattype='group',x=>x.body.event.template_card_event.task_id='unknown',
      x=>x.body.event.template_card_event.event_key='sql',x=>x.cmd='aibot_msg_callback',x=>x.body.event.eventtype='feedback_event',
    ]){const bad=structuredClone(f);mutate(bad);expect(normalizeWecomCardEvent(bad,'aib_test')).toBeNull();}
    const forged=event('确认');forged.meta.cardTaskId=task;forged.meta.cardAction='confirm';expect(validWecomTrigger(config,forged)).toBe(false);
  });
  it('upgrades an old outbox schema without losing queued messages',()=>{
    const path=join(dir,'old'); const old=new LocalStore(path); old.close();
    const db=new DatabaseSync(join(path,'daily-report.sqlite'));
    db.exec('ALTER TABLE outbox DROP COLUMN reply_card');
    db.exec('ALTER TABLE report_cards DROP COLUMN accepted_at');
    db.prepare('INSERT INTO report_cards(task_id,draft_id,source_id) VALUES(?,?,?)').run('old-task','old-draft','old-source');
    db.prepare('INSERT INTO outbox(id,inbox_id,payload,text,grant_key) VALUES(?,?,?,?,?)').run('old','old','{}','existing reply','grant');db.close();
    const upgraded=new LocalStore(path);
    try{
      expect(upgraded.db.prepare('SELECT text,reply_card FROM outbox').get()).toMatchObject({text:'existing reply',reply_card:null});
      expect(upgraded.db.prepare('SELECT draft_id,accepted_at FROM report_cards').get()).toMatchObject({draft_id:'old-draft',accepted_at:null});
    }finally{upgraded.close();}
  });
});

describe('WeCom card transport and callback deadline',()=>{
  const createChannel=options=>new WecomChannel({config:config.wecom,credentials:{},receive:vi.fn(async()=> 'stored'),tick:vi.fn(async()=>{}),Client:FakeClient,...options});
  it('delivers a separate card to the requesting user, completing the stream with text fallback on rejection',async()=>{
    const channel=createChannel();channel.start();
    const task=cardTaskId('x','y'),template=reportCard(task,{state:'pending',week_start:'2026-12-07',week_end:'2026-12-13'});
    await channel.send(event(),'完整预览','reply',{template,fallbackText:'完整预览 确认 ABCDEF123456'});
    expect(channel.client.sendMessage).toHaveBeenCalledWith(employee.wecomUserId,{msgtype:'template_card',template_card:template});
    expect(channel.client.replyStream.mock.calls.map(c=>c[3])).toEqual([false,true]);
    channel.client.sendMessage.mockRejectedValueOnce({errcode:40058,errmsg:'sensitive upstream detail'});
    await channel.send(event(),'完整预览','reply',{template,fallbackText:'完整预览 确认 ABCDEF123456'});
    expect(channel.client.replyStream.mock.calls.at(-1)[2]).toContain('确认 ABCDEF123456');
    expect(channel.client.replyStream.mock.calls.at(-1)[3]).toBe(true);
    expect(channel.cardDelivery).toMatchObject({mode:'standalone',accepted:1,fallbacks:1,lastError:40058});
    expect(JSON.stringify(channel.cardDelivery)).not.toContain('sensitive');
    expect(channel.client.replyStreamWithCard).not.toHaveBeenCalled();await channel.stop();
  });
  it('serializes cards as standalone sends after the full preview, never as combined stream messages',async()=>{
    // Capture the official SDK serialization without opening a socket or sending messages.
    class WireClient extends SDK.WSClient {
      packets=[];
      constructor(options){super(options);this.wsManager.sendReply=async(reqId,body,cmd)=>{this.packets.push({reqId,body,cmd});return {errcode:0};};}
      connect(){this.emit('authenticated');}
      disconnect(){}
    }
    const channel=createChannel({Client:WireClient,receive:t=>service.receive(t),tick:()=>service.tick()});
    service.send=(...args)=>channel.send(...args);service.chat=async()=> '你好';channel.start();
    try {
      await channel.handle(frame('本周完成登录开发，下周准备联调','newdraft'));
      await channel.handle(frame('查看草稿','reload'));
      await channel.handle(frame('你好','privatechat'));
      const group=frame('你好','groupchat');Object.assign(group.body,{chattype:'group',chatid:'groupA'});
      await channel.handle(group);
      for(const id of ['newdraft','reload','privatechat','groupchat']){
        const packets=channel.client.packets.filter(p=>p.reqId===`req_${id}`).map(p=>p.body);
        const isDraft=['newdraft','reload'].includes(id);
        expect(packets).toHaveLength(isDraft?3:id==='groupchat'?1:2);
        expect(new Set(packets.map(p=>p.msgtype))).toEqual(new Set(['stream']));
        expect(new Set(packets.map(p=>p.stream.id)).size).toBe(1);
        expect(packets.map(p=>p.stream.finish)).toEqual(isDraft?[false,false,true]:id==='groupchat'?[true]:[false,true]);
        expect(packets.every(p=>!p.template_card)).toBe(true);
      }
      const all=channel.client.packets,cards=all.filter(p=>p.cmd==='aibot_send_msg');
      expect(cards).toHaveLength(2);
      for(const card of cards){
        expect(card.body.chatid).toBe(employee.wecomUserId);
        expect(card.body.msgtype).toBe('template_card');
        expect(card.body.template_card.button_list.map(b=>b.key)).toEqual(['confirm','edit','cancel']);
        expect(all[all.indexOf(card)-1].body.stream.content).toContain('本周工作');
      }
      expect(channel.cardDelivery).toMatchObject({accepted:2,fallbacks:0,lastError:null});
      expect(repository.confirm).not.toHaveBeenCalled();
    }finally{await channel.stop();}
  });
  it('retains the accepted-card receipt across restart if stream completion failed, without sending a duplicate card',async()=>{
    await deliver(event());const reply=sent.at(-1);
    const options={cardJournal:{accepted:task=>local.cardAccepted(task),markAccepted:task=>local.markCardAccepted(task)}};
    const first=createChannel(options);first.start();
    first.client.replyStream.mockResolvedValueOnce({}).mockRejectedValueOnce(new Error('disconnected'));
    await expect(first.send(reply.t,reply.text,'reply',reply.card)).rejects.toThrow('WECOM_REPLY_FAILED');
    expect(first.client.sendMessage).toHaveBeenCalledTimes(1);await first.stop();
    local.close();local=new LocalStore(dir);service.local=local;
    const retry=createChannel(options);retry.start();
    try{
      await retry.send(reply.t,reply.text,'reply',reply.card);
      expect(retry.client.sendMessage).not.toHaveBeenCalled();
      expect(retry.client.replyStream.mock.calls.at(-1)[3]).toBe(true);
    }finally{await retry.stop();}
  });
  it('never sends a standalone card for a group or an expired request',async()=>{
    const channel=createChannel();channel.start();const template=reportCard(cardTaskId('x','y'),{state:'pending'});
    const expired=event();expired.meta.receivedAt=new Date(Date.now()-301000).toISOString();
    try{
      await expect(channel.send(groupEvent(),'preview','id',{template})).rejects.toThrow('WECOM_REPLY_FAILED');
      await expect(channel.send(expired,'preview','id',{template})).rejects.toThrow('WECOM_REPLY_EXPIRED');
      expect(channel.client.sendMessage).not.toHaveBeenCalled();
    }finally{await channel.stop();}
  });
  it('updates the clicked card for only the event sender and does not send a new chat message',async()=>{
    const task=cardTaskId('x','y'),t=click(task,'confirm');const template=reportCard(task,{state:'confirmed',week_start:'2026-12-07',week_end:'2026-12-13'});
    const channel=createChannel({cardStatus:()=>template,tick:async()=>channel.send(t,'已提交','reply',{template})});channel.start();
    await channel.handle(cardFrame(task,'confirm'));
    expect(channel.client.updateTemplateCard).toHaveBeenCalledTimes(1);
    expect(channel.client.updateTemplateCard.mock.calls[0][2]).toEqual([employee.wecomUserId]);
    expect(channel.client.replyStream).not.toHaveBeenCalled();await channel.stop();
  });
  it('acknowledges slow processing within the event deadline, without claiming database success',async()=>{
    vi.useFakeTimers();let release;const wait=new Promise(resolve=>{release=resolve});
    const task=cardTaskId('slow','draft'),t=click(task,'confirm');
    const channel=createChannel({tick:()=>wait,cardStatus:()=>reportCard(task,{state:'pending',week_start:'2026-12-07',week_end:'2026-12-13'},'操作正在处理',{waiting:true})});
    channel.start();
    try {
      const work=channel.handle(cardFrame(task,'confirm'));await vi.advanceTimersByTimeAsync(3100);
      expect(channel.client.updateTemplateCard).toHaveBeenCalledTimes(1);
      expect(channel.client.updateTemplateCard.mock.calls[0][1].main_title.title).toBe('周报待确认');
      await channel.send(t,'已提交','reply',{template:reportCard(task,{state:'confirmed',week_start:'2026-12-07',week_end:'2026-12-13'})});
      expect(channel.client.updateTemplateCard).toHaveBeenCalledTimes(1);release();await work;
    }finally{release();await channel.stop();vi.useRealTimers();}
  });
});
