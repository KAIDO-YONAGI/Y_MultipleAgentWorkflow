import { execFile } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, realpath, rename, rmdir, writeFile } from 'node:fs/promises'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

function check(condition, code, message) {
  if (!condition) throw Object.assign(new Error(`MAW: ${message}`), { code })
}

async function git(cwd, ...args) {
  // A caller may itself be running inside a Git hook in another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' })
  try {
    const { stdout } = await run('git', [
      '--no-optional-locks', '--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false', '-c', 'submodule.recurse=false', ...args,
    ], { cwd, env, windowsHide: true, maxBuffer: 16 * 1024 * 1024 })
    return stdout.replace(/\r?\n$/, '')
  } catch (error) {
    throw Object.assign(new Error(`MAW: git ${args[0]} failed: ${error.stderr?.trim() || error.message}`), { code: 'GIT_FAILED' })
  }
}

function scope(paths) {
  if (paths === undefined) return null
  check(Array.isArray(paths) && paths.length, 'BAD_PATHS', 'paths must be a nonempty array')
  return [...new Set(paths.map(p => {
    check(typeof p === 'string' && !/[\\:*?\[\]\p{Cc}]/u.test(p), 'BAD_PATHS', 'expected literal Git paths')
    p = p.replace(/\/$/, '')
    check(p.split('/').every(s => s && !/^(?:\.{1,2}|\.git)$/i.test(s) && !/[ .]$/.test(s)),
      'BAD_PATHS', 'expected repository-relative paths')
    return p
  }))].sort()
}

async function stat(path) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
}

async function directory(path) {
  check((await stat(path))?.isDirectory() && await realpath(path) === path, 'OWNERSHIP', `unsafe directory ${path}`)
}

async function readRecord(file) {
  const info = await stat(file)
  if (!info) return null
  check(info.isFile() && info.nlink === 1, 'OWNERSHIP', 'unsafe task record')
  return JSON.parse(await readFile(file, 'utf8'))
}

async function save(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`
  await writeFile(temp, JSON.stringify(data), { flag: 'wx', mode: 0o600 })
  await rename(temp, file)
}

async function snapshot(path, admin, common, worker = false) {
  const [top, dir, shared] = (await git(path, 'rev-parse', '--path-format=absolute', '--show-toplevel', '--git-dir', '--git-common-dir')).split(/\r?\n/)
  check(resolve(top) === path && resolve(dir) === admin && resolve(shared) === common, 'OWNERSHIP', 'Git worktree identity mismatch')
  const lines = (await git(path, 'status', '--porcelain=v2', '-z', '--branch', '--no-ahead-behind',
    '--untracked-files=all', '--ignore-submodules=none', ...(worker ? ['--ignored=matching'] : []))).split('\0')
  const head = lines[0].slice('# branch.oid '.length)
  check(oid.test(head), 'NO_HEAD', 'a committed baseline is required')
  const name = lines[1].slice('# branch.head '.length)
  const branch = name === '(detached)' ? null : `refs/heads/${name}`
  const operations = ['index.lock', 'MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'REBASE_HEAD', 'rebase-apply', 'rebase-merge', 'sequencer', 'BISECT_START']
  const busy = (await Promise.all(operations.map(key => stat(join(admin, key))))).some(Boolean)
  // Status alone hides assume-unchanged and skip-worktree entries.
  const hidden = (await git(path, 'ls-files', '-v', '-z')).split('\0').some(line => /^[a-zS] /.test(line))
  return { head, branch, dirty: busy || hidden || lines.some(line => line && !line.startsWith('# ')) }
}

async function ownedTree(ctx, owner) {
  const { path, admin, common } = ctx
  await directory(path)
  await directory(admin)
  check((await stat(join(path, '.git')))?.isFile(), 'OWNERSHIP', 'missing worktree gitfile')
  const back = await readFile(join(admin, 'gitdir'), 'utf8')
  check(resolve(admin, back.trimEnd()) === join(path, '.git') &&
    await readFile(join(admin, 'maw-owner'), 'utf8') === owner, 'OWNERSHIP', 'worktree registration changed')
  const current = await snapshot(path, admin, common, true)
  check(current.branch === null, 'OWNERSHIP', 'task must stay detached')
  return current
}

async function ancestor(root, base, head) {
  return base === head || await git(root, 'merge-base', base, head) === base
}

async function delivery(path, { base, paths }, head) {
  check(head !== base, 'NO_CHANGES', 'commit the task changes before submitting')
  const range = `${base}..${head}`
  check(await ancestor(path, base, head) && !await git(path, 'rev-list', '--merges', '-1', range),
    'BAD_HISTORY', 'expected a linear history from the recorded baseline')
  const flags = ['--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--name-only', '-z']
  const changed = (await git(path, 'diff', ...flags, base, head, '--')).split('\0').filter(Boolean)
  check(changed.length, 'NO_CHANGES', 'empty delivery')
  if (paths) {
    // Include both sides of renames and even out-of-scope changes later reverted.
    const history = await git(path, 'log', '--format=', ...flags, range, '--')
    for (const file of history.split('\0').filter(Boolean)) {
      check(!file.includes('\uFFFD') && paths.some(p => file === p || file.startsWith(`${p}/`)),
        'OUT_OF_SCOPE', `change outside task paths: ${file}`)
    }
  }
  return changed
}

async function operate(ctx, action, input) {
  const { root, common, path, admin, file, taskId } = ctx
  const main = await snapshot(root, common, common)
  let state = await readRecord(file)
  let replayed = false
  if (!state) {
    check(action === 'create', 'NOT_FOUND', 'unknown worktree task')
    check(main.branch, 'BAD_BRANCH', 'create requires a named branch')
    check(!main.dirty, 'MAIN_DIRTY', 'main tree must be clean and idle')
    check(input.base === undefined || main.head === input.base, 'BASE_MOVED', 'baseline does not match main HEAD')
    state = { taskId, path, branch: main.branch, base: main.head, paths: scope(input.paths),
      owner: randomUUID(), status: 'active', commit: null, changedPaths: [] }
    check(!await stat(path) && !await stat(admin), 'OWNERSHIP', 'task path or registration already exists')
    await git(root, 'worktree', 'add', '--detach', '--', path, state.base)
    await directory(admin)
    await writeFile(join(admin, 'maw-owner'), state.owner, { flag: 'wx' })
    await save(file, state)
  } else {
    check(state.taskId === taskId && state.path === path && oid.test(state.base) &&
      ['active', 'submitted', 'merged', 'retired'].includes(state.status) &&
      (state.commit === null || oid.test(state.commit)), 'OWNERSHIP', 'invalid worktree record')
    check(input.base === undefined || input.base === state.base, 'BASE_MOVED', 'task baseline differs')
    check(input.paths === undefined || JSON.stringify(scope(input.paths)) === JSON.stringify(state.paths),
      'SCOPE_CHANGED', 'task paths differ')
    if (action === 'create') {
      check(state.status === 'active', 'BAD_STATE', 'task ID is already used')
      replayed = true
    }
  }

  const { owner, ...result } = state
  const summary = tree => ({ ok: true, action, ...result, ...tree, replayed,
    mainHead: main.head, mainBranch: main.branch, mainDirty: main.dirty })
  if (state.status === 'retired') {
    check(action === 'inspect' || action === 'retire', 'BAD_STATE', 'task is retired')
    replayed = action === 'retire'
    return summary({ head: null, dirty: false })
  }
  const { head, dirty } = await ownedTree(ctx, owner)
  if (action === 'inspect') return summary({ head, dirty })
  check(!dirty, 'TASK_DIRTY', 'task worktree must be clean and idle, including ignored files')
  check(!state.commit || head === state.commit, 'HEAD_CHANGED', 'task HEAD differs from submitted commit')
  if (action === 'create') {
    check(main.head === state.base && main.branch === state.branch && !main.dirty, 'BASE_MOVED', 'main tree differs from baseline')
    return summary({ head, dirty })
  }
  if (action === 'submit') {
    check(input.commit === undefined || input.commit === head, 'HEAD_CHANGED', 'expected commit differs from task HEAD')
    if (state.commit) replayed = true
    else {
      result.changedPaths = await delivery(path, state, head)
      result.commit = head
      result.status = 'submitted'
    }
  } else if (action === 'merge') {
    check(state.commit && input.commit === state.commit, 'CONFIRM_COMMIT', 'confirm the full submitted commit')
    check(main.branch === state.branch, 'BAD_BRANCH', 'main branch changed')
    check(!main.dirty, 'MAIN_DIRTY', 'main tree must be clean and idle')
    if (await ancestor(root, head, main.head)) {
      replayed = true
    } else {
      check(state.status === 'submitted' && main.head === state.base, 'BASE_MOVED', 'main HEAD moved; review and integrate separately')
      await delivery(path, state, head)
      await git(root, 'merge', '--ff-only', '--no-commit', '--no-edit', '--no-autostash', '--no-overwrite-ignore', head)
      Object.assign(main, await snapshot(root, common, common))
      check(main.head === head && main.branch === state.branch && !main.dirty, 'MERGE_CHECK', 'inspect main tree after merge')
    }
    result.status = 'merged'
  } else {
    const merged = state.status === 'merged' && state.commit && main.branch === state.branch && await ancestor(root, head, main.head)
    check(merged || (state.status === 'active' && head === state.base), 'UNMERGED', 'retain worktree with unmerged commits')
    await git(root, 'worktree', 'remove', '--', path)
    result.status = 'retired'
  }
  if (state.status !== result.status) await save(file, { ...result, owner })
  return summary({ head: result.status === 'retired' ? null : head, dirty: false })
}

export async function worktree(root, action, input) {
  check(typeof root === 'string' && isAbsolute(root), 'BAD_ROOT', 'expected an absolute main worktree path')
  check(['create', 'inspect', 'submit', 'merge', 'retire'].includes(action), 'BAD_ACTION', 'unknown worktree action')
  const taskId = input?.taskId
  check(typeof taskId === 'string' && taskId.length > 0 && taskId.length <= 256 && taskId === taskId.trim() && !/\p{Cc}/u.test(taskId),
    'BAD_TASK_ID', 'invalid task ID')
  root = await realpath(root)
  const common = join(root, '.git')
  await directory(common)
  const registrations = join(common, 'worktrees')
  if (await stat(registrations)) await directory(registrations)
  const store = join(common, 'maw-worktrees')
  await mkdir(store, { recursive: true, mode: 0o700 })
  await directory(store)
  const key = createHash('sha256').update(JSON.stringify([root, taskId])).digest('hex').slice(0, 32)
  const path = join(dirname(root), `maw-${key}`)
  const admin = join(common, 'worktrees', `maw-${key}`)
  const file = join(store, `${key}.json`)
  const lock = join(store, 'lock')
  try {
    await mkdir(lock)
  } catch (error) {
    check(error.code !== 'EEXIST', 'BUSY', 'another worktree operation holds the repository lock')
    throw error
  }
  try {
    return await operate({ root, common, path, admin, file, taskId }, action, input)
  } finally {
    await rmdir(lock)
  }
}
