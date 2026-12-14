import { setTimeout as delay } from 'node:timers/promises'
import { canonical } from './store.js'
import { finish, scaffold } from './cleanup.js'

export function enabledRoots(store) {
  return store.db.prepare("SELECT root FROM records WHERE kind='enabled' ORDER BY length(root) DESC").all().map(row => row.root)
}

export function setEnabled(store, root, value) {
  if (value) store.put(root, 'enabled', 'project', { id: 'project' })
  else store.db.prepare("DELETE FROM records WHERE kind='enabled' AND root=?").run(root)
  return { root, enabled: value }
}

export function board(store, root, owner) {
  const { leases, records } = store.snapshot(root)
  const rows = leases.map(item => [item.stale ? 'stale?' : item.status, item.owner, item.resources.map(r => r.key).join(', ')])
  for (const item of records) {
    if (item.kind === 'enabled' || ['done', 'retired'].includes(item.status)) continue
    if (item.kind === 'finish') {
      if (owner && owner !== item.owner) continue
      const stillOpen = item.retained.filter(entry => leases.some(lease => lease.id === entry.id) ||
        records.some(r => r.kind !== 'finish' && r.id === entry.id && !['done', 'retired'].includes(r.status)))
      rows.unshift(['last check', item.checkedAt, `${item.released.length} released · ${stillOpen.length} still open`],
        ...stillOpen.map(entry => ['follow-up', entry.id, entry.reason]))
    } else rows.push([item.status || item.kind, item.target || item.executor || item.owner || item.instanceId, item.summary || item.path || item.root || item.id])
  }
  return { enabled: !!store.get(root, 'enabled', 'project'), rows, active: leases.filter(x => x.status === 'active').length, waiting: leases.filter(x => x.status === 'waiting').length }
}

export function renderBoard(data) {
  const lines = [`MAW ${data.enabled ? 'ON' : 'OFF'}  ·  ${data.active} active  ·  ${data.waiting} waiting`]
  for (const [status, owner, label] of data.rows.slice(0, 24)) lines.push(`${status}  ${owner}  ${String(label).slice(0, 160)}`)
  if (data.rows.length > 24) lines.push(`+${data.rows.length - 24}`)
  return lines.join('\n')
}

// A shared ticket is created once. Retries retain its sequence across processes.
export async function acquire(store, root, owner, resources, kind, waitMs, signal) {
  signal.throwIfAborted()
  const end = performance.now() + waitMs
  let lease = store.request(root, owner, { resources }, kind)
  const waited = lease.status === 'waiting'
  const release = () => store.lease(root, owner, 'release', lease.id, kind)
  try {
    while (lease.status === 'waiting') {
      const remaining = end - performance.now()
      if (remaining <= 0) throw new Error(`MAW: file busy after ${waitMs} ms. Re-read before retrying.`)
      await delay(Math.min(30, remaining), undefined, { signal })
      if (performance.now() >= end) throw new Error(`MAW: file busy after ${waitMs} ms. Re-read before retrying.`)
      lease = store.request(root, owner, lease, kind)
    }
    return { waited, release, id: lease.id }
  } catch (error) { release(); throw error }
}

export async function operate(store, root, owner, action, data = {}) {
  root = canonical(root)
  if (action === 'on' || action === 'off') return setEnabled(store, root, action === 'on')
  if (action === 'status') return store.snapshot(root)
  if (action === 'scaffold') return scaffold(store, root, owner)
  if (action === 'audit' || action === 'finish') return finish(store, root, owner, { cwd: canonical(process.cwd()), cleanup: action === 'finish' })
  const kind = data.scope === 'turn' ? 'turn' : 'task'
  if (action === 'request') return store.request(root, owner, data, kind)
  if (action === 'release' || action === 'heartbeat') return store.lease(root, owner, action, data.id, kind)
  if (action === 'remove-stale') return store.removeStale(root, data.id, data.confirm)
  if (action.startsWith('task.')) return store.task(root, owner, action.slice(5), data)
  if (action.startsWith('unity.')) {
    const { unity } = await import('./unity.js')
    const op = action.slice(6)
    const result = await unity(root, op, data)
    if (!result.ok) return result
    if (op === 'register') store.put(root, 'editor', result.instance.instanceId, result.instance)
    if (op === 'select' || (op === 'resources' && data.acquire)) {
      result.lease = store.request(root, owner, { id: data.id, resources: result.resources })
    }
    return result
  }
  if (action.startsWith('tree.')) {
    const { worktree } = await import('./worktrees.js')
    const op = action.slice(5)
    const id = data.taskId
    if (!id || typeof id !== 'string') throw new Error('taskId required')
    if (op === 'inspect') return worktree(root, op, data)
    const resources = [`tree:${id}`]
    const registered = store.get(root, 'worktree', id)
    if (registered && ['retire', 'submit', 'merge'].includes(op)) resources.push(`path:${registered.path}`)
    if (op === 'merge') resources.push('git:index', `path:${root}`)
    const ticket = await acquire(store, root, owner, resources, 'integration', 3000, new AbortController().signal)
    try {
      const prior = store.get(root, 'worktree', id)
      if (prior && prior.owner !== owner && !(op === 'merge' && prior.integrator === owner)) throw new Error('Worktree belongs to another executor')
      if (!prior && op !== 'create') throw new Error('Unknown worktree')
      const result = await worktree(root, op, data)
      store.put(root, 'worktree', id, {
        id, owner: prior?.owner ?? owner,
        autoRetire: prior?.autoRetire ?? (op === 'create' && data.autoRetire === true),
        integrator: prior?.integrator ?? (op === 'submit' ? data.integrator ?? owner : undefined),
        path: result.path, status: result.status, commit: result.commit, base: result.base,
      })
      return result
    } finally { ticket.release() }
  }
  throw new Error(`Unknown MAW action: ${action}`)
}
