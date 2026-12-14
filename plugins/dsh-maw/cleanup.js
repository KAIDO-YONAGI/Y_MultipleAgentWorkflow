import { mkdirSync, mkdtempSync, realpathSync, rmdirSync, statSync } from 'node:fs'
import { dirname, join, relative, isAbsolute, sep } from 'node:path'
import { randomUUID } from 'node:crypto'
import { canonical, stateDir } from './store.js'

// Only empty directories created here are eligible. Never accept a caller path.
export function scaffold(store, root, owner) {
  const base = join(store.dir ?? stateDir(), 'scratch')
  mkdirSync(base, { recursive: true, mode: 0o700 })
  const path = mkdtempSync(join(realpathSync.native(base), 'maw-'))
  const stat = statSync(path, { bigint: true })
  const id = randomUUID()
  return store.put(root, 'scaffold', id, { id, owner, path, identity: `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` })
}

function outside(path, cwd) {
  if (!cwd) return false
  const delta = relative(path, cwd)
  return isAbsolute(delta) || delta === '..' || delta.startsWith('..' + sep)
}

function removeEmpty(store, item) {
  const base = realpathSync.native(join(store.dir, 'scratch'))
  if (dirname(item.path) !== base || !/^maw-[a-z0-9]{6}$/i.test(item.path.slice(base.length + 1)) ||
      realpathSync.native(item.path) !== item.path) throw new Error('Scaffold path changed')
  const stat = statSync(item.path, { bigint: true })
  if (!stat.isDirectory() || `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` !== item.identity) throw new Error('Scaffold identity changed')
  rmdirSync(item.path)
}

export function occupiedDirectories(ctx) {
  return ctx.agents.list().map(agent => canonical(ctx.workingDirectory.get(agent.session)))
}

export async function finish(store, root, owner, { cwd, occupied = [], cleanup = false, turn, reason } = {}) {
  const released = [], retained = []
  const { leases, records } = store.snapshot(root)
  for (const lease of leases.filter(row => row.owner === owner)) {
    if (cleanup && lease.kind === 'turn') {
      try { store.lease(root, owner, 'release', lease.id, 'turn'); released.push(lease.id) }
      catch (error) { retained.push({ id: lease.id, reason: error.message }) }
    } else retained.push({ id: lease.id, reason: `${lease.kind} lease ${lease.status}` })
  }
  for (const item of records.filter(r => r.owner === owner && ['scaffold', 'worktree'].includes(r.kind) && r.status !== 'retired')) {
    try {
      if (!cleanup) throw new Error('Registered resource; audit only')
      if (!outside(item.path, cwd) || occupied.some(dir => !outside(item.path, dir))) throw new Error('Directory in use by a session')
      if (item.kind === 'scaffold') {
        const lease = store.request(root, owner, { resources: [`path:${item.path}`] }, 'integration')
        try {
          if (lease.status !== 'active') throw new Error('Scaffold is in use')
          removeEmpty(store, item)
          store.db.prepare("DELETE FROM records WHERE root=? AND kind='scaffold' AND id=?").run(root, item.id)
        } finally { store.lease(root, owner, 'release', lease.id, 'integration') }
      } else {
        if (!item.autoRetire || item.status !== 'merged') throw new Error(`Worktree retained: ${item.status}`)
        const { operate } = await import('./coordination.js')
        await operate(store, root, owner, 'tree.retire', { taskId: item.id })
      }
      released.push(item.id)
    } catch (error) { retained.push({ id: item.id, path: item.path, reason: error.message }) }
  }
  for (const task of records.filter(r => r.kind === 'task' && r.status !== 'done' && [r.owner,r.executor,r.target].includes(owner))) {
    retained.push({ id: task.id, reason: `Task ${task.status}` })
  }
  const result = { id: owner, owner, turn, reason, checkedAt: new Date().toISOString(), released, retained, status: retained.length ? 'retained' : 'clean' }
  if (cleanup) store.put(root, 'finish', owner, result)
  return result
}

export function onTurnEnd(ctx, store) {
  const pending = new Set()
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'turn/end') return
    const owner = String(session.id)
    const roots = store.db.prepare(`SELECT root FROM leases WHERE owner=? UNION SELECT root FROM records
      WHERE kind IN ('task','scaffold','worktree') AND (json_extract(body,'$.owner')=? OR json_extract(body,'$.executor')=? OR json_extract(body,'$.target')=?)
      AND coalesce(json_extract(body,'$.status'),'') NOT IN ('done','retired')`).all(owner, owner, owner, owner)
    if (!roots.length) return
    let cwd, occupied
    try {
      occupied = occupiedDirectories(ctx)
      cwd = canonical(ctx.workingDirectory.get(session))
    } catch (error) {
      // Keep directory cleanup disabled if the Host cannot verify usage.
      ctx.logger.warn('MAW directory check: %s', error.message)
    }
    for (const { root } of roots) {
      const job = finish(store, root, owner, { cleanup: true, cwd, occupied, turn: event.data.turn, reason: event.data.reason })
        .catch(error => ctx.logger.warn('MAW cleanup: %s', error.message))
        .finally(() => pending.delete(job))
      pending.add(job)
    }
  })
  return () => Promise.allSettled([...pending])
}
