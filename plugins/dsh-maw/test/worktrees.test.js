import assert from 'node:assert/strict'
import test from 'node:test'
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { worktree } from '../worktrees.js'
import { Store, canonical } from '../store.js'
import { operate } from '../coordination.js'
import { finish } from '../cleanup.js'

function git(cwd, ...args) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  return execFileSync('git', ['-c', 'user.name=MAW test', '-c', 'user.email=maw@example.invalid',
    '-c', 'commit.gpgSign=false', '-c', 'core.hooksPath=/dev/null', ...args], { cwd, env, encoding: 'utf8', stdio: 'pipe' }).trim()
}

async function commit(path, file, text = 'task\n') {
  await writeFile(join(path, file), text)
  git(path, 'add', '--', file)
  git(path, 'commit', '-qm', 'test')
  return git(path, 'rev-parse', 'HEAD')
}

async function fixture(t) {
  const temp = await realpath(tmpdir())
  const sandbox = await mkdtemp(join(temp, 'maw-wt-'))
  t.after(async () => {
    assert.equal(dirname(sandbox), temp)
    assert.match(basename(sandbox), /^maw-wt-[a-z0-9]{6}$/i)
    assert.equal(await realpath(sandbox), sandbox)
    await rm(sandbox, { recursive: true, force: true, maxRetries: 3 })
  })
  const root = join(sandbox, 'main tree')
  await mkdir(root)
  git(root, 'init', '-q', '-b', 'main')
  const base = await commit(root, '.gitignore', '*.local\n')
  const act = (action, input) => worktree(root, action, { taskId: 'task', ...input })
  return { root, base, act }
}

test('detached execution, immutable delivery, explicit fast-forward and replay', async t => {
  const { root, base, act } = await fixture(t)
  const first = await act('create', { base, paths: ['src/'] })
  const { path } = first
  assert.equal(dirname(path), dirname(root))
  assert.equal(first.branch, 'refs/heads/main')
  assert.equal(first.head, base)
  assert.deepEqual(JSON.parse(JSON.stringify(first)), first)
  assert.equal((await act('create', { paths: ['src'] })).replayed, true)
  await assert.rejects(act('submit'), { code: 'NO_CHANGES' })
  await mkdir(join(path, 'src'))
  await commit(path, 'src/a')
  const hash = await commit(path, 'src/b')
  const delivery = await act('submit')
  assert.equal(delivery.commit, hash)
  assert.deepEqual(delivery.changedPaths, ['src/a', 'src/b'])
  assert.equal((await act('submit')).replayed, true)
  assert.equal(git(root, 'rev-parse', 'HEAD'), base)
  await assert.rejects(act('merge'), { code: 'CONFIRM_COMMIT' })
  await assert.rejects(act('merge', { commit: base }), { code: 'CONFIRM_COMMIT' })
  await assert.rejects(act('retire'), { code: 'UNMERGED' })
  const merged = await act('merge', { commit: hash })
  assert.equal(merged.status, 'merged')
  assert.equal(merged.mainHead, hash)
  assert.match(await readFile(join(root, 'src/b'), 'utf8'), /^task\r?\n$/)
  assert.equal((await act('merge', { commit: hash })).replayed, true)
  assert.equal((await act('retire')).status, 'retired')
  await assert.rejects(realpath(path), { code: 'ENOENT' })
  assert.equal((await act('retire')).replayed, true)
  await assert.rejects(act('create'), { code: 'BAD_STATE' })
})

test('coordinator requires named integrator and only retires opted-in merged work', async t => {
  const { root } = await fixture(t)
  const store = new Store(join(dirname(root), 'state'))
  try {
    const act = (owner, op, extra) => operate(store, root, owner, 'tree.' + op, { taskId: 'review', ...extra })
    const { path } = await act('worker', 'create', { autoRetire: true })
    const cleanup = () => finish(store, canonical(root), 'worker', { cleanup: true, cwd: root })
    const hash = await commit(path, 'file')
    await act('worker', 'submit', { integrator: 'lead' })
    assert.equal((await cleanup()).status, 'retained')
    await assert.rejects(act('intruder', 'merge', { commit: hash }), /another executor/)
    await act('lead', 'merge', { commit: hash })
    await writeFile(join(path, 'mine'), 'unsaved')
    assert.equal((await cleanup()).status, 'retained')
    assert.equal(await readFile(join(path, 'mine'), 'utf8'), 'unsaved')
    assert.equal(await realpath(path), path)
    await rm(join(path, 'mine'))
    assert.deepEqual((await cleanup()).released, ['review'])
    await assert.rejects(realpath(path), { code: 'ENOENT' })
    assert.equal(store.snapshot(canonical(root)).leases.length, 0)
  } finally { store.close() }
})

test('dirty, ignored, hidden or staged work is preserved', async t => {
  const { root, act, base } = await fixture(t)
  await writeFile(join(root, 'personal'), 'mine')
  await assert.rejects(act('create'), { code: 'MAIN_DIRTY' })
  git(root, 'add', 'personal')
  await assert.rejects(act('create'), { code: 'MAIN_DIRTY' })
  git(root, 'commit', '-qm', 'personal')
  await assert.rejects(act('create', { base }), { code: 'BASE_MOVED' })
  const { path } = await act('create')
  const ignored = join(path, 'test.local')
  await writeFile(ignored, 'keep')
  assert.equal((await act('inspect')).dirty, true)
  await assert.rejects(act('retire'), { code: 'TASK_DIRTY' })
  assert.equal(await readFile(ignored, 'utf8'), 'keep')
  git(path, 'add', '-f', 'test.local')
  await assert.rejects(act('submit'), { code: 'TASK_DIRTY' })
  git(path, 'commit', '-qm', 'ignored name')
  const { commit } = await act('submit')
  await writeFile(join(root, 'test.local'), 'local user')
  await assert.rejects(act('merge', { commit }), { code: 'GIT_FAILED' })
  assert.equal(await readFile(join(root, 'test.local'), 'utf8'), 'local user')
  await writeFile(join(root, 'personal'), 'other')
  await assert.rejects(act('merge', { commit }), { code: 'MAIN_DIRTY' })
  git(path, 'update-index', '--assume-unchanged', 'personal')
  await writeFile(join(path, 'personal'), 'hidden')
  await assert.rejects(act('retire'), { code: 'TASK_DIRTY' })
})

test('different branch and divergent nonconflicting commit require separate review', async t => {
  const { act, root } = await fixture(t)
  const { path } = await act('create')
  const hash = await commit(path, 'worker')
  await act('submit')
  git(root, 'switch', '-q', '-c', 'other')
  await assert.rejects(act('merge', { commit: hash }), { code: 'BAD_BRANCH' })
  git(root, 'switch', '-q', 'main')
  const local = await commit(root, 'independent')
  await assert.rejects(act('merge', { commit: hash }), { code: 'BASE_MOVED' })
  assert.equal(git(root, 'rev-parse', 'HEAD'), local)
  assert.equal((await act('inspect')).status, 'submitted')
  git(root, 'merge', '--no-edit', hash)
  assert.equal((await act('merge', { commit: hash })).status, 'merged')
  assert.equal((await act('retire')).status, 'retired')
})

test('competing tasks cannot replace a delivered commit or start a conflict', async t => {
  const { root, act } = await fixture(t)
  const a = await act('create')
  const b = await act('create', { taskId: 'task/b' })
  assert.notEqual(a.path, b.path)
  const original = await commit(a.path, 'shared', 'first')
  await act('submit')
  const competing = await commit(b.path, 'shared', 'second')
  await act('submit', { taskId: b.taskId })
  await act('merge', { taskId: b.taskId, commit: competing })
  await assert.rejects(act('merge', { commit: original }), { code: 'BASE_MOVED' })
  assert.equal(await readFile(join(root, 'shared'), 'utf8'), 'second')
  assert.equal(git(root, 'status', '--porcelain'), '')
  await commit(a.path, 'extra')
  for (const action of ['submit', 'merge', 'retire']) {
    await assert.rejects(act(action, { commit: original }), { code: 'HEAD_CHANGED' })
  }
})

test('a reverted change outside the frozen scope also blocks submission', async t => {
  const { act } = await fixture(t)
  await assert.rejects(act('create', { paths: ['../'] }), { code: 'BAD_PATHS' })
  const { path } = await act('create', { paths: ['allowed'] })
  await assert.rejects(act('create', { paths: ['other'] }), { code: 'SCOPE_CHANGED' })
  await commit(path, 'other')
  git(path, 'revert', '--no-edit', 'HEAD')
  await commit(path, 'allowed')
  await assert.rejects(act('submit'), { code: 'OUT_OF_SCOPE' })
  await assert.rejects(act('retire'), { code: 'UNMERGED' })
})

test('repository lock, detached ownership, missing identity and retired path reuse', async t => {
  const { root, act } = await fixture(t)
  await assert.rejects(worktree('.', 'create', { taskId: 'task' }), { code: 'BAD_ROOT' })
  await assert.rejects(act('inspect'), { code: 'NOT_FOUND' })
  const calls = await Promise.allSettled([act('create'), act('create')])
  assert.equal(calls.find(c => c.status === 'rejected').reason.code, 'BUSY')
  const { path } = calls.find(c => c.status === 'fulfilled').value
  git(path, 'switch', '-q', '-c', 'user')
  await assert.rejects(act('retire'), { code: 'OWNERSHIP' })
  git(path, 'switch', '-q', '--detach')
  await act('retire')
  await mkdir(path)
  await writeFile(join(path, 'unrelated'), 'user')
  await act('retire')
  assert.equal(await readFile(join(path, 'unrelated'), 'utf8'), 'user')
  const other = await act('create', { taskId: 'other' })
  const admin = git(other.path, 'rev-parse', '--absolute-git-dir')
  await writeFile(join(admin, 'maw-owner'), 'foreign')
  await assert.rejects(act('retire', { taskId: 'other' }), { code: 'OWNERSHIP' })
  assert.equal(await realpath(other.path), other.path)
})

test('a redirected registration directory cannot acquire worktree ownership', async t => {
  const { root, act } = await fixture(t)
  const unrelated = join(dirname(root), 'user directory')
  await mkdir(unrelated)
  await symlink(unrelated, join(root, '.git', 'worktrees'), 'junction')
  await assert.rejects(act('create'), { code: 'OWNERSHIP' })
})
