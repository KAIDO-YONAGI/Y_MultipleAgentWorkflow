import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { resolve, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { canonical, Store } from '../store.js'
import { operate, acquire, board } from '../coordination.js'
import { apply } from '../index.js'

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'maw-coord-'))
  const root = canonical(dir)
  const store = new Store(dir)
  t.after(() => { store.close(); if (resolve(dir) === dir && dir.startsWith(join(tmpdir(), 'maw-coord-'))) rmSync(dir, { recursive: true, force: true }) })
  const cli = (owner, action, data = {}) => JSON.parse(execFileSync(process.execPath, [fileURLToPath(new URL('../cli.js', import.meta.url)), JSON.stringify({ owner, root, action, ...data })], { env: { ...process.env, MAW_STATE_DIR: dir }, encoding: 'utf8' }))
  return { root, store, cli }
}

test('CLI and Host respect FIFO; holder can finish; unrelated paths pass', async t => {
  const { root, store, cli } = setup(t)
  const a = store.request(root, 'a', { resources: ['path:src'] })
  const b = cli('b', 'request', { resources: ['path:src/foo'] })
  assert.equal(b.status, 'waiting')
  const held = await acquire(store, root, 'a', ['path:src/foo'], 'tool', 50, new AbortController().signal)
  held.release()
  store.lease(root, 'a', 'release', a.id)
  const c = cli('c', 'request', { resources: ['path:src/foo'] })
  assert.equal(c.status, 'waiting')
  assert.equal(cli('d', 'request', { resources: ['path:src2'] }).status, 'active')
  assert.equal(cli('b', 'request', b).status, 'active')
  cli('b', 'release', { id: b.id })
  assert.equal(cli('c', 'request', c).status, 'active')
  assert.equal(board(store, root).waiting, 0)
})

test('cancel, timeout, heartbeat, per-resource read and stale confirmation', async t => {
  const { root, store } = setup(t)
  const resources = [{ key: 'path:a', mode: 'read' }]
  const a = store.request(root, 'a', { resources: [...resources, 'path:b'] })
  assert.equal(store.request(root, 'b', { resources }).status, 'active')
  assert.throws(() => store.lease(root, 'b', 'release', a.id))
  store.lease(root, 'a', 'heartbeat', a.id)
  assert.throws(() => store.removeStale(root, a.id, a.id))
  await assert.rejects(acquire(store, root, 'b', ['path:b'], 'tool', 5, new AbortController().signal), /busy/)
  const cancel = new AbortController()
  const wait = acquire(store, root, 'c', ['path:b'], 'tool', 500, cancel.signal)
  cancel.abort()
  await assert.rejects(wait, { name: 'AbortError' })
  assert.equal(board(store, root).waiting, 0)
  store.db.prepare('UPDATE leases SET beat=0 WHERE id=?').run(a.id)
  assert.equal(store.snapshot(root).leases[0].stale, true)
  assert.throws(() => store.removeStale(root, a.id, 'other'))
  store.removeStale(root, a.id, a.id)
})

test('handoff is revision-checked, reversible and owner-reviewed across processes', t => {
  const { cli } = setup(t)
  const taskId = 'review'
  const open = cli('B','task.open',{taskId,summary:'update',criteria:'verified'})
  assert.equal(open.owner, 'B')
  const send = (owner, action, revision, fields = {}) => cli(owner, `task.${action}`, { taskId, revision, ...fields })
  send('B', 'offer', 1, { target: 'A' })
  assert.throws(() => send('C', 'accept', 2))
  send('A', 'reject', 2)
  send('B', 'offer', 3, { target: 'A' })
  assert.equal(send('A', 'accept', 4).executor, 'A')
  assert.throws(() => send('A', 'accept', 4))
  send('A','deliver',5,{evidence:'tests ok'})
  assert.throws(() => send('A','approve',6,{review:'ok'}))
  assert.equal(send('B','approve',6,{review:'checked'}).status, 'done')
})

test('Unity assets contend with metadata edits and unrelated files pass', async t => {
  const { store, root } = setup(t)
  mkdirSync(join(root, 'Assets'))
  mkdirSync(join(root, 'ProjectSettings'))
  writeFileSync(join(root, 'ProjectSettings/ProjectVersion.txt'), 'm_EditorVersion: 2022.3.62f3\n')
  writeFileSync(join(root, 'Assets/test.prefab'), 'value')
  writeFileSync(join(root, 'Assets/test.prefab.meta'), 'guid: 00000000000000000000000000000001\n')
  const result = await operate(store, root, 'a', 'unity.resources', { paths: ['Assets/test.prefab'], acquire: true })
  assert.equal(result.lease.status, 'active')
  assert.equal(store.request(root,'b',{resources:['path:Assets/test.prefab.meta']}).status, 'waiting')
})

test('cleanup respects ownership, cross-turn leases, nonempty and occupied temporary directories', async t => {
  const { root, store, cli } = setup(t)
  const a = cli('a', 'scaffold'), b = cli('b', 'scaffold'), c = cli('a', 'scaffold')
  writeFileSync(join(a.path, 'mine'), 'safe')
  cli('b', 'request', { resources: ['path:' + c.path] })
  cli('a', 'request', { resources: ['path:shared'] })
  const turn = cli('a', 'request', { resources: ['path:scratch'], scope: 'turn' })
  assert.equal(cli('a', 'audit').released.length, 0)
  const report = cli('a', 'finish')
  assert.deepEqual(report.released, [turn.id])
  assert.equal(report.retained.length, 3)
  assert.equal(readFileSync(join(a.path, 'mine'), 'utf8'), 'safe')
  assert.equal(store.get(root,'scaffold',b.id).owner,'b')
  assert.equal(store.snapshot(root).leases.length,2)
})

test('command reports inherited project and resolves old cleanup notices', async t => {
  const { root, store } = setup(t)
  const { registerCommand } = await import('../host.js')
  const cwd = join(root, 'sub')
  mkdirSync(cwd)
  let handler
  const ctx = { commands: { register(def) { handler = def.handler } }, workingDirectory: { get: () => cwd } }
  registerCommand(ctx, store, [root])
  const run = rawInput => handler({ agent: { id: 'worker', session: {} }, rawInput }).text
  assert.match(run('off'), /MAW ON.*\n.*roots/)
  await operate(store,root,'worker','on')
  registerCommand(ctx, store)
  assert.match(run('status'), /MAW ON/)
  const ticket = store.request(root,'worker',{resources:['path:held']})
  await operate(store,root,'worker','finish')
  assert.match(run('status'), /1 still open/)
  store.lease(root,'worker','release',ticket.id)
  assert.match(run('status'), /0 still open/)
  assert.doesNotMatch(run('status'), /follow-up/)
})

test('reject invalid plugin inputs', () => {
  assert.throws(() => apply({}, { roots: ['relative'] }), /absolute/)
  assert.throws(() => apply({}, { waitMs: 0 }), /waitMs/)
})

test('mailbox upstream release has matching hashes and resolves addresses without dispatch', async () => {
  const root = new URL('../../../vendor/dsh-session-mailbox-0.18.0/', import.meta.url)
  const checks = readFileSync(new URL('SHA256SUMS', root),'utf8').trim().split(/\r?\n/)
  assert.equal(checks.length,20)
  for (const line of checks) {
    const [hash,file] = line.split('  ')
    assert.equal(createHash('sha256').update(readFileSync(new URL(file,root))).digest('hex'), hash)
  }
  const { resolveTarget, buildAliasTable, primitiveFor } = await import(new URL('lib/pure.js', root))
  const peers = buildAliasTable([{id:'session-12345678',title:'same'},{id:'session-87654321',title:'same'}])
  assert.equal(resolveTarget(peers,'same').reason,'ambiguous')
  assert.equal(resolveTarget(peers,'12345678').entry.id,'session-12345678')
  assert.equal(primitiveFor('running','queue'),'followup')
  const { deliverUnattributed } = await import(new URL('lib/deliver.js', root))
  const events = []
  const session = { id: 'test-recipient' }
  await deliverUnattributed({
    agents: { withoutInitiator: fn => fn() },
    get: key => key === 'sessions' && { flush: async value => events.push(['flush', value.id]) },
  }, { session }, () => events.push(['queue', 'review']))
  assert.deepEqual(events, [['queue','review'],['flush',session.id]])
})

test('client descriptor registers the composer slot with the bundle identity', async () => {
  const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  let descriptor, registration
  const previous = globalThis.window
  try {
    globalThis.window = { __ModuleLoader__: { load: item => { descriptor = item } } }
    await import('../client.js')
    assert.equal(descriptor.id, manifest.name)
    const client = descriptor.factory(name => { assert.equal(name, 'react'); return {} })
    client.apply({ slots: {
      inject(name, effect) { assert.equal(name, 'conversation.composer.dock'); effect() },
      register(options, component) { registration = options; assert.equal(typeof component, 'function') },
    } })
    assert.equal(registration.id, 'maw-board')
  } finally {
    if (previous === undefined) delete globalThis.window
    else globalThis.window = previous
  }
})
