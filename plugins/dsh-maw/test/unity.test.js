import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { createUnityInspector, unity } from '../unity.js'

const guid = 'abcdef0123456789abcdef0123456789'
const version = '2022.3.62f3'
const junction = (target, link) => symlink(target, link, process.platform === 'win32' ? 'junction' : 'dir')

async function fixture(t) {
  const parent = await realpath(tmpdir())
  const temp = await mkdtemp(join(parent, 'maw-unity-'))
  t.after(async () => {
    assert.equal(dirname(temp), parent)
    assert.match(basename(temp), /^maw-unity-[a-z0-9]{6}$/i)
    assert.equal(await realpath(temp), temp)
    await rm(temp, { recursive: true, force: true })
  })
  const rows = []
  const inspect = createUnityInspector(async () => rows)
  async function project(name, source) {
    const root = join(temp, name)
    await mkdir(root)
    await mkdir(join(root, 'Library'))
    await mkdir(join(root, 'Packages'))
    if (source) {
      await writeFile(join(root, '.clone'), '')
      for (const dir of ['Assets', 'ProjectSettings']) await junction(join(source, dir), join(root, dir))
    } else {
      await mkdir(join(root, 'ProjectSettings'))
      await writeFile(join(root, 'ProjectSettings', 'ProjectVersion.txt'), `m_EditorVersion: ${version}\n`)
      await mkdir(join(root, 'Assets'))
      await writeFile(join(root, 'Assets', 'Main.unity'), 'scene')
      await writeFile(join(root, 'Assets', 'Main.unity.meta'), `\uFEFFfileFormatVersion: 2\r\nguid: ${guid.toUpperCase()}\r\n`)
    }
    return root
  }
  async function editor(root) {
    const executable = join(temp, 'Unity Editor', 'Unity.exe')
    const row = { pid: rows.length + 4000, executable, startedAt: '2026-01-02T00:00:00.000Z',
      commandLine: `"${executable}" -projectPath "${root}" -useHub` }
    rows.push(row)
    await writeFile(join(root, 'Library', 'EditorInstance.json'), JSON.stringify({ process_id: row.pid, app_path: executable, version }))
    return row
  }
  const root = await project('My 项目')
  return { temp, root, project, editor, inspect, rows }
}

function failure(result, code) {
  assert.equal(result.ok, false, JSON.stringify(result))
  if (code) assert.equal(result.code, code)
  assert.deepEqual(result.resources, [])
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
}

test('ParrelSync shares real Assets and ProjectSettings but keeps local Packages and editor identity', async t => {
  const { root, project, editor, inspect } = await fixture(t)
  const clone = await project('My 项目_clone_0', root)
  await editor(root)
  await editor(clone)
  const main = await inspect(root, 'discover')
  const copy = await inspect(clone, 'discover')
  assert.equal(copy.status, 'VERIFIED')
  assert.deepEqual(copy.project.linked, ['Assets', 'ProjectSettings'])
  assert.equal(copy.project.cloneMarker, true)
  assert.equal(copy.project.assetSpace, main.project.assetSpace)
  assert.notEqual(copy.project.worktreeId, main.project.worktreeId)
  const { instanceId } = main.instances[0]
  assert.notEqual(copy.instances[0].instanceId, instanceId)
  for (const action of ['register', 'select', 'resources']) {
    failure(await inspect(clone, action, { instanceId, paths: ['Assets/Main.unity'] }), 'INSTANCE_MISMATCH')
  }
  for (const file of ['Assets/Main.unity', 'Assets/New/Player.prefab.meta', 'ProjectSettings/ProjectVersion.txt']) {
    const expected = await unity(root, 'resources', { paths: [file] })
    const actual = await unity(clone, 'resources', { paths: [join(clone, file)] })
    assert.equal(actual.ok, true, JSON.stringify(actual))
    assert.deepEqual(actual.resources, expected.resources)
    assert.deepEqual(actual.bindings, expected.bindings)
  }
  const packages = await unity(clone, 'resources', { paths: ['Packages/manifest.json'] })
  assert.deepEqual(packages.resources, [`path:${join(clone, 'Packages', 'manifest.json')}`])
})

test('independent worktrees with matching names, clone markers and GUIDs have disjoint keys', async t => {
  const { root, project } = await fixture(t)
  const other = await project('My 项目_clone_1')
  await writeFile(join(other, '.clone'), '')
  await writeFile(join(other, '.git'), 'gitdir: ../main/.git/worktrees/feature')
  const input = { paths: ['Assets/Main.unity'] }
  const a = await unity(root, 'resources', input)
  const b = await unity(other, 'resources', input)
  assert.equal(a.bindings[0].guid, guid)
  assert.equal(b.bindings[0].guid, guid)
  assert.notEqual(a.project.assetSpace, b.project.assetSpace)
  assert.equal(b.resources.length, 3)
  assert.ok(b.resources.every(key => !a.resources.includes(key)))
})

test('scene, prefab and .meta bind both paths, normalize GUID and deduplicate', async t => {
  const { root } = await fixture(t)
  const scene = join(root, 'Assets', 'Main.unity')
  const prefab = join(root, 'Assets', 'Hero.prefab')
  const second = '1234567890abcdef1234567890abcdef'
  await writeFile(prefab, 'prefab')
  await writeFile(prefab + '.meta', `guid: ${second}\n  guid: ${guid}\n`)
  const result = await unity(root, 'resources', { paths: ['Assets\\Main.unity.meta', scene, prefab, prefab + '.meta'] })
  assert.deepEqual(result.bindings, [
    { kind: 'scene', path: scene, metaPath: scene + '.meta', guid },
    { kind: 'prefab', path: prefab, metaPath: prefab + '.meta', guid: second },
  ])
  assert.deepEqual(result.resources, [
    `path:${scene}`, `path:${scene}.meta`, `path:${prefab}`, `path:${prefab}.meta`,
    `unity:guid:${result.project.assetSpace}:${guid}`, `unity:guid:${result.project.assetSpace}:${second}`,
  ].sort())
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

test('a moved asset with the same GUID keeps a common resource within the shared Assets directory', async t => {
  const { root, project } = await fixture(t)
  const clone = await project('Copy', root)
  await writeFile(join(root, 'Assets', 'Moved.unity.meta'), `guid: ${guid}\n`)
  const original = await unity(root, 'resources', { paths: ['Assets/Main.unity'] })
  const moved = await unity(clone, 'resources', { paths: ['Assets/Moved.unity.meta'] })
  assert.deepEqual(original.resources.filter(key => moved.resources.includes(key)), [
    `unity:guid:${original.project.assetSpace}:${guid}`,
  ])
})

test('new asset reserves both paths without inventing a GUID or creating a file', async t => {
  const { root } = await fixture(t)
  const file = join(root, 'Assets', 'New', 'Hero.prefab')
  const result = await unity(root, 'resources', { paths: [file] })
  assert.deepEqual(result.resources, [`path:${file}`, `path:${file}.meta`])
  assert.equal(result.bindings[0].guid, null)
  await assert.rejects(realpath(dirname(file)), { code: 'ENOENT' })
})

test('bad metadata, ambiguous GUIDs and incomplete path sets fail atomically', async t => {
  const { root } = await fixture(t)
  for (const meta of ['guid: x', `guid: ${'0'.repeat(32)}`, `guid: ${guid}\nguid: ${guid}`, `  guid: ${guid}`]) {
    await writeFile(join(root, 'Assets', 'Bad.asset.meta'), meta)
    failure(await unity(root, 'resources', { paths: ['Assets/Main.unity', 'Assets/Bad.asset'] }), 'INVALID_GUID')
  }
  failure(await unity(root, 'resources', { paths: [] }), 'INVALID_PATHS')
  failure(await unity('.', 'discover'), 'INVALID_ROOT')
  failure(await unity(root, 'unknown'), 'INVALID_ACTION')
})

test('reject outside roots, traversal and nested junction escapes, resolve internal aliases', async t => {
  const { root, temp } = await fixture(t)
  await junction(join(root, 'Packages'), join(root, 'Assets', 'Escape'))
  await junction(join(root, 'Assets'), join(root, 'Assets', 'Alias'))
  for (const file of ['../Game/Assets/x', 'Assets/../Packages/x', join(temp, 'other'), 'Library/a',
    'Assets/Escape/x', 'Assets/.meta', 'Assets/a.meta.meta', 'Assets/a:ads', 'Assets/Main.unity/new']) {
    failure(await unity(root, 'resources', { paths: [file] }))
  }
  const alias = await unity(root, 'resources', { paths: ['Assets/Alias/Main.unity'] })
  assert.deepEqual(alias.resources, (await unity(root, 'resources', { paths: ['Assets/Main.unity'] })).resources)
})

test('register and select validate each fresh snapshot, including PID reuse', async t => {
  const { root, editor, inspect, rows } = await fixture(t)
  const row = await editor(root)
  const marker = join(root, 'Library', 'EditorInstance.json')
  const before = await readFile(marker, 'utf8')
  const found = await inspect(root, 'discover')
  assert.equal(found.status, 'VERIFIED')
  assert.equal(JSON.stringify(found).includes('commandLine'), false)
  const { instanceId } = found.instances[0]
  for (const action of ['register', 'select']) {
    failure(await inspect(root, action, {}), 'INSTANCE_REQUIRED')
    const result = await inspect(root, action, { instanceId, paths: ['Assets/Main.unity'] })
    assert.deepEqual(result.instance, found.instances[0])
    assert.ok(result.resources.includes(`unity:instance:${instanceId}`))
    assert.equal(result.resources.length, 4)
  }
  row.startedAt = '2026-01-02T00:00:10.000Z'
  failure(await inspect(root, 'select', { instanceId }), 'INSTANCE_MISMATCH')
  rows.length = 0
  failure(await inspect(root, 'register', { instanceId, rows: [row] }), 'INSTANCE_MISMATCH')
  assert.equal((await inspect(root, 'discover')).status, 'STALE_MARKER')
  assert.equal(await readFile(marker, 'utf8'), before)
})

test('a lock file, malformed marker, worker or mismatched live process cannot establish identity', async t => {
  const { root, project, editor, inspect } = await fixture(t)
  const other = await project('Other')
  await mkdir(join(root, 'Temp'))
  await writeFile(join(root, 'Temp', 'UnityLockfile'), '')
  assert.equal((await unity(root, 'discover')).status, 'NO_MARKER')
  const row = await editor(root)
  const command = row.commandLine
  for (const commandLine of [null, 'Unity.exe', `${command} -batchmode`, `${command} -name AssetImportWorker0`,
    `${command} -projectPath "${other}"`, command.replace(root, other)]) {
    row.commandLine = commandLine
    const result = await inspect(root, 'discover')
    assert.equal(result.status, 'EDITOR_MISMATCH')
    assert.deepEqual(result.instances, [])
  }
  row.commandLine = command
  row.executable = join(root, 'Other', 'Unity.exe')
  assert.equal((await inspect(root, 'discover')).status, 'EDITOR_MISMATCH')
  await writeFile(join(root, 'Library', 'EditorInstance.json'), '{')
  failure(await inspect(root, 'discover'), 'INVALID_MARKER')
})
