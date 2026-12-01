/** Durable reminder timing, ownership, tool routing, and idempotent outbound delivery. */
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { FeishuReminders, nextReminderAt } from '../src/app/feishu-reminders.ts'
import { CliError, Commands } from '../src/infra/commands.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'

let h: Host
const START = Date.parse('2026-11-25T00:00:00Z')
beforeEach(async () => {
  h = await startRuntime()
  vi.useFakeTimers({ toFake: ['Date'], now: START })
  vi.mocked(Commands.prototype.lark).mockClear()
})
afterEach(async () => { vi.useRealTimers(); await h.stop() })
const posts = () => vi.mocked(Commands.prototype.lark).mock.calls.map(([args]) => args).filter(args => args.includes('+messages-send'))
const replies = () => vi.mocked(Commands.prototype.lark).mock.calls.map(([args]) => args).filter(args => args.includes('+messages-reply'))
const request = (id: string, text = '@bot 30 秒后提醒我开会', overrides: Record<string, unknown> = {}) => {
  const trigger = feishu(id, text, overrides)
  h.runtime.store.triggers.save(trigger)
  return trigger
}
const create = (id = '1', text = '开会', seconds = 30) => h.runtime.reminders.create({
  trigger_id: request(id).id, text, timing: { kind: 'after', seconds },
})
async function advance(ms: number) {
  vi.setSystemTime(START + ms)
  await h.runtime.pump()
  await h.runtime.sendReplies()
}

it('registers reminder tools on the main Session and sends a new chat message exactly once when due', async () => {
  const trigger = request('1')
  const result = await h.runTool(h.runtime.masterId, 'feishu_reminder_create', {
    trigger_id: trigger.id, text: '开会', timing: { kind: 'after', seconds: 30 },
  }) as { reminder: { id: string }; error?: string }
  expect(result.error).toBeUndefined()
  expect(replies()).toHaveLength(1)
  expect(replies()[0]).toEqual(expect.arrayContaining(['--message-id', 'om_1']))
  expect(posts()).toHaveLength(0)
  await advance(29_999)
  expect(posts()).toHaveLength(0)
  await advance(30_000)
  expect(posts()).toHaveLength(1)
  expect(posts()[0]).toEqual(['im', '+messages-send', '--chat-id', 'oc_team', '--text', '⏰ 提醒：开会', '--idempotency-key', expect.any(String)])
  await advance(60_000)
  expect(posts()).toHaveLength(1)
  expect(h.runtime.store.get(KV.feishuReminders.tasks(result.reminder.id))?.status).toBe('completed')
  expect(h.runtime.store.tickets.list()).toHaveLength(0)
})

it('reuses a creation request without moving its deadline, duplicating confirmation, or rearming after cancellation', async () => {
  const first = create()
  await h.runtime.sendReplies()
  vi.setSystemTime(START + 5000)
  const repeated = create('1', 'a different text', 120)
  expect(repeated).toMatchObject({ reused: true, reminder: first.reminder })
  await h.runtime.sendReplies()
  expect(replies()).toHaveLength(1)
  h.runtime.reminders.cancel(request('2', '@bot 取消开会提醒').id, first.reminder.id)
  expect(create().reminder.status).toBe('cancelled')
  await advance(600_000)
  expect(posts()).toHaveLength(0)
})

it('computes daily and weekly boundaries in Beijing time regardless of the host timezone', () => {
  expect(nextReminderAt({ kind: 'daily', time: '09:00' }, START)).toBe('2026-11-25T01:00:00.000Z')
  expect(nextReminderAt({ kind: 'daily', time: '08:00' }, START)).toBe('2026-11-26T00:00:00.000Z')
  expect(nextReminderAt({ kind: 'weekly', time: '09:00', weekdays: [1] }, START)).toBe('2026-11-30T01:00:00.000Z')
  expect(nextReminderAt({ kind: 'weekly', time: '08:00', weekdays: [3] }, START)).toBe('2026-12-02T00:00:00.000Z')
  expect(nextReminderAt({ kind: 'weekly', time: '23:30', weekdays: [7] }, Date.parse('2026-11-29T15:40:00Z')))
    .toBe('2026-12-06T15:30:00.000Z')
})

it('restores saved tasks and coalesces several missed daily reminders into a single catch-up', async () => {
  const created = h.runtime.reminders.create({ trigger_id: request('1').id, text: '查看待办', timing: { kind: 'daily', time: '09:00' } })
  await h.runtime.sendReplies()
  // A fresh service instance has no in-memory timer or task state to restore.
  const restored = new FeishuReminders({ store: h.runtime.store, sources: h.runtime.sources, outbox: h.runtime.outbox, paused: () => false })
  vi.setSystemTime(Date.parse('2026-11-28T02:00:00Z'))
  restored.tick()
  await h.runtime.sendReplies()
  restored.tick()
  await h.runtime.sendReplies()
  expect(posts()).toHaveLength(1)
  expect(posts()[0]?.join(' ')).toContain('现补发')
  expect(h.runtime.store.get(KV.feishuReminders.tasks(created.reminder.id))?.nextAt).toBe('2026-11-29T01:00:00.000Z')
})

it('holds paused reminders and retries failed sends with the same idempotency key', async () => {
  create()
  await h.runtime.sendReplies()
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), paused: true })
  await advance(60_000)
  expect(posts()).toHaveLength(0)
  h.runtime.store.saveSettings({ ...h.runtime.store.settings(), paused: false })
  vi.mocked(Commands.prototype.lark).mockImplementation(async args => {
    if (args.includes('+messages-send')) throw new CliError('Temporary network failure')
    return {}
  })
  await advance(60_000)
  expect(posts()).toHaveLength(1)
  const firstId = posts()[0]?.at(-1)
  vi.mocked(Commands.prototype.lark).mockResolvedValue({})
  await advance(66_000)
  expect(posts()).toHaveLength(2)
  expect(posts()[1]?.at(-1)).toBe(firstId)
  await advance(80_000)
  expect(posts()).toHaveLength(2)
})

it('cancels a due but unsent occurrence and checks authorization again on a queued send', async () => {
  const first = create()
  await h.runtime.sendReplies()
  vi.setSystemTime(START + 30_000)
  h.runtime.reminders.tick()
  h.runtime.reminders.cancel(request('2', '@bot 取消开会提醒').id, first.reminder.id.slice(0, 8))
  await h.runtime.sendReplies()
  expect(posts()).toHaveLength(0)
  create('3')
  await h.runtime.sendReplies()
  vi.setSystemTime(START + 60_000)
  h.runtime.reminders.tick()
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: { ...settings.policy.sources, feishu: { allowed: [] } } } })
  await h.runtime.sendReplies()
  expect(posts()).toHaveLength(0)
})

it('refuses bots, unaddressed discussion, unlisted people, and cross-person or cross-chat cancellation', () => {
  const created = create()
  for (const [id, overrides] of [
    ['2', { sender_type: 'bot', sender_id: 'ou_otherbot' }],
    ['3', { mentions: [] }], ['4', { sender_id: 'ou_stranger' }], ['5', { chat_id: 'oc_other' }],
  ] as const) {
    expect(() => h.runtime.reminders.create({ trigger_id: request(id, '提醒我', overrides).id, text: 'x', timing: { kind: 'after', seconds: 10 } })).toThrow()
  }
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, policy: { ...settings.policy, sources: { ...settings.policy.sources, feishu: { allowed: [{ id: 'ou_alice' }, { id: 'ou_bob' }] } } } })
  const bob = request('6', '@bot 取消开会提醒', { sender_id: 'ou_bob' })
  expect(h.runtime.reminders.list(bob.id, false).reminders).toEqual([])
  expect(() => h.runtime.reminders.cancel(bob.id, created.reminder.id)).toThrow('未找到')
  const dm = request('7', '取消开会提醒', { chat_type: 'p2p', chat_id: 'oc_dm' })
  expect(h.runtime.reminders.list(dm.id, false).reminders).toEqual([])
  expect(() => h.runtime.reminders.cancel(dm.id, created.reminder.id)).toThrow('未找到')
})

it('keeps direct-message reminders in the original private chat', async () => {
  const trigger = request('1', '提醒我开会', { chat_type: 'p2p', chat_id: 'oc_private', mentions: [] })
  h.runtime.reminders.create({ trigger_id: trigger.id, text: '开会', timing: { kind: 'after', seconds: 1 } })
  await h.runtime.sendReplies()
  await advance(1000)
  expect(posts()[0]).toEqual(expect.arrayContaining(['--chat-id', 'oc_private']))
})

it('rejects invalid or past times without writing a reminder or sending a confirmation', async () => {
  const trigger = request('1')
  for (const timing of [
    { kind: 'at', at: '2026-11-24T09:00:00+08:00' }, { kind: 'at', at: '2026-11-26T09:00:00' },
    { kind: 'daily', time: '25:99' }, { kind: 'weekly', time: '09:00', weekdays: [] }, { kind: 'after', seconds: -1 },
  ]) {
    // Structurally invalid inputs reject in the shared registrar; valid but past times return a tool error.
    await h.runTool(h.runtime.masterId, 'feishu_reminder_create', { trigger_id: trigger.id, text: '开会', timing })
      .then(result => { expect(result).toMatchObject({ error: expect.any(String) }) }, error => { expect(error).toBeInstanceOf(z.ZodError) })
  }
  expect(h.runtime.store.keys(KV.feishuReminders.tasks)).toEqual([])
  expect(replies()).toHaveLength(0)
})

it('lists an unsent one-shot so its owner can still find and cancel it', async () => {
  const first = create()
  await h.runtime.sendReplies()
  vi.mocked(Commands.prototype.lark).mockRejectedValue(new CliError('Temporary outage'))
  await advance(30_000)
  expect(h.runtime.reminders.list(request('2', '@bot 查询提醒').id, false).reminders)
    .toEqual([expect.objectContaining({ id: first.reminder.id, last_delivery: 'pending' })])
})

it('bounds active tasks and keeps a long reminder list within the transport limit', async () => {
  for (let n = 1; n <= 20; n++) create(String(n), '检查项目文档然后同步最新进展')
  expect(() => create('21')).toThrow('20')
  const listed = h.runtime.reminders.list(request('22', '@bot 查询提醒').id)
  expect(listed.reminders).toHaveLength(20)
  await h.runtime.sendReplies()
  expect(replies()).toHaveLength(21)
})

it('lists reminders and cancels by the returned identifier without posting an internal lookup', async () => {
  const first = create()
  await h.runtime.sendReplies()
  const query = request('2', '@bot 有哪些提醒')
  expect(await h.runTool(h.runtime.masterId, 'feishu_reminder_list', { trigger_id: query.id, notify: true }))
    .toMatchObject({ reminders: [{ id: first.reminder.id }] })
  expect(replies()).toHaveLength(2)
  const cancel = request('3', '@bot 取消开会提醒')
  await h.runTool(h.runtime.masterId, 'feishu_reminder_list', { trigger_id: cancel.id, notify: false })
  expect(replies()).toHaveLength(2)
  expect(await h.runTool(h.runtime.masterId, 'feishu_reminder_cancel', { trigger_id: cancel.id, reminder_id: first.reminder.id }))
    .toMatchObject({ cancelled: true })
  expect(replies()).toHaveLength(3)
  await advance(100_000)
  expect(posts()).toHaveLength(0)
})
