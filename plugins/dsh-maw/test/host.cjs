// Run in the installed DSH Electron runtime with ELECTRON_RUN_AS_NODE=1.
const assert = require('node:assert/strict')
const fs = require('node:fs/promises')
const path = require('node:path')
const os = require('node:os')
const { createRequire } = require('node:module')
const host = createRequire(path.join(process.env.DSH_INSTALL_DIR, 'package.json'))
const { Context } = host('@deepseek-ai/cordis')
const { ToolsService } = host('@deepseek-ai/dsh-tools')
const { ToolExecutionPipeline } = host('@deepseek-ai/dsh-tools/pipeline')
const { LocalFileSystem } = host('@deepseek-ai/dsh-fs-local')
const toolFs = host('@deepseek-ai/dsh-tool-fs')
const observation = host('@deepseek-ai/dsh-fs-observation-policy')
const plugin = require('../index.js')
const manifest = require('../package.json')

async function main(root) {
  const patch = host('yaml').parse(await fs.readFile(path.join(__dirname, '..', manifest.dsh.bundle.patch), 'utf8'))
  const row = patch[0].insert[0]
  assert.equal(row.name, manifest.name)
  assert.ok(Array.isArray(row.config.roots) && row.config.roots.every(p => path.isAbsolute(p)))
  assert.ok(Number.isInteger(row.config.waitMs) && row.config.waitMs > 0 && row.config.waitMs <= 60000)
  for (const lang of ['zh', 'en']) assert.ok(require(`../locale/${lang}.json`).meta.title)
  const project = path.join(root, 'project')
  const alias = path.join(root, 'alias')
  await fs.mkdir(project)
  await fs.symlink(project, alias, 'junction')
  const ctx = new Context()
  // Only the prompt and session-directory services are stand-ins. No agent loop.
  const live = []
  ctx.provide('agents')
  ctx.set('agents', { list: () => live })
  ctx.provide('systemPrompt')
  ctx.provide('workingDirectory')
  ctx.set('systemPrompt', { tools() {}, section() {}, getSectionOrder() { return 1 } })
  ctx.set('workingDirectory', { ensure: async agent => agent.session.cwd })
  const commands = new Map()
  ctx.provide('commands')
  ctx.set('commands', { register: def => commands.set(def.name, def.handler) })
  ctx.workingDirectory.get = session => session.cwd
  await ctx.plugin(host('@deepseek-ai/dsh-skill').SkillRegistry)
  await ctx.plugin(ToolsService)
  await ctx.plugin(LocalFileSystem, { cwd: root })
  const policy = ctx.plugin(observation)
  await policy
  await ctx.plugin(toolFs, { read: false, readImage: false, applyPatch: false })
  try {
    const pipeline = new ToolExecutionPipeline(ctx)
    let count = 0
    async function run(agent, file, args, signal = new AbortController().signal) {
      const prepared = await pipeline.prepare({ callId: `test-${++count}`, name: 'content' in args ? 'write' : 'edit', arguments: { file_path: file, ...args }, agent, signal })
      assert.equal(prepared.kind, 'dispatch', JSON.stringify(prepared.result))
      return pipeline.complete(prepared.exec, await pipeline.dispatch(prepared.exec))
    }
    const a = { session: { cwd: project } }, b = { session: { cwd: alias } }
    const ok = result => assert.ok(!result.isError, JSON.stringify(result.content))
    const benchmark = async () => {
      const times = []
      for (let i = 0; i < 110; ++i) {
        const start = performance.now()
        ok(await run(a, 'bench', { content: String(i) }))
        if (i >= 10) times.push(performance.now() - start)
      }
      times.sort((x, y) => x - y)
      return { p50: times[49], p95: times[94] }
    }
    let notifyWaiting
    function recordIntent(target, actor, next) {
      if (actor.agent === b) notifyWaiting?.()
      return next()
    }
    ctx.on('fs/write-intent', recordIntent, { prepend: true })
    ctx.on('fs/edit-intent', recordIntent, { prepend: true })
    const before = await benchmark()
    const fiber = ctx.plugin(plugin, { ...row.config, roots: [], stateDir: path.join(root, 'state'), waitMs: 500 })
    await fiber
    a.id = 'session-a'
    b.id = 'session-b'
    const command = rawInput => commands.get('maw')({ agent: a, rawInput }).text
    assert.match(command('on'), /MAW ON/)
    assert.match((await ctx.skills.get('maw-coordinate')).content, /task.offer/)
    assert.match((await ctx.skills.get('multiple-agent-workflow-config')).content, /Initialize-Workflow/)
    console.log('PASS DSH SkillRegistry: both skills, /maw on')
    const { Store, canonical } = require('../store.js')
    const { operate } = require('../coordination.js')
    const db = new Store(path.join(root, 'state'))
    try {
      a.session.id = a.id
      const scratch = await operate(db, project, a.id, 'scaffold')
      const hold = await operate(db, project, a.id, 'request', { resources: ['path:temporary'], scope: 'turn' })
      assert.match(command('status'), /1 active/)
      ctx.emit('session/event', a.session, { type: 'turn/end', data: { turn: 1, reason: 'cancelled' } })
      const report = db.get(canonical(project), 'finish', a.id)
      assert.deepEqual(report.released, [hold.id, scratch.id])
      assert.equal(report.status, 'clean')
      await assert.rejects(fs.stat(scratch.path), { code: 'ENOENT' })
      const occupied = await operate(db, project, a.id, 'scaffold')
      live.push({ session: { cwd: occupied.path } })
      ctx.emit('session/event', a.session, { type: 'turn/end', data: { turn: 2, reason: 'completed' } })
      assert.match(db.get(canonical(project), 'finish', a.id).retained[0].reason, /in use/)
      assert.ok((await fs.stat(occupied.path)).isDirectory())
      live.pop()
      ctx.emit('session/event', a.session, { type: 'turn/end', data: { turn: 3, reason: 'completed' } })
      await assert.rejects(fs.stat(occupied.path), { code: 'ENOENT' })
      console.log('PASS Cordis turn/end release, scaffold identity and peer working directory protection')
    } finally { db.close() }
    const after = await benchmark()
    console.log('write latency ms', { before, after, deltaP95: after.p95 - before.p95 })
    // Pause the first write inside the real provider boundary. Observe the second
    // request after admission, before the stock observation policy returns.
    const original = ctx.fs.writeText.bind(ctx.fs)
    async function race(file, scenario, args = { content: 'second' }) {
      const entered = Promise.withResolvers(), release = Promise.withResolvers()
      const observed = Promise.withResolvers()
      notifyWaiting = observed.resolve
      ctx.fs.writeText = async (target, content, ...rest) => {
        if (content === 'first') {
          entered.resolve()
          if (await release.promise === 'fail') throw new Error('simulated write failure')
        }
        return original(target, content, ...rest)
      }
      const controller = new AbortController()
      const first = run(a, file, { content: 'first' })
      await entered.promise
      const second = run(b, file, args, controller.signal)
      try {
        await observed.promise
        await scenario({ first, second, controller, release: release.resolve })
      } finally {
        release.resolve()
        await Promise.allSettled([first, second])
        notifyWaiting = undefined
        ctx.fs.writeText = original
      }
    }
    await race('shared', async ({ first, second, release }) => {
      ok(await run(b, 'different', { content: 'parallel' }))
      release()
      ok(await first)
      assert.match(JSON.stringify((await second).content), /MAW: file changed/)
    })
    assert.equal(await fs.readFile(path.join(project, 'shared'), 'utf8'), 'first')
    ok(await run(a, 'shared', { old_string: 'first', new_string: 'updated' }))
    assert.equal(await fs.readFile(path.join(project, 'shared'), 'utf8'), 'updated')
    await race('handoff', async ({ first, second, release }) => {
      release('fail')
      assert.match(JSON.stringify((await first).content), /simulated write failure/)
      ok(await second)
    })
    await race('timeout', async ({ second }) => {
      assert.match(JSON.stringify((await second).content), /MAW: file busy/)
    })
    await race('cancel', async ({ second, controller }) => {
      controller.abort()
      assert.equal((await second).isError, true)
    })
    for (const file of ['timeout', 'cancel']) {
      assert.equal(await fs.readFile(path.join(project, file), 'utf8'), 'first')
    }
    await race('../outside', async ({ second }) => { ok(await second) })
    const mixed = await ctx.fs.resolve('mixed', { cwd: project })
    ok(await run(a, 'mixed', { content: 'original' }))
    const { version } = await ctx.fs.stat(mixed)
    ctx.emit('fs/observed', mixed, { kind: 'present', version }, { agent: b })
    await race('mixed', async ({ first, second, release }) => {
      release()
      ok(await first)
      assert.match(JSON.stringify((await second).content), /MAW: file changed/)
    }, { old_string: 'original', new_string: 'second' })
    await policy.dispose()
    await race('unguarded', async ({ second, release }) => {
      release('fail')
      assert.match(JSON.stringify((await second).content), /MAW: file changed or version unavailable/)
    })
    await race('unload', async ({ second }) => {
      await fiber.dispose()
      assert.match(JSON.stringify((await second).content), /MAW: edit queue unloaded/)
    })
    console.log('PASS real DSH pipeline, edit/write, junction, stale write, failure handoff, timeout, cancellation, project boundary, mixed tools, missing guard, unload')
  } finally { await ctx.fiber.dispose() }
}

const timer = setTimeout(() => { console.error('integration timed out'); process.exitCode = 1 }, 20000)
fs.mkdtemp(path.join(os.tmpdir(), 'maw-host-')).then(async root => {
  try { await main(root) } finally {
    if (path.dirname(root) === path.resolve(os.tmpdir()) && path.basename(root).startsWith('maw-host-')) {
      await fs.rm(root, { recursive: true, force: true })
    }
  }
}).catch(error => { console.error(error); process.exitCode = 1 }).finally(() => clearTimeout(timer))
