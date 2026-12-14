// The dispatch-ticket file: one ticket per outstanding dispatch.
//
// This is `peerstore.js` with a different document, and it keeps the same three
// rules, for the same reasons:
//
//   1. READS NEVER WRITE. No mkdir, no prune, no repair. A read happens on every
//      `list_sessions` call and on every `agent/status` event.
//   2. AN UNREADABLE FILE MEANS "NO TICKET", not "already answered". The caller
//      gets a kind it can tell apart and treats everything except `ok`/`recovered`
//      as an empty table — which means no receipt, never a duplicated one.
//   3. WRITES ARE ATOMIC. Temp file beside the target, renamed over it.
//
// Why a file at all, when the listener lives in this process: a ticket must
// outlive a restart, or the receipt for a slow task dies with the process that
// was watching it, and `list_sessions` has to answer `done` from current facts
// rather than from whatever this process happens to remember.
//
// Only `node:` built-ins are allowed here.
import fs from 'node:fs'
import path from 'node:path'
import { openTicket, closeTicket, pruneTickets, sanitizeTickets, ticketOf, markDeferred, markUndelivered, DONE, TICKET_LIMIT } from './receipts.js'
import { stateDir } from './peerstore.js'

/** Upper bound on how many tickets the file may describe. */
export const FILE_LIMIT = TICKET_LIMIT

/** The ticket file and its recovery copy, beside the peer file. */
export function receiptFile(env = process.env) {
  const file = path.join(stateDir(env), 'receipts.json')
  return { file, backup: `${file}.bak` }
}

/** Read outcomes. Mirrors peerstore on purpose: the same caller code reads both. */
export const OK = 'ok'
export const ABSENT = 'absent'
export const CORRUPT = 'corrupt'
export const RECOVERED = 'recovered'

/** Is this parsed document the shape we wrote? */
export function validateDocument(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return 'not an object'
  if (value.v !== 1) return `unsupported version ${JSON.stringify(value.v)}`
  if (value.tickets === null || typeof value.tickets !== 'object' || Array.isArray(value.tickets)) {
    return '"tickets" must be an object'
  }
  return null
}

function readOne(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error !== null && typeof error === 'object' && error.code === 'ENOENT') return { kind: ABSENT }
    return { kind: CORRUPT, detail: `unreadable: ${String(error?.message ?? error)}` }
  }
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { kind: CORRUPT, detail: `not json: ${String(error?.message ?? error)}` }
  }
  const problem = validateDocument(parsed)
  if (problem !== null) return { kind: CORRUPT, detail: `invalid shape: ${problem}` }
  return { kind: OK, tickets: sanitizeTickets(parsed.tickets) }
}

/**
 * Read the ticket table. PURELY READ-ONLY.
 * @returns {{kind: string, tickets: object, detail?: string, source?: string}}
 */
export function readTickets(env = process.env) {
  const { file, backup } = receiptFile(env)
  const primary = readOne(file)
  if (primary.kind === OK) return { ...primary, source: file }
  if (primary.kind === ABSENT) {
    const secondary = readOne(backup)
    if (secondary.kind === OK) {
      return { kind: RECOVERED, tickets: secondary.tickets, source: backup, detail: 'primary absent, backup used' }
    }
    return { kind: ABSENT, tickets: {} }
  }
  const secondary = readOne(backup)
  if (secondary.kind === OK) {
    return { kind: RECOVERED, tickets: secondary.tickets, source: backup, detail: primary.detail }
  }
  return { kind: CORRUPT, tickets: {}, detail: primary.detail }
}

/** Write the table atomically: bytes to a sibling temp file, then rename over it. */
export function writeTickets(tickets, env = process.env) {
  const { file, backup } = receiptFile(env)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const document = { v: 1, tickets }
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`
  fs.writeFileSync(tmp, `${JSON.stringify(document, null, 2)}\n`, 'utf8')
  if (fs.existsSync(file)) {
    try {
      fs.copyFileSync(file, backup)
    } catch {
      /* the previous bytes are a convenience, not a precondition */
    }
  }
  try {
    fs.renameSync(tmp, file)
  } catch (error) {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* best effort */
    }
    throw error
  }
}

/**
 * Record one dispatch: read, open the ticket, prune, write.
 * @returns {{dropped: number, tickets: object}}
 */
export function recordDispatchTicket({ callerId, targetId, at, name }, env = process.env) {
  if (typeof callerId !== 'string' || callerId === '') throw new Error('recordDispatchTicket needs a caller session id')
  if (typeof targetId !== 'string' || targetId === '') throw new Error('recordDispatchTicket needs a target session id')
  if (callerId === targetId) throw new Error('recordDispatchTicket refuses a self dispatch')
  const current = readTickets(env)
  const opened = openTicket(current.tickets, { callerId, targetId, at, name })
  const { kept, dropped } = pruneTickets(opened, FILE_LIMIT)
  writeTickets(kept, env)
  return { dropped, tickets: kept }
}

/**
 * Mark dispatches as answered by a receipt, read-close-write.
 *
 * `owed` names the dispatch instants the delivered receipt covered; without it
 * the whole row is closed (what a caller with no per-dispatch view means). A
 * receipt born from an older dispatch therefore cannot close a newer one.
 * This never creates a ticket: a `close` for a ticket that is not on disk is a
 * no-op, because inventing one would let a stray event manufacture a `done` row
 * that no dispatch ever opened.
 * @returns {{changed: boolean, tickets: object}}
 */
export function recordReceiptSent({ callerId, targetId, owed, at }, env = process.env) {
  if (typeof callerId !== 'string' || callerId === '') throw new Error('recordReceiptSent needs a caller session id')
  if (typeof targetId !== 'string' || targetId === '') throw new Error('recordReceiptSent needs a target session id')
  const current = readTickets(env)
  const ticket = ticketOf(current.tickets, callerId, targetId)
  if (ticket === undefined) return { changed: false, tickets: current.tickets }
  if (ticket.status === DONE && (ticket.owed ?? []).length === 0) {
    return { changed: false, tickets: current.tickets }
  }
  const closed = closeTicket(current.tickets, callerId, targetId, at ?? Date.now(), owed)
  writeTickets(closed, env)
  return { changed: true, tickets: closed }
}

/**
 * Record that a batch carrying these receipts is sitting in the deferred queue —
 * handed over, NOT yet read. The ticket stays open on purpose: only the caller's
 * own log proves a receipt arrived.
 * @returns {{changed: boolean, tickets: object}}
 */
export function recordReceiptDeferred({ callerId, targetId, at }, env = process.env) {
  if (typeof callerId !== 'string' || callerId === '') throw new Error('recordReceiptDeferred needs a caller session id')
  if (typeof targetId !== 'string' || targetId === '') throw new Error('recordReceiptDeferred needs a target session id')
  const current = readTickets(env)
  const marked = markDeferred(current.tickets, callerId, targetId, at ?? Date.now())
  if (marked[`${callerId}|${targetId}`] === undefined) return { changed: false, tickets: current.tickets }
  writeTickets(marked, env)
  return { changed: true, tickets: marked }
}

/**
 * Record that a receipt was refused on purpose (`archived`), so the reason
 * outlives this process instead of only existing in a log line.
 * @returns {{changed: boolean, tickets: object}}
 */
export function recordReceiptUndelivered({ callerId, targetId, reason }, env = process.env) {
  if (typeof callerId !== 'string' || callerId === '') throw new Error('recordReceiptUndelivered needs a caller session id')
  if (typeof targetId !== 'string' || targetId === '') throw new Error('recordReceiptUndelivered needs a target session id')
  const current = readTickets(env)
  const marked = markUndelivered(current.tickets, callerId, targetId, reason)
  if (marked[`${callerId}|${targetId}`] === undefined) return { changed: false, tickets: current.tickets }
  writeTickets(marked, env)
  return { changed: true, tickets: marked }
}

/**
 * Forget `deferredAt` marks left by a previous process.
 *
 * The deferred queue is memory only, so a mark that survives a restart describes
 * a batch that no longer exists; keeping it would mute that dispatch's receipt
 * forever. Called once from `apply`, and only writes when something is marked.
 * @returns {{cleared: number}}
 */
export function clearDeferredMarks(env = process.env) {
  const current = readTickets(env)
  const marked = Object.keys(current.tickets).filter((key) => current.tickets[key]?.deferredAt !== undefined)
  if (marked.length === 0) return { cleared: 0 }
  const tickets = { ...current.tickets }
  for (const key of marked) {
    const row = { ...tickets[key] }
    delete row.deferredAt
    tickets[key] = row
  }
  writeTickets(tickets, env)
  return { cleared: marked.length }
}

/** The ticket table for read-only consumers (`list_sessions`), or `{}`. */
export function readTicketTable(env = process.env) {
  const result = readTickets(env)
  return result.kind === OK || result.kind === RECOVERED ? result.tickets : {}
}
