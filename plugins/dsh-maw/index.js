import { isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Store, canonical } from './store.js'
import { acquire, enabledRoots } from './coordination.js'
import { registerCommand, registerSkills } from './host.js'
import { onTurnEnd } from './cleanup.js'

export const inject = ['tools', 'fs', 'skills', 'commands', 'workingDirectory', 'agents']

export function apply(ctx, { roots = [], waitMs = 3000, stateDir } = {}) {
  if (!Array.isArray(roots) || roots.some(root => typeof root !== 'string' || !isAbsolute(root))) {
    throw new Error('MAW: roots must be an array of absolute project directories')
  }
  if (!Number.isSafeInteger(waitMs) || waitMs < 1 || waitMs > 60000) throw new Error('MAW: invalid waitMs')
  const store = new Store(stateDir)
  const shutdown = new AbortController()
  const active = new Map()
  const drain = onTurnEnd(ctx, store)
  let drained = false
  ctx.effect(() => async () => {
    shutdown.abort(new Error('MAW: edit queue unloaded'))
    await drain()
    drained = true
    if (!active.size) store.close()
  })
  registerSkills(ctx.skills)
  const fixed = roots.map(canonical)
  registerCommand(ctx, store, fixed)
  let configKey, projects
  function directories() {
    const paths = [...new Set([...fixed, ...enabledRoots(store)])].sort((a, b) => b.length - a.length)
    const key = JSON.stringify(paths)
    if (key !== configKey) {
      configKey = key
      projects = Promise.all(paths.map(async root => ({ root, target: await ctx.fs.resolve(root) })))
    }
    return projects
  }

  ctx.on('tools/execute', async (exec, next) => {
    if (exec.name !== 'edit' && exec.name !== 'write') return next()
    const call = { owner: String(exec.agent?.id ?? randomUUID()) }
    active.set(exec.token, call)
    try {
      return await next()
    } finally {
      active.delete(exec.token)
      clearInterval(call.timer)
      try { call.ticket?.release() } finally {
        if (drained && !active.size) store.close()
      }
    }
  })

  // The stock tool resolves sandbox policy, cwd and aliases before this event.
  // Keep its version guard intact until the provider's atomic publication.
  async function onIntent(target, actor, next) {
    const call = active.get(actor?.token)
    if (!call) return next()
    const project = (await directories()).find(p => ctx.fs.contains(p.target, target))
    if (!project) return next()
    if (call.ticket) throw new Error('MAW: second mutation in one dispatch')
    const signal = AbortSignal.any([actor.signal, shutdown.signal])
    const path = ctx.fs.processPath(target)
    const ticket = acquire(store, project.root, call.owner, [`path:${path}`], 'tool', waitMs, signal)
    const [turn, policy] = await Promise.allSettled([ticket, Promise.resolve().then(next)])
    if (turn.status === 'rejected') throw signal.reason ?? turn.reason
    call.ticket = turn.value
    signal.throwIfAborted()
    if (policy.status === 'rejected') throw policy.reason
    call.timer = setInterval(() => {
      try { store.lease(project.root, call.owner, 'heartbeat', call.ticket.id, 'tool') }
      catch (error) { ctx.logger.warn('MAW heartbeat: %s', error.message) }
    }, 300000).unref()
    const guard = policy.value
    if (!call.ticket.waited) return guard
    const info = await ctx.fs.stat(target, signal)
    const valid = guard?.kind === 'createIfAbsent'
      ? info === undefined
      : info?.type === 'file' && typeof guard?.version === 'string' && guard.version === info.version
    if (!valid) throw new Error('MAW: file changed or version unavailable. Re-read before retrying.')
    return guard
  }
  ctx.on('fs/write-intent', onIntent, { prepend: true })
  ctx.on('fs/edit-intent', onIntent, { prepend: true })
}
