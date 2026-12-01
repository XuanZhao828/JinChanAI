/** Durable Feishu reminders, bound to the requesting person and original chat. */
import { z } from 'zod'
import { key, type ChannelRef, type OutboundMessage, type Trigger } from '../core/index.ts'
import { checkedImText, wordCount } from '../infra/text.ts'
import { KV } from '../kv.ts'
import { allowedSender } from '../policy.ts'
import type { SourceRegistry } from '../sources/registry.ts'
import type { Outbox } from './outbox.ts'
import type { Store } from './store.ts'

const Time = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/, 'Use HH:mm, Beijing time')
export const ReminderTimingSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('after'), seconds: z.number().int().min(1).max(366 * 86400) }).strict(),
  z.object({ kind: z.literal('at'), at: z.iso.datetime({ offset: true }) }).strict(),
  z.object({ kind: z.literal('daily'), time: Time }).strict(),
  z.object({ kind: z.literal('weekly'), time: Time, weekdays: z.array(z.number().int().min(1).max(7)).min(1).max(7) }).strict(),
])
type Timing = z.infer<typeof ReminderTimingSchema>
export type ReminderRule = Exclude<Timing, { kind: 'after' }>
export const ReminderCreateSchema = z.object({
  trigger_id: z.string().min(1),
  text: z.string().trim().min(1).max(160).refine(text => wordCount(text) <= 40, 'Use at most 40 words'),
  timing: ReminderTimingSchema,
}).strict()
export interface FeishuReminder {
  id: string
  triggerId: string
  ownerId: string
  channel: ChannelRef
  text: string
  rule: ReminderRule
  nextAt: string
  createdAt: string
  status: 'active' | 'completed' | 'cancelled'
  lastMessageId?: string
  lastOccurrenceAt?: string
}
interface ReminderHost {
  store: Pick<Store, 'get' | 'set' | 'keys' | 'atomic' | 'triggers' | 'settings'>
  sources: Pick<SourceRegistry, 'channelAllowed' | 'instance'>
  outbox: Pick<Outbox, 'send' | 'withdraw' | 'status'>
  paused(): boolean
}
const ZONE = 'Asia/Shanghai'
const OFFSET = 8 * 3600_000
const DAY = 86400_000
const localTime = (iso: string): string => new Date(iso).toLocaleString('zh-CN', {
  timeZone: ZONE, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
})

/** Next strictly future occurrence. This deployment's wall-clock rules use Beijing time (UTC+8). */
export function nextReminderAt(rule: ReminderRule, after: number): string {
  if (rule.kind === 'at') return new Date(rule.at).toISOString()
  const local = new Date(after + OFFSET)
  const [hour, minute] = rule.time.split(':').map(Number) as [number, number]
  const start = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(), hour, minute) - OFFSET
  for (let day = 0; day <= 7; day++) {
    const target = start + day * DAY
    const weekday = new Date(target + OFFSET).getUTCDay() || 7
    if (target > after && (rule.kind === 'daily' || rule.weekdays.includes(weekday))) return new Date(target).toISOString()
  }
  throw new Error('No next reminder occurrence')
}
const ruleLabel = (rule: ReminderRule): string => rule.kind === 'at' ? '一次性'
  : rule.kind === 'daily' ? `每天 ${rule.time}` : `每周${rule.weekdays.map(day => '一二三四五六日'[day - 1]).join('、')} ${rule.time}`

/**
 * Persists chat-bound reminders and queues each due occurrence atomically with its next target.
 * Runtime's existing two-second pass drives delivery through the durable Outbox; no model turn is needed at the deadline.
 * Missed recurring occurrences coalesce into one reminder, and a pending send prevents a backlog of duplicates.
 */
export class FeishuReminders {
  constructor(private readonly host: ReminderHost, private readonly now = () => Date.now()) {}

  /** Only explicit requests from currently allowed humans in listened Feishu chats may manage reminders. */
  private request(triggerId: string): Trigger & { channel: ChannelRef } {
    const trigger = this.host.store.triggers.get(triggerId)
    if (!trigger || trigger.source !== 'feishu' || trigger.actor.source !== 'feishu' || !trigger.human || !trigger.addressed
      || !allowedSender(this.host.store.settings(), trigger.actor) || trigger.channel?.source !== 'feishu'
      || !/^oc_[a-zA-Z0-9]+$/.test(trigger.channel.address.chatId ?? '') || !trigger.channel.address.messageId
      || !this.host.sources.channelAllowed(trigger.channel)) {
      throw new Error('提醒只能由当前允许的飞书用户，在接收的群中 @ 机器人或私聊机器人设置。')
    }
    return trigger as Trigger & { channel: ChannelRef }
  }
  private all(): FeishuReminder[] {
    return this.host.store.keys(KV.feishuReminders.tasks).flatMap(name => {
      const value = this.host.store.get(name)
      return value ? [value] : []
    })
  }
  private owned(reminder: FeishuReminder, trigger: Trigger & { channel: ChannelRef }): boolean {
    return reminder.ownerId === trigger.actor.id && reminder.channel.address.chatId === trigger.channel.address.chatId
  }
  private waiting(reminder: FeishuReminder): boolean {
    return reminder.status === 'active' || (reminder.status === 'completed' && !!reminder.lastMessageId
      && this.host.outbox.status(reminder.lastMessageId) === 'pending')
  }
  private view(reminder: FeishuReminder) {
    return { id: reminder.id, text: reminder.text, status: reminder.status, timing: reminder.rule, time_zone: ZONE,
      next_at: reminder.status === 'active' ? reminder.nextAt : null,
      next_at_local: reminder.status === 'active' ? localTime(reminder.nextAt) : null,
      last_delivery: reminder.lastMessageId ? this.host.outbox.status(reminder.lastMessageId) ?? null : null }
  }
  private confirm(trigger: Trigger & { channel: ChannelRef }, action: string, text: string): string {
    const id = key('feishu-reminder-confirm', trigger.id, action)
    this.host.outbox.send({ id, channel: trigger.channel, text: checkedImText(text), kind: 'notice' })
    return id
  }
  create(input: z.infer<typeof ReminderCreateSchema>) {
    const { trigger_id, text, timing } = ReminderCreateSchema.parse(input)
    const trigger = this.request(trigger_id)
    const id = key('feishu-reminder', trigger.id)
    return this.host.store.atomic(() => {
      const existing = this.host.store.get(KV.feishuReminders.tasks(id))
      // A transport/model retry of the same request never changes its first saved reminder or re-arms a cancelled one.
      if (existing) return { reminder: this.view(existing), reused: true, confirmation_id: key('feishu-reminder-confirm', trigger.id, 'create') }
      if (this.all().filter(row => this.owned(row, trigger) && this.waiting(row)).length >= 20) {
        throw new Error('这个会话里最多保留 20 条进行中的提醒，请先取消不需要的提醒。')
      }
      const now = this.now()
      const rule: ReminderRule = timing.kind === 'after' ? { kind: 'at', at: new Date(now + timing.seconds * 1000).toISOString() }
        : timing.kind === 'weekly' ? { ...timing, weekdays: [...new Set(timing.weekdays)].sort((a, b) => a - b) } : timing
      const nextAt = nextReminderAt(rule, now)
      if (!Number.isFinite(Date.parse(nextAt)) || Date.parse(nextAt) <= now) throw new Error('提醒时间已经过去，请提供未来的时间。')
      const reminder: FeishuReminder = { id, triggerId: trigger.id, ownerId: trigger.actor.id, channel: trigger.channel,
        text, rule, nextAt, createdAt: new Date(now).toISOString(), status: 'active' }
      this.host.store.set(KV.feishuReminders.tasks(id), reminder)
      const confirmation = this.confirm(trigger, 'create', `已设置提醒：${text}\n${ruleLabel(rule)}；下次：${localTime(nextAt)}（北京时间）。\n到时会发到当前会话。编号：${id.slice(0, 8)}`)
      return { reminder: this.view(reminder), reused: false, confirmation_id: confirmation }
    })
  }
  list(triggerId: string, notify = true) {
    const trigger = this.request(triggerId)
    const rows = this.all().filter(row => this.owned(row, trigger) && this.waiting(row)).sort((a, b) => a.nextAt.localeCompare(b.nextAt))
    // Keep the human-facing list within the IM limit; the model receives complete records to resolve a cancellation by name.
    const text = rows.length ? `你在当前会话有 ${rows.length} 条提醒（北京时间）：\n` + rows.slice(0, 5)
      .map(row => `${row.id.slice(0, 8)} · ${Array.from(row.text).slice(0, 12).join('')}${row.text.length > 12 ? '…' : ''} · ${localTime(row.nextAt)}`).join('\n')
      + (rows.length > 5 ? '\n这里只显示最近 5 条，可按提醒内容取消。' : '') : '你在当前会话没有进行中的提醒。'
    return { reminders: rows.map(row => this.view(row)),
      ...notify ? { confirmation_id: this.confirm(trigger, 'list', text) } : {} }
  }
  cancel(triggerId: string, reminderId: string) {
    const trigger = this.request(triggerId)
    return this.host.store.atomic(() => {
      const matches = this.all().filter(row => this.owned(row, trigger) && (row.id === reminderId || (reminderId.length === 8 && row.id.startsWith(reminderId))))
      if (matches.length !== 1) throw new Error('未找到你在当前会话里的这条提醒，请先查询提醒列表。')
      const reminder = matches[0]!
      if (reminder.lastMessageId) this.host.outbox.withdraw(reminder.lastMessageId)
      this.host.store.set(KV.feishuReminders.tasks(reminder.id), { ...reminder, status: 'cancelled' })
      const confirmation = this.confirm(trigger, `cancel:${reminder.id}`, `已取消提醒：${reminder.text}。`)
      return { id: reminder.id, cancelled: true, confirmation_id: confirmation }
    })
  }
  /** Rechecks the task and sender at delivery time, including when an earlier queued send is retried. */
  messageAllowed(message: OutboundMessage): boolean {
    const id = message.channel.address.reminderId
    if (!id) return true
    const row = this.host.store.get(KV.feishuReminders.tasks(id))
    return !!row && row.status !== 'cancelled' && row.lastMessageId === message.id
      && row.channel.address.chatId === message.channel.address.chatId
      && !!allowedSender(this.host.store.settings(), { source: 'feishu', id: row.ownerId })
  }
  /** Run from the normal orchestration pass; SQLite and the Outbox share the occurrence transaction. */
  tick(): void {
    if (this.host.paused() || !this.host.sources.instance('feishu')?.enabled) return
    const now = this.now()
    for (const row of this.all()) {
      if (row.status !== 'active') continue
      if (!allowedSender(this.host.store.settings(), { source: 'feishu', id: row.ownerId }) || !this.host.sources.channelAllowed(row.channel)) {
        this.host.store.atomic(() => {
          if (row.lastMessageId) this.host.outbox.withdraw(row.lastMessageId)
          this.host.store.set(KV.feishuReminders.tasks(row.id), { ...row, status: 'cancelled' })
        })
        continue
      }
      if (Date.parse(row.nextAt) > now || (row.lastMessageId && this.host.outbox.status(row.lastMessageId) === 'pending')) continue
      this.host.store.atomic(() => {
        const id = key('feishu-reminder-due', row.id, row.nextAt)
        const delayed = now - Date.parse(row.nextAt) > 60_000 ? `\n原定 ${localTime(row.nextAt)}，现补发。` : ''
        const message: OutboundMessage = { id, kind: 'notice', text: checkedImText(`⏰ 提醒：${row.text}${delayed}`),
          channel: { source: 'feishu', thread: row.channel.thread,
            address: { chatId: row.channel.address.chatId!, reminderId: row.id,
              ...row.channel.address.direct === 'true' ? { direct: 'true' } : {} } } }
        this.host.outbox.send(message)
        this.host.store.set(KV.feishuReminders.tasks(row.id), { ...row,
          status: row.rule.kind === 'at' ? 'completed' : 'active',
          nextAt: row.rule.kind === 'at' ? row.nextAt : nextReminderAt(row.rule, now),
          lastMessageId: id, lastOccurrenceAt: row.nextAt })
      })
    }
  }
}
