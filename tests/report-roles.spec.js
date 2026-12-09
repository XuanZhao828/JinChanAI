import { describe, it, expect, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalStore } from '../plugins/jinchan-daily-report/src/local-store.js';
import { DailyReportService } from '../plugins/jinchan-daily-report/src/service.js';
import { validateConfig } from '../plugins/jinchan-daily-report/src/config.js';
import { readableEmployees } from '../plugins/jinchan-daily-report/src/identity.js';
import { ReportRepository } from '../plugins/jinchan-daily-report/src/repository.js';
import { normalizeWecomMessage, normalizeWecomCardEvent } from '../plugins/jinchan-daily-report/src/wecom-protocol.js';

const participants = ['甲','乙','丙'].map((name,i)=>({name:`测试${name}`,role:'employee_manager',feishuOpenId:`ou_dual${i}`,wecomUserId:`dual${i}`,
  queryScopeFeishuOpenIds:['ou_dual0','ou_dual1','ou_dual2']}));
const outside = {name:'范围外员工',role:'employee',feishuOpenId:'ou_outside',wecomUserId:'outside'};
const config = {enabled:true,appId:'cli_test',enabledAt:'2026-01-01T00:00:00Z',groupChatIds:[],participants:[...participants,outside],
  stateDir:'/private/example',model:{provider:'test',model:'test'},database:{host:'test',database:'test',user:'test',password:'test',allowUnverifiedCertificate:true},
  wecom:{enabled:true,botId:'aib_test',enabledAt:'2026-01-01T00:00:00Z',credentialsFile:'/private/example.json'}};
const body = JSON.stringify({this_week_work:['完成联调'],next_week_work:['准备验收']});

describe('employee and manager combined permissions',()=>{
  it('validates combined roles as both report authors and scoped query targets',()=>{
    expect(validateConfig(config).participants).toHaveLength(4);
    expect(readableEmployees(config,participants[0])).toEqual(participants);
    const limited={...participants[0],queryScopeFeishuOpenIds:[participants[1].feishuOpenId]};
    expect(readableEmployees(config,limited)).toEqual(participants.slice(0,2));
    expect(readableEmployees(config,outside)).toEqual([outside]);
    expect(()=>validateConfig({...config,participants:[{...participants[0],queryScopeFeishuOpenIds:['ou_unknown']}]})).toThrow('scope');
    expect(()=>validateConfig({...config,participants:[{...participants[0],role:'administrator'}]})).toThrow('identity');
  });
  it.each(['feishu','wecom'])('%s: all three can submit, query self and colleagues, without confirming others or leaking self queries',async channel=>{
    const dir=mkdtempSync(join(tmpdir(),'weekly-dual-')),local=new LocalStore(dir);let seq=0;const replies=[];
    const repository={confirm:vi.fn(async actor=>({employee_id:actor.feishuOpenId,revision:1})),query:vi.fn(async()=>[])};
    const draft=vi.fn(async()=>body),chat=vi.fn(async()=> '普通聊天');
    const service=new DailyReportService({config,local,repository,draft,chat,channel,appId:()=>config.appId,
      transcribe:async t=>t.text,send:async(t,text,id,card)=>replies.push({text,card})});
    const message=(actor,text,voice=false)=>{
      const id=`m${++seq}`;
      if(channel==='wecom')return normalizeWecomMessage({cmd:'aibot_msg_callback',headers:{req_id:id},body:{aibotid:'aib_test',msgid:id,chattype:'single',from:{userid:actor.wecomUserId},msgtype:voice?'voice':'text',[voice?'voice':'text']:{content:text}}},'aib_test');
      return {id:`feishu:om_${id}`,source:'feishu',human:true,actor:{source:'feishu',id:actor.feishuOpenId},addressed:'direct',at:'2026-12-09T04:00:00Z',text,
        meta:{direct:true,chatId:`oc_${actor.wecomUserId}`,messageId:`om_${id}`,messageType:voice?'audio':'text'}};
    };
    const cardEvent=(actor,task,action)=>normalizeWecomCardEvent({cmd:'aibot_event_callback',headers:{req_id:`click${++seq}`},body:{aibotid:'aib_test',msgid:`click${seq}`,chattype:'single',from:{userid:actor.wecomUserId},msgtype:'event',
      event:{eventtype:'template_card_event',template_card_event:{card_type:'button_interaction',task_id:task,event_key:action}}}},'aib_test');
    const deliver=async t=>{await service.receive(t);await service.tick();};
    try{
      for(const actor of participants){
        const t=message(actor,'本周完成联调，下周准备验收',true);await deliver(t);
        const saved=local.latest(actor.feishuOpenId,t.meta.chatId),other=participants.find(p=>p!==actor),task=replies.at(-1).card?.template.task_id;
        expect(saved.state).toBe('pending');expect(repository.query).not.toHaveBeenCalled();
        await deliver(channel==='wecom'?cardEvent(other,task,'confirm'):message(other,`确认 ${saved.code}`));
        expect(repository.confirm).not.toHaveBeenCalled();
        await deliver(channel==='wecom'?cardEvent(actor,task,'confirm'):message(actor,`确认 ${saved.code}`));
        expect(repository.confirm).toHaveBeenCalledTimes(1);expect(repository.confirm.mock.calls[0][0]).toBe(actor);
        expect(local.draftByCode(saved.code).state).toBe('confirmed');repository.confirm.mockClear();
        for(const text of ['查询我的最近周报','最近的周报']){
          await deliver(message(actor,text));expect(repository.query.mock.calls.at(-1)[1]).toEqual([actor]);
        }
        await deliver(message(actor,`${other.name}最近的周报`));expect(repository.query.mock.calls.at(-1)[1]).toEqual([other]);
        // Explicit query form routes to reports, including "我" in the request.
        await deliver(message(actor,'查询我有权限的全部员工最近的周报'));
        expect(repository.query.mock.calls.at(-1)[1]).toEqual(participants);
        const calls=repository.query.mock.calls.length;await deliver(message(actor,`查询${outside.name}最近的周报`));
        expect(repository.query).toHaveBeenCalledTimes(calls);expect(replies.at(-1).text).toContain('没有查询');repository.query.mockClear();
        if(channel==='wecom'){
          await deliver(message(actor,'我的身份'));expect(replies.at(-1).text).toContain('员工、负责人');
          await deliver(message(actor,'本周完成测试，下周验收'));const editTask=replies.at(-1).card.template.task_id;
          await deliver(cardEvent(actor,editTask,'edit'));
          await deliver(message(actor,'改为下周一验收',true));
          expect(replies.at(-1).card.template.button_list.map(b=>b.key)).toContain('confirm');
          await deliver(cardEvent(actor,replies.at(-1).card.template.task_id,'cancel'));
          expect(local.latest(actor.feishuOpenId,t.meta.chatId).state).toBe('cancelled');
        }
      }
      expect(draft).toHaveBeenCalled();
      if(channel==='wecom'){await deliver(message(participants[0],'你好'));expect(replies.at(-1).text).toBe('普通聊天');}
    }finally{await service.stop();local.close();rmSync(dir,{recursive:true,force:true});}
  });
  it('enforces scope and report ownership in the repository even when bypassing the service',async()=>{
    const pool={getConnection:vi.fn()},repo=new ReportRepository(pool,'cli_test'),actor=participants[0];
    await expect(repo.confirm(actor,{actor:participants[1].feishuOpenId},{})).rejects.toThrow('FORBIDDEN');
    await expect(repo.query(actor,[outside],{},'event')).rejects.toThrow('FORBIDDEN');
    await expect(repo.query(outside,[actor],{},'event')).rejects.toThrow('FORBIDDEN');
    expect(pool.getConnection).not.toHaveBeenCalled();
  });
});
