// Zero-dependency pure logic for dispatch receipts.
//
// A TICKET IS A PROMISE TO NOTICE, NOT A SUBSCRIPTION. `send_session_message`
// queues a message and returns; nothing in the harness tells the sender when the
// target's turn ends, so the sender has no way to learn that the work it handed
// over is done. A ticket records exactly one thing — "I dispatched to X at time T"
// — and the receipt closes it once.
//
// ONE RECEIPT PER TICKET, EVER. A session that runs ten turns is one dispatch, not
// ten events: ten notices would be worse than none. The ticket is `open` until a
// receipt is sent and `done` afterwards, and `done` is terminal until the next
// dispatch to that same target replaces it.
//
// A MESSAGE, NOT AN INSTRUCTION. The receipt tells the dispatcher that the target
// went quiet; it never asks for anything. It must not become a reply, an
// acknowledgement or a read receipt — a notice nobody has to answer cannot start
// a loop.
//
// Only `node:` built-ins are allowed here.

import { PEER_LIMIT, edgeKey, parseEdgeKey } from './peers.js'

/** How many tickets one mailbox keeps before evicting the least recently used. */
export const TICKET_LIMIT = PEER_LIMIT

/**
 * Bound on a notice's one-line account. Mirrors the host's own
 * `CONTEXT_SUMMARY_MAX_CHARS` (dsh-llm/src/message.ts): a `form: 'notice'`
 * source commits its `summary` to the durable log, so the bound is the host's
 * contract, restated here because `lib/` may not import from the host.
 */
export const SUMMARY_LIMIT = 120

/** Bound on the quoted last line of the target's answer. */
export const LINE_LIMIT = 120

/** Ticket states. `open` still owes a receipt; `done` has had one. */
export const OPEN = 'open'
export const DONE = 'done'

/** A usable millisecond instant, or undefined. Anything else is not a time. */
function instant(value) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined
  return Math.round(value)
}

/**
 * The dispatch instants one row still owes a receipt for, oldest first.
 *
 * ONE ROW CAN OWE SEVERAL RECEIPTS. A pair of sessions has one row, but a second
 * dispatch that lands before the first receipt was produced must not erase the
 * first: the caller asked for two things and is owed two notices. `owed` is the
 * list; a row written by an older version has none, and reads as either one
 * outstanding dispatch (`open`) or none (`done`).
 */
export function owedOf(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return []
  if (!Array.isArray(raw.owed)) {
    const at = instant(raw.at)
    return raw.status === DONE || at === undefined ? [] : [at]
  }
  const out = []
  for (const value of raw.owed) {
    const time = instant(value)
    if (time !== undefined && !out.includes(time)) out.push(time)
  }
  return out.sort((a, b) => a - b)
}

/** The key for one dispatcher/target pair. Session ids cannot contain `|`. */
export function ticketKey(callerId, targetId) {
  return edgeKey(callerId, targetId)
}

/**
 * Open a ticket for one dispatch, returning a NEW table.
 *
 * A later dispatch to the same target REPLACES the row's timestamp but must NOT
 * erase work the caller is still owed a notice for: the earlier dispatch is
 * appended to `owed`, so going quiet later produces one receipt per outstanding
 * dispatch instead of silently dropping the older one. A dispatch that arrives
 * after the previous receipt really went out starts from an empty slate.
 */
export function openTicket(tickets, { callerId, targetId, at, name }) {
  const next = { ...(tickets ?? {}) }
  const caller = typeof callerId === 'string' ? callerId : String(callerId ?? '')
  const target = typeof targetId === 'string' ? targetId : String(targetId ?? '')
  if (caller === '' || target === '' || caller === target) return next
  const time = instant(at)
  if (time === undefined) return next
  const key = ticketKey(caller, target)
  const prior = next[key]
  const carried = prior?.status === DONE ? [] : owedOf(prior)
  const owed = [...new Set([...carried, time])].sort((a, b) => a - b)
  // A staged batch from an earlier dispatch is still waiting in the deferred
  // queue; its mark must survive this rewrite or the row would claim nothing is
  // outstanding while a message about it sits unread.
  const deferredAt = prior !== null && typeof prior === 'object' ? instant(prior.deferredAt) : undefined
  next[key] = {
    at: time,
    ...(typeof name === 'string' && name !== '' ? { name } : {}),
    status: OPEN,
    owed,
    ...(deferredAt === undefined ? {} : { deferredAt }),
  }
  return next
}

/**
 * One ticket, or undefined. `{callerId, targetId, at, name?, status, owed,
 * deferredAt?, undelivered?}`.
 */
export function ticketOf(tickets, callerId, targetId) {
  const table = tickets !== null && typeof tickets === 'object' ? tickets : {}
  const caller = String(callerId ?? '')
  const target = String(targetId ?? '')
  if (caller === '' || target === '') return undefined
  const raw = table[ticketKey(caller, target)]
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const at = instant(raw.at)
  if (at === undefined) return undefined
  return {
    callerId: caller,
    targetId: target,
    at,
    ...(typeof raw.name === 'string' && raw.name !== '' ? { name: raw.name } : {}),
    status: raw.status === DONE ? DONE : OPEN,
    owed: owedOf(raw),
    ...(instant(raw.doneAt) === undefined ? {} : { doneAt: instant(raw.doneAt) }),
    // Set while a batch carrying these receipts sits in the deferred queue: the
    // receipt EXISTS but the caller has not read it yet. Nothing else may report
    // the same dispatch while this mark stands.
    ...(instant(raw.deferredAt) === undefined ? {} : { deferredAt: instant(raw.deferredAt) }),
    // Why a receipt was refused on purpose (`archived`). A refusal is a fact
    // worth keeping: it is what tells "never sent" apart from "sent and lost".
    ...(typeof raw.undelivered === 'string' && raw.undelivered !== '' ? { undelivered: raw.undelivered } : {}),
  }
}

/**
 * Every OPEN ticket whose target is `targetId`, oldest first.
 *
 * This is the direction the event arrives in: `agent/status` names the agent, and
 * the question is "who is waiting to hear that this one finished".
 */
export function openTicketsFor(tickets, targetId) {
  const table = tickets !== null && typeof tickets === 'object' ? tickets : {}
  const target = String(targetId ?? '')
  if (target === '') return []
  const out = []
  for (const key of Object.keys(table)) {
    const parsed = parseEdgeKey(key)
    if (parsed === undefined || parsed.to !== target) continue
    const ticket = ticketOf(table, parsed.from, parsed.to)
    if (ticket === undefined || ticket.status !== OPEN) continue
    out.push(ticket)
  }
  out.sort((a, b) => (a.at - b.at) || (a.callerId < b.callerId ? -1 : 1))
  return out
}

/**
 * Mark dispatches of one row as answered, returning a NEW table.
 *
 * `settled` names the dispatch instants this receipt actually answered; without
 * it every outstanding dispatch of the row counts as answered (an older caller's
 * whole-ticket close). THIS IS THE POINT OF THE LIST: a receipt born from
 * dispatch #1 must not close dispatch #2's ticket, which `at` alone could not
 * tell apart once the row had been rewritten.
 *
 * Idempotent in the useful direction: a row that owes nothing is left alone, so a
 * second delivery attempt cannot make the same receipt look new. `at` is when the
 * receipt went out — the instant a `done` row ages from.
 */
export function closeTicket(tickets, callerId, targetId, at, settled) {
  const table = { ...(tickets ?? {}) }
  const ticket = ticketOf(tickets, callerId, targetId)
  if (ticket === undefined) return table
  const key = ticketKey(ticket.callerId, ticket.targetId)
  const row = table[key]
  const owed = owedOf(row)
  const done = Array.isArray(settled)
    ? settled.map((value) => instant(value)).filter((value) => value !== undefined)
    : owed
  const remaining = owed.filter((value) => !done.includes(value))
  if (remaining.length === 0 && ticket.status === DONE) return table
  if (remaining.length === 0) {
    table[key] = {
      at: row.at,
      ...(typeof row.name === 'string' && row.name !== '' ? { name: row.name } : {}),
      status: DONE,
      owed: [],
      ...(instant(at) === undefined ? {} : { doneAt: instant(at) }),
    }
    return table
  }
  const next = { ...row, status: OPEN, owed: remaining }
  delete next.doneAt
  // What is left owes a NEW receipt, so the marks that described the batch just
  // consumed must go — otherwise the remaining dispatch could never be reported.
  delete next.deferredAt
  delete next.undelivered
  return { ...table, [key]: next }
}

/**
 * Remember that a batch carrying this row's receipts has been handed to the
 * deferred queue, returning a NEW table.
 *
 * `open` + `deferredAt` means "the receipt exists, the caller has not read it
 * yet". It is deliberately NOT `done`: closing here is what conflated "handed
 * over" with "delivered" and made a lost queue entry invisible.
 */
export function markDeferred(tickets, callerId, targetId, at) {
  const table = { ...(tickets ?? {}) }
  const ticket = ticketOf(tickets, callerId, targetId)
  if (ticket === undefined || ticket.owed.length === 0) return table
  const key = ticketKey(ticket.callerId, ticket.targetId)
  table[key] = {
    ...table[key],
    status: OPEN,
    ...(instant(at) === undefined ? {} : { deferredAt: instant(at) }),
  }
  return table
}

/** Record why a receipt was refused on purpose, returning a NEW table. */
export function markUndelivered(tickets, callerId, targetId, reason) {
  const table = { ...(tickets ?? {}) }
  const ticket = ticketOf(tickets, callerId, targetId)
  if (ticket === undefined || ticket.owed.length === 0) return table
  if (typeof reason !== 'string' || reason === '') return table
  const key = ticketKey(ticket.callerId, ticket.targetId)
  const next = { ...table[key], status: OPEN, undelivered: reason }
  delete next.deferredAt
  return { ...table, [key]: next }
}

/** Has a receipt already been sent for this dispatch? */
export function isDone(tickets, callerId, targetId) {
  const ticket = ticketOf(tickets, callerId, targetId)
  return ticket !== undefined && ticket.status === DONE
}

/**
 * The first line of a text, collapsed and bounded.
 *
 * The caller sees one line of what the target actually said, so a multi-line
 * answer cannot push the notice itself off the screen. Leading blank lines are
 * skipped: the first line of an answer is its first line WITH CONTENT.
 */
export function firstLine(text, limit = LINE_LIMIT) {
  if (typeof text !== 'string') return ''
  const lines = text.split(/\r?\n/)
  let line = ''
  for (const candidate of lines) {
    const collapsed = candidate.replace(/\s+/g, ' ').trim()
    if (collapsed !== '') {
      line = collapsed
      break
    }
  }
  if (line === '') return ''
  const bound = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : LINE_LIMIT
  return line.length <= bound ? line : `${line.slice(0, bound - 1)}…`
}

/**
 * A duration in the coarsest units that still say something.
 * `0` and negative input both read as "不到 1 秒": the receipt describes an
 * interval, and an empty one is still an interval.
 */
export function elapsedText(ms) {
  const value = typeof ms === 'number' && Number.isFinite(ms) ? Math.max(0, ms) : 0
  const seconds = Math.floor(value / 1000)
  if (seconds < 1) return '不到 1 秒'
  if (seconds < 60) return `${seconds} 秒`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) {
    const rest = seconds % 60
    return rest === 0 ? `${minutes} 分` : `${minutes} 分 ${rest} 秒`
  }
  const hours = Math.floor(minutes / 60)
  const restMinutes = minutes % 60
  return restMinutes === 0 ? `${hours} 小时` : `${hours} 小时 ${restMinutes} 分`
}

/**
 * The one-line receipt body.
 *
 * `replied` answers "did the target write back to me since I dispatched", not
 * "did it ever write back": an old reply to an older dispatch says nothing about
 * this one.
 */
export function receiptText({ name, id, elapsedMs, line, replied }) {
  const who = whoLabel(name, id)
  const back = replied === true ? '期间已回信' : '期间未回信'
  const quote = typeof line === 'string' && line !== '' ? `本轮最后一行「${line}」` : '本轮没有文本产出'
  return `回执：${who} 已结束这一轮，用时 ${elapsedText(elapsedMs)}；${back}；${quote}。单向通知，不必回应。`
}

/**
 * How one receipt names its target: `label (id)` when a label is known, the bare
 * id otherwise. Shared by the single form and the batched list, so a session is
 * spelled the same way in both.
 */
function whoLabel(name, id) {
  const label = typeof name === 'string' && name !== '' ? name : undefined
  return label === undefined ? String(id) : `${label} (${String(id)})`
}

/**
 * The body of ONE batched receipt message.
 *
 * One item is not a batch: it keeps today's single-line format verbatim, so a
 * caller who only ever has one dispatch outstanding reads exactly what it read
 * before. Two or more collapse into a list under a header.
 *
 * The closing line stays on every form. A list of finished work reads like a
 * status report somebody might feel obliged to answer, and the one thing a
 * receipt must never do is start a reply loop.
 *
 * @param items - `[{ name?, id, elapsedMs, line, replied }]`, oldest first.
 */
export function receiptBatchText(items) {
  const list = Array.isArray(items) ? items : []
  if (list.length === 0) return ''
  if (list.length === 1) return receiptText(list[0])
  const lines = list.map((item) => {
    const back = item.replied === true ? '期间已回信' : '期间未回信'
    const quote = typeof item.line === 'string' && item.line !== ''
      ? `末行「${item.line}」`
      : '本轮没有文本产出'
    return `- ${whoLabel(item.name, item.id)} · 已结束这一轮 · 用时 ${elapsedText(item.elapsedMs)} · ${quote} · ${back}`
  })
  return [`回执汇总（${list.length} 条）`, '', ...lines, '', '单向通知，不必回应。'].join('\n')
}

/** The `notice` summary: the same account, bounded to the host's limit. */export function receiptSummary(text, limit = SUMMARY_LIMIT) {
  const source = typeof text === 'string' ? text : ''
  const bound = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : SUMMARY_LIMIT
  return source.length <= bound ? source : `${source.slice(0, bound - 1)}…`
}

/**
 * The message source for a receipt.
 *
 * `kind` is the producer's own, which the host's `MessageSourceMap` is explicitly
 * open to ("merge-extensible … there is no shared catch-all `plugin` kind"), and
 * it is what keeps a receipt distinguishable from a human's input (`user`) and
 * from a peer's message (`agent-message`/`relay`) everywhere attribution is read.
 * `form: 'notice'` is the host's own vocabulary for "a one-off account of
 * something that just happened; it supersedes nothing", and it requires exactly
 * the `summary` a receipt carries.
 */
export function receiptSource({ targetId, dispatchedAt, summary }) {
  return {
    kind: 'session-receipt',
    form: 'notice',
    summary: receiptSummary(summary),
    senderSessionId: String(targetId),
    dispatchedAt: instant(dispatchedAt) ?? 0,
  }
}

/** Keep the `limit` most recently dispatched tickets. Write path only. */
export function pruneTickets(tickets, limit = TICKET_LIMIT) {
  const all = tickets !== null && typeof tickets === 'object' ? tickets : {}
  const keys = Object.keys(all)
  if (keys.length <= limit) return { kept: { ...all }, dropped: 0 }
  const ranked = keys
    .map((key) => ({ key, used: instant(all[key]?.at) ?? 0 }))
    .sort((a, b) => (b.used - a.used) || (a.key < b.key ? -1 : 1))
  const kept = {}
  for (const { key } of ranked.slice(0, limit)) kept[key] = all[key]
  return { kept, dropped: keys.length - limit }
}

/** Drop junk tickets individually: one bad row must not cost the rest their ticket. */
export function sanitizeTickets(value) {
  const source = value !== null && typeof value === 'object' ? value : {}
  const out = {}
  for (const [key, raw] of Object.entries(source)) {
    const parsed = parseEdgeKey(key)
    if (parsed === undefined) continue
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
    const at = instant(raw.at)
    if (at === undefined) continue
    const owed = owedOf(raw)
    out[key] = {
      at,
      ...(typeof raw.name === 'string' && raw.name !== '' ? { name: raw.name } : {}),
      status: raw.status === DONE ? DONE : OPEN,
      owed,
      ...(instant(raw.doneAt) === undefined ? {} : { doneAt: instant(raw.doneAt) }),
      ...(instant(raw.deferredAt) === undefined ? {} : { deferredAt: instant(raw.deferredAt) }),
      ...(typeof raw.undelivered === 'string' && raw.undelivered !== '' ? { undelivered: raw.undelivered } : {}),
    }
  }
  return out
}
