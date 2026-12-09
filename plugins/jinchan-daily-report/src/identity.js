import { validWecomTrigger } from './wecom-protocol.js';
import { canSubmitReport, readableEmployeeIds } from './roles.js';
/** Only trusted event metadata determines the actor. Names in message text never authenticate anyone. */
export function actorFor(config, trigger, appId) {
  if (appId === config.appId && validWecomTrigger(config, trigger)) {
    return config.participants.find(p => p.wecomUserId === trigger.actor.id);
  }
  if (appId !== config.appId || trigger.source !== 'feishu' || trigger.actor?.source !== 'feishu' || trigger.human !== true) return undefined;
  return config.participants.find(p => p.feishuOpenId === trigger.actor.id);
}
export function readableEmployees(config, actor) {
  const allowed = readableEmployeeIds(actor);
  return config.participants.filter(p => canSubmitReport(p) && allowed.includes(p.feishuOpenId));
}
