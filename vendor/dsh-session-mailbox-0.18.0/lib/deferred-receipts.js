// Conservative checks against the installed loop artifact, not its version.
export function supportsDeferredReceipts(code) {
  return /["']agent\/pre-step["'],\s*\{\s*messages:\s*claimed,/.test(code)
    && /const step = phase\.step \+ 1;/.test(code)
    && /this\.session\.append\(["']user\/message["'], message, \{ surfaceOp: ["']append["'] \}\);[\s\S]{0,500}const request = this\.buildRequest\(/.test(code)
}

/**
 * Hold receipts in memory until the caller's next human-driven first step.
 *
 * `onConsumed(session, message)` is called for each receipt the host actually
 * appended to the caller's log. THAT is the only proof a receipt arrived: handing
 * a message to this queue proves nothing, and a ticket closed at handoff time
 * cannot tell the two apart afterwards.
 */
export function installDeferredReceipts(ctx, { onConsumed } = {}) {
  // Key by session identity so reopening within the same plugin lifetime
  // does not strand a batch on an old Session object.
  const queues = new Map()
  const isUser = (message) => message?.source?.kind === 'user'
  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const pending = step === 1 && Array.isArray(messages) && messages.some(isUser)
      ? queues.get(String(agent.session.id)) : undefined
    const decision = await next()
    if (!pending?.length || signal.aborted || decision.kind !== 'enter'
      || !decision.messages.some(isUser)) return decision
    const present = new Set(decision.messages.map((m) => m.id))
    return { ...decision, messages: [...pending.filter((m) => !present.has(m.id)), ...decision.messages] }
  })
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'user/message' || event.data.source?.kind !== 'session-receipt') return
    const id = String(session.id)
    const pending = queues.get(id)
    if (!pending) return
    const remaining = pending.filter((m) => m.id !== event.data.id)
    if (remaining.length) queues.set(id, remaining)
    else queues.delete(id)
    // Reported after the queue is settled: a consumer that throws must not keep
    // the same receipt queued for a second delivery.
    try {
      onConsumed?.(session, event.data)
    } catch {
      /* bookkeeping must never disturb the session that emitted */
    }
  })
  return (session, message) => {
    const id = String(session.id)
    queues.set(id, [...(queues.get(id) ?? []), message])
  }
}
