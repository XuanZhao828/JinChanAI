import { createHash } from 'node:crypto';

export const cardTaskId = (triggerId, draftId) => 'jcw_' + createHash('sha256').update(JSON.stringify([triggerId, draftId])).digest('hex');
export const isReportCardTask = value => typeof value === 'string' && /^jcw_[a-f0-9]{64}$/.test(value);
export const cardActions = ['confirm', 'edit', 'cancel', 'status'];
const button = (text, key, style = 1) => ({ text, key, style });
export function reportCard(taskId, draft, message, { waiting = false } = {}) {
  const state = draft?.state;
  const terminal = ['confirmed', 'cancelled', 'superseded'].includes(state) || !draft;
  const title = !draft ? '无法操作这份周报' : state === 'confirmed' ? '周报已提交'
    : state === 'cancelled' ? '已放弃这份周报' : state === 'superseded' ? '请使用新版草稿'
    : state === 'editing' ? '请发送修改内容' : '周报待确认';
  const desc = message || (state === 'editing' ? '直接发送文字或语音说明修改，整理后会生成新的确认卡片。'
    : state === 'confirmed' ? '已保存，可查询本周或最近的周报。'
    : state === 'cancelled' ? '没有新增周报记录。'
    : state === 'superseded' ? '这份草稿已被更新，不能再提交。'
    : '请核对上方完整草稿，再选择操作。');
  return {
    // Keep updates in the same interaction-card type; terminal states expose only
    // a read-only status action and never retain a confirm/cancel action.
    card_type: 'button_interaction',
    source: { desc: '金蝉AI · 周报' },
    main_title: { title, desc: draft ? `${draft.week_start} 至 ${draft.week_end}` : '' },
    sub_title_text: desc.slice(0, 112), task_id: taskId,
    button_list: terminal ? [button('查看状态', 'status')]
      : state === 'editing'
      ? [button('放弃', 'cancel', 2), button('查看状态', 'status')]
      : waiting ? [button('查看状态', 'status')] : [button('确认提交', 'confirm', 1), button('修改内容', 'edit', 3), button('放弃', 'cancel', 2)],
  };
}
