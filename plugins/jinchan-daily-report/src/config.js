import { readFileSync, statSync } from 'node:fs';
import { join, resolve, isAbsolute } from 'node:path';
import { homedir } from 'node:os';
import { reportRoles, canSubmitReport, canManageReports } from './roles.js';

export function loadConfig(path = process.env.JINCHAN_DAILY_REPORT_CONFIG || join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'jinchan-daily-report.json')) {
  if (statSync(path).mode & 0o077) throw new Error('Daily report config must be private (chmod 600)');
  return validateConfig(JSON.parse(readFileSync(path, 'utf8')));
}
export function validateConfig(c) {
  if (!c.enabled || !/^cli_[a-z0-9]+$/i.test(c.appId) || !Number.isFinite(Date.parse(c.enabledAt))) throw new Error('Invalid daily report activation');
  if (!Array.isArray(c.participants) || !c.participants.length) throw new Error('Missing participants');
  const ids = new Set(); const names = new Set(); const wecomIds = new Set();
  for (const p of c.participants) {
    if (!/^ou_[a-z0-9]+$/i.test(p.feishuOpenId) || !p.name || !reportRoles.includes(p.role) || ids.has(p.feishuOpenId) || names.has(p.name)) throw new Error('Invalid or ambiguous report identity');
    ids.add(p.feishuOpenId); names.add(p.name);
    if (p.wecomUserId !== undefined) {
      if (typeof p.wecomUserId !== 'string' || !p.wecomUserId || p.wecomUserId.length > 512
        || /[\u0000-\u001f\u007f]/.test(p.wecomUserId) || wecomIds.has(p.wecomUserId)) throw new Error('Invalid or ambiguous WeCom identity');
      wecomIds.add(p.wecomUserId);
    }
  }
  for (const p of c.participants) {
    if (canManageReports(p) && (!Array.isArray(p.queryScopeFeishuOpenIds) || p.queryScopeFeishuOpenIds.some(id => !c.participants.some(x => x.feishuOpenId === id && canSubmitReport(x))))) throw new Error('Invalid manager scope');
  }
  if (!c.model?.provider || !c.model?.model || !c.database?.host || !c.database?.user || !c.database?.password || !c.database?.database) throw new Error('Missing model/database configuration');
  if (!c.database.caFile && c.database.allowUnverifiedCertificate !== true) throw new Error('Configure database CA or explicitly allow its unverified certificate');
  if (!Array.isArray(c.groupChatIds) || c.groupChatIds.some(id => !/^oc_[a-z0-9]+$/i.test(id))) throw new Error('Invalid pilot chats');
  if (c.speech && (typeof c.speech.enabled !== 'boolean' || !['feishu', 'local'].includes(c.speech.provider))) throw new Error('Invalid speech configuration');
  if (c.speech?.enabled && c.speech.provider === 'local'
    && (typeof c.speech.modelDir !== 'string' || !isAbsolute(c.speech.modelDir))) throw new Error('Local speech modelDir must be an absolute path');
  if (c.wecom && (typeof c.wecom.enabled !== 'boolean' || c.wecom.enabled && (
    typeof c.wecom.botId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(c.wecom.botId)
    || !Number.isFinite(Date.parse(c.wecom.enabledAt))
    || typeof c.wecom.credentialsFile !== 'string' || !isAbsolute(c.wecom.credentialsFile)))) throw new Error('Invalid WeCom configuration');
  return { ...c, stateDir: resolve(c.stateDir), timeZone: 'Asia/Shanghai' };
}
