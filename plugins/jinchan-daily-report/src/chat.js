import { randomUUID } from 'node:crypto';

/** Route business requests before general conversation; the chat model has no database or tool access. */
export function isReportRequest(text) {
  return /日报|周报|干了什么|做了什么|干了啥|做了啥|本周工作|下周工作|下周计划/.test(text)
    || /^(确认|取消|提交)(?:\s|$)|^(重试语音|重试|重新整理|绑定测试|我的身份|查看草稿|显示草稿)$|^修改\s*[:：]/.test(text);
}
export function isWorkMaterial(text) {
  return /^(?:周报|提交周报)\s*[:：]?/.test(text)
    || /^(?:我)?(?:完成|修复|开发|处理|整理|跟进|参加|拜访|对接|沟通)/.test(text)
    || /(?:这周|本周|上周|下周|周[一二三四五六日天]|今天|昨天|昨日|前天|\d{4}-\d{2}-\d{2})/.test(text)
      && /完成|做了|修复|开发|处理|整理|跟进|参加|拜访|对接|沟通|开会|联调|测试|交付|去|签署|签订|调整|准备|计划|安装|编写|接待|收集/.test(text);
}
/** Group material that must stay in the private weekly-report flow rather than general chat. */
export const isPrivateReportRequest = text => isReportRequest(text) || isWorkMaterial(text);
export function createChatter(llm, route, lifetime, platform = '企业微信') {
  return async (text, history, group) => {
    const signal = AbortSignal.any([lifetime, AbortSignal.timeout(90000)]);
    const call = await llm.prepareCall({ ...route, maxTokens: 1800 }, signal);
    const system = `你是金蝉AI助手。用自然、简洁的中文与用户聊天，提供解释、写作、分析和建议。当前是${platform}${group ? '群聊' : '私聊'}。\n`
      + '你只能使用当前问题和所提供的普通聊天历史。你没有数据库、通讯录、文件或联网工具，不能执行操作，也不要声称已执行。'
      + '员工周报由独立业务流程按账号权限处理；你看不到任何员工的工作记录，不能编造。需要查询真实周报时，提示私聊机器人使用“查询我的周报”或“查询姓名的周报”。'
      + '回答一般问题时直接回答，不要把普通聊天改写成周报，不要输出JSON草稿，不要附加无关的周报操作说明。';
    const userMessage = text => ({ id: randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] });
    // Harness history requires identified messages and assistant source metadata even for plain text.
    // The local journal stores text only, so replay it on this route without native reasoning/replay state.
    const messages = [...history.flatMap(turn => [
      userMessage(turn.input),
      { id: randomUUID(), role: 'assistant', source: { kind: 'model', provider: call.config.provider, model: call.config.model },
        content: [{ type: 'text', text: turn.output }] },
    ]), userMessage(text)];
    let output = ''; let finished = false;
    for await (const chunk of call.stream({ ...call.config, signal, system, messages, tools: [] })) {
      if (chunk.type === 'text-delta') output += chunk.text;
      if (output.length > 6500) throw new Error('CHAT_OUTPUT_TOO_LONG');
      if (chunk.type === 'finish') {
        if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted') {
          const error = new Error(chunk.reason.failure?.message || 'CHAT_UNAVAILABLE');
          error.code = chunk.reason.failure?.code || 'CHAT_UNAVAILABLE';
          throw error;
        }
        finished = chunk.reason.kind === 'stop';
      }
    }
    if (!finished || !output.trim()) throw new Error('CHAT_UNAVAILABLE');
    return output.trim();
  };
}
