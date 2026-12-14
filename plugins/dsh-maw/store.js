import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { randomUUID } from 'node:crypto'

export const staleMs = 15 * 60_000
export const stateDir = () => process.env.MAW_STATE_DIR || join(homedir(), '.maw', 'coordination')
export function canonical(value) {
  let path = resolve(value)
  const tail = []
  for (;;) {
    try {
      const full = join(realpathSync.native(path), ...tail)
      return process.platform === 'win32' ? full.toLowerCase() : full
    } catch (error) {
      if (error.code !== 'ENOENT' || dirname(path) === path) throw error
      tail.unshift(basename(path))
      path = dirname(path)
    }
  }
}

function text(value, name, max = 256) {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /[\x00-\x1f]/.test(value)) throw new Error(`Invalid ${name}`)
  return value
}

export function normalize(root, resources) {
  if (!Array.isArray(resources) || !resources.length || resources.length > 512) throw new Error('Expected 1–512 resources')
  return resources.map(item => {
    const { key, mode = 'write' } = typeof item === 'string' ? { key: item } : item
    text(key, 'resource', 8192)
    if (!['read', 'write', 'exclusive'].includes(mode) || !/^[\w-]+:.+/.test(key)) throw new Error('Invalid resource or mode')
    if (key.startsWith('path:')) return { key: `path:${canonical(resolve(root, key.slice(5)))}`, mode }
    return { key: key.toLowerCase(), mode }
  })
}

function overlaps(a, b, sameRoot) {
  if (a.mode === 'read' && b.mode === 'read') return false
  if (sameRoot && (a.key === 'pipeline:buildpublishrun' || b.key === 'pipeline:buildpublishrun')) return true
  if (a.key.startsWith('path:') && b.key.startsWith('path:')) {
    const prefix = s => s.endsWith(sep) ? s : s + sep
    return a.key === b.key || a.key.startsWith(prefix(b.key)) || b.key.startsWith(prefix(a.key))
  }
  return a.key === b.key && (sameRoot || /^(unity|machine|runtime):/.test(a.key))
}

function conflict(a, b) {
  return a.resources.some(left => b.resources.some(right => overlaps(left, right, a.root === b.root)))
}

function decode(row) { return { ...row, resources: JSON.parse(row.resources), stale: Date.now() - row.beat > staleMs } }

export class Store {
  constructor(dir = stateDir()) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    this.dir = realpathSync.native(dir)
    this.db = new DatabaseSync(join(dir, 'maw-v1.sqlite'))
    this.db.exec(`PRAGMA busy_timeout=150; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      CREATE TABLE IF NOT EXISTS leases(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE, root TEXT, owner TEXT, resources TEXT, status TEXT, beat INTEGER, kind TEXT);
      CREATE TABLE IF NOT EXISTS records(root TEXT, kind TEXT, id TEXT, body TEXT, PRIMARY KEY(root,kind,id));`)
  }
  close() { this.db.close() }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      this.db.exec('COMMIT')
      return result
    } catch (err) { this.db.exec('ROLLBACK'); throw err }
  }
  request(root, owner, input, kind = 'task') {
    text(owner, 'owner')
    const resources = normalize(root, input.resources)
    return this.transaction(() => {
      const rows = this.db.prepare('SELECT * FROM leases ORDER BY seq').all().map(decode)
      const existing = input.id && rows.find(row => row.id === input.id)
      if (input.id && (!existing || existing.owner !== owner || existing.root !== root || existing.kind !== kind)) throw new Error('Lease missing or owned by another actor')
      if (existing && JSON.stringify(existing.resources) !== JSON.stringify(resources)) throw new Error('Retry must preserve resources')
      const id = existing?.id ?? randomUUID()
      const candidate = { id, root, owner, resources, kind }
      // An edit inside the actor's already-held write scope must be able to
      // finish even when a later applicant is waiting for that scope.
      const parent = kind === 'tool' && rows.find(row => ['turn', 'task'].includes(row.kind) && row.status === 'active' && row.owner === owner && row.root === root &&
        resources.every(item => row.resources.some(r => r.mode !== 'read' && (r.key === item.key ||
          (r.key.startsWith('path:') && item.key.startsWith(r.key.endsWith(sep) ? r.key : r.key + sep))))))
      const blockers = rows.filter(row => row.id !== id && row !== parent &&
        (row.status === 'active' || (!parent && (!existing || row.seq < existing.seq))) && conflict(candidate, row))
      const status = existing?.status === 'active' || !blockers.length ? 'active' : 'waiting'
      const beat = Date.now()
      if (existing) this.db.prepare('UPDATE leases SET status=?,beat=? WHERE id=?').run(status, beat, id)
      else this.db.prepare('INSERT INTO leases(id,root,owner,resources,status,beat,kind) VALUES(?,?,?,?,?,?,?)')
        .run(id, root, owner, JSON.stringify(resources), status, beat, kind)
      return { ...candidate, status, beat, blockers: blockers.map(({ id, owner, stale }) => ({ id, owner, stale })) }
    })
  }
  lease(root, owner, action, id, kind = 'task') {
    const sql = action === 'release' ? 'DELETE FROM leases' : 'UPDATE leases SET beat=?'
    const args = action === 'release' ? [] : [Date.now()]
    const { changes } = this.db.prepare(`${sql} WHERE root=? AND id=? AND owner=? AND kind=?`).run(...args, root, id, owner, kind)
    if (!changes) throw new Error('Lease missing or owned by another actor')
    return { id, action }
  }
  removeStale(root, id, confirmed) {
    if (confirmed !== id || !id) throw new Error('Confirm the stopped lease by repeating its id')
    const { changes } = this.db.prepare('DELETE FROM leases WHERE root=? AND id=? AND beat<?').run(root, id, Date.now() - staleMs)
    if (!changes) throw new Error('Lease missing or heartbeat still current')
    return { id, removed: true }
  }
  get(root, kind, id) {
    const row = this.db.prepare('SELECT body FROM records WHERE root=? AND kind=? AND id=?').get(root, kind, id)
    return row && JSON.parse(row.body)
  }
  put(root, kind, id, value) {
    this.db.prepare('INSERT OR REPLACE INTO records VALUES(?,?,?,?)').run(root, kind, id, JSON.stringify(value))
    return value
  }
  snapshot(root) {
    const leases = this.db.prepare('SELECT * FROM leases WHERE root=? ORDER BY seq').all(root).map(decode)
    const records = this.db.prepare('SELECT kind,body FROM records WHERE root=? ORDER BY rowid').all(root)
    return { root, leases, records: records.map(({ kind, body }) => ({ ...JSON.parse(body), kind })) }
  }
  task(root, owner, action, data) {
    text(owner, 'owner')
    const id = text(data.taskId, 'taskId')
    return this.transaction(() => {
      const prior = this.get(root, 'task', id)
      if (action === 'open') {
        if (prior) throw new Error('Task already exists')
        return this.put(root, 'task', id, { id, owner, executor: owner, summary: text(data.summary, 'summary', 1024), criteria: text(data.criteria, 'criteria', 2048), status: 'running', revision: 1 })
      }
      if (!prior || prior.revision !== data.revision) throw new Error('Task missing or revision changed. Refresh status.')
      const task = { ...prior, revision: prior.revision + 1 }
      if (action === 'offer' && task.owner === owner && task.executor === owner && task.status === 'running') {
        task.target = text(data.target, 'target')
        if (task.target === owner) throw new Error('Cannot delegate to self')
        task.status = 'offered'
      } else if (['accept', 'reject'].includes(action) && task.status === 'offered' && task.target === owner) {
        if (action === 'accept') task.executor = owner
        delete task.target
        task.status = 'running'
      } else if (action === 'withdraw' && task.status === 'offered' && task.owner === owner) {
        delete task.target
        task.status = 'running'
      } else if (action === 'deliver' && task.executor === owner && task.status === 'running') {
        task.evidence = text(data.evidence, 'evidence', 4096)
        task.status = 'review'
      } else if (['return','approve'].includes(action) && task.owner === owner && task.status === 'review') {
        task.review = text(data.review, 'review', 2048)
        task.status = action === 'return' ? 'running' : 'done'
      } else throw new Error('Transition refused for this actor or state')
      return this.put(root, 'task', id, task)
    })
  }
}
