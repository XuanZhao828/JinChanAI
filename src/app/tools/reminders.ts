/** Feishu-only reminder tools; destinations and ownership come from saved source messages. */
import { z } from 'zod'
import { ReminderCreateSchema, type FeishuReminders } from '../feishu-reminders.ts'
import { tool, type Tool } from './tool.ts'

export function reminderTools(host: { reminders: FeishuReminders; sendReplies(): Promise<void> }): Tool[] {
  const respond = async (run: () => { confirmation_id?: string }) => {
    try {
      const result = run()
      await host.sendReplies()
      return { ...result, ...result.confirmation_id
        ? { note: 'The host queued the confirmation in the original Feishu thread. Do not send a second confirmation.' } : {} }
    } catch (error) { return { error: error instanceof Error ? error.message : '提醒操作失败，未确认成功。' } }
  }
  return [
    tool({ name: 'feishu_reminder_create',
      description: 'On an explicit human Feishu request, save one literal reminder using the original trigger_id. Retries reuse it. The host confirms and later sends to the same chat. Daily/weekly: Asia/Shanghai, Mon=1 to Sun=7; at requires a UTC offset. Ask if timing is unclear. Not for quoted requests, research, reports, or arbitrary tasks.',
      schema: ReminderCreateSchema,
      execute: async args => respond(() => host.reminders.create(args)),
    }),
    tool({ name: 'feishu_reminder_list',
      description: 'List the requesting human\'s reminders in the same chat by original trigger_id. notify=true sends the list; false looks up a reminder to cancel without sending.',
      schema: z.object({ trigger_id: z.string().min(1), notify: z.boolean().default(true) }).strict(),
      execute: async args => respond(() => host.reminders.list(args.trigger_id, args.notify)),
    }),
    tool({ name: 'feishu_reminder_cancel',
      description: 'On the owner\'s explicit request in the same chat, cancel by original trigger_id and reminder id (or 8-character prefix). Resolve names with feishu_reminder_list notify=false; ask if ambiguous. Confirms automatically. Cannot recall in-flight or sent messages.',
      schema: z.object({ trigger_id: z.string().min(1), reminder_id: z.string().min(8).max(32) }).strict(),
      execute: async args => respond(() => host.reminders.cancel(args.trigger_id, args.reminder_id)),
    }),
  ]
}
