import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { promisify } from 'node:util'

const directories = ['Assets', 'Packages', 'ProjectSettings']
const windows = process.platform === 'win32'
const key = value => windows ? value.toLowerCase() : value
const hash = value => createHash('sha256').update(value).digest('hex').slice(0, 24)
const absolute = value => typeof value === 'string' && path.isAbsolute(value) &&
  (!windows || path.parse(value).root.length > 1)

function reject(code, message) {
  throw Object.assign(new Error(message), { code })
}

async function entry(file) {
  try {
    return await lstat(file)
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

// Unity writes its GUID in the header. Large texture importer settings need no scan.
async function header(file) {
  const info = await entry(file)
  if (!info) return null
  if (!info.isFile()) reject('INVALID_FILE', `Expected a regular file: ${file}`)
  const handle = await open(file, 'r')
  try {
    const { buffer, bytesRead } = await handle.read({ buffer: Buffer.alloc(65536) })
    return buffer.toString('utf8', 0, bytesRead).replace(/^\uFEFF/, '')
  } finally {
    await handle.close()
  }
}

async function inspectProject(root) {
  if (!absolute(root)) reject('INVALID_ROOT', 'Expected an absolute Unity project root')
  const location = await realpath(root)
  const actual = {}
  const linked = []
  for (const name of directories) {
    const dir = path.join(location, name)
    if (name === 'Packages' && !(await entry(dir))) continue
    actual[name] = await realpath(dir)
    if (!(await stat(actual[name])).isDirectory()) reject('INVALID_PROJECT', `Expected a directory: ${dir}`)
    if (key(dir) !== key(actual[name])) linked.push(name)
  }
  const version = await header(path.join(actual.ProjectSettings, 'ProjectVersion.txt'))
  const editorVersion = version?.match(/^m_EditorVersion:[ \t]*(\S+)/m)?.[1]
  if (!editorVersion) reject('INVALID_PROJECT', 'Missing Unity project version')
  return {
    root: location, editorVersion, directories: actual, linked,
    cloneMarker: !!(await entry(path.join(location, '.clone'))),
    worktreeId: hash(key(location)), assetSpace: hash(key(actual.Assets)),
  }
}

// Fixed script: no project path, instance ID or user-provided argument enters PowerShell.
const query = `
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$rows = @(Get-CimInstance Win32_Process -Filter "Name='Unity.exe'" | ForEach-Object {
  [pscustomobject]@{ pid = $_.ProcessId; executable = $_.ExecutablePath;
    startedAt = $_.CreationDate.ToUniversalTime().ToString('o'); commandLine = $_.CommandLine }
})
ConvertTo-Json -InputObject $rows -Compress`

async function localEditors() {
  if (!windows) reject('UNSUPPORTED_PLATFORM', 'Live Unity discovery requires Windows CIM')
  try {
    const shell = path.join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
    const { stdout } = await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', query], {
      timeout: 10000, windowsHide: true, maxBuffer: 1024 * 1024,
    })
    return JSON.parse(stdout.replace(/^\uFEFF/, ''))
  } catch {
    reject('QUERY_FAILED', 'Cannot read local Unity processes via Windows CIM')
  }
}

function projectArgument(commandLine) {
  const args = commandLine?.match(/(?:[^\s"]+|"[^"]*")+/g)?.map(arg => arg.replaceAll('"', '')) ?? []
  if (args.some(arg => /^-(batchmode|assetimportworker)$/i.test(arg) || /^AssetImportWorker\d*$/i.test(arg))) return null
  const flags = args.filter(arg => /^-projectPath$/i.test(arg))
  if (flags.length !== 1) return null
  const root = args[args.indexOf(flags[0]) + 1]
  return absolute(root) ? root : null
}

async function discover(project, queryEditors) {
  const text = await header(path.join(project.root, 'Library', 'EditorInstance.json'))
  if (text === null) return { status: 'NO_MARKER', instances: [] }
  let marker
  try {
    marker = JSON.parse(text)
  } catch {
    reject('INVALID_MARKER', 'Cannot parse Library/EditorInstance.json')
  }
  if (!Number.isSafeInteger(marker?.process_id) || marker.process_id <= 0 ||
      !absolute(marker.app_path)) {
    reject('INVALID_MARKER', 'Invalid editor PID or executable')
  }
  const rows = await queryEditors()
  const process = rows.find(row => row.pid === marker.process_id)
  if (!process) return { status: 'STALE_MARKER', instances: [] }
  const root = projectArgument(process.commandLine)
  if (!root || !process.executable || !/^Unity\.exe$/i.test(path.basename(process.executable)) ||
      !Number.isFinite(Date.parse(process.startedAt)) || marker.version !== project.editorVersion ||
      key(path.normalize(process.executable)) !== key(path.normalize(marker.app_path)) ||
      key(await realpath(root)) !== key(project.root)) {
    return { status: 'EDITOR_MISMATCH', instances: [] }
  }
  const { pid, startedAt, executable } = process
  const instanceId = hash(JSON.stringify([project.worktreeId, pid, startedAt, key(executable)]))
  const instance = { instanceId, root: project.root, pid, startedAt, executable, version: marker.version }
  return { status: 'VERIFIED', instances: [instance] }
}

function relativeTo(root, file) {
  const relative = path.relative(root, file)
  if (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative)) {
    reject('OUTSIDE_PROJECT', 'Path leaves the Unity directory')
  }
  return relative
}

// Resolve the nearest existing ancestor for a proposed creation. Dangling links fail closed.
async function physical(base, relative) {
  let current = path.join(base, relative)
  const tail = []
  while (!(await entry(current))) {
    if (current === base) reject('MISSING_DIRECTORY', `Directory unavailable: ${base}`)
    tail.push(path.basename(current))
    current = path.dirname(current)
  }
  const target = await realpath(current)
  relativeTo(base, target)
  if (tail.length && !(await stat(target)).isDirectory()) reject('INVALID_PATH', 'Parent is not a directory')
  return path.join(target, ...tail.reverse())
}

async function bind(root, project, input) {
  if (typeof input !== 'string' || !input || input.includes('\0') || input.split(/[\\/]/).includes('..')) {
    reject('INVALID_PATH', 'Expected a project path without parent traversal')
  }
  const file = path.resolve(root, input.replaceAll('\\', '/'))
  const [name, ...parts] = relativeTo(root, file).split(path.sep)
  const directory = directories.find(value => key(value) === key(name))
  const base = project.directories[directory]
  if (!base || !parts.length || parts.some(part => /[:\x00-\x1f]|[. ]$/.test(part))) {
    reject('INVALID_PATH', 'Expected a path under Assets, Packages or ProjectSettings')
  }
  const relative = parts.join(path.sep)
  if (directory !== 'Assets') {
    return { kind: directory, path: await physical(base, relative) }
  }
  const asset = relative.replace(/\.meta$/i, '')
  if (!asset || /\.meta$/i.test(asset) || /[. ]$/.test(asset) || asset.endsWith(path.sep)) {
    reject('INVALID_PATH', 'Invalid .meta path')
  }
  const assetPath = await physical(base, asset)
  const metaPath = await physical(base, asset + '.meta')
  if (key(metaPath) !== key(assetPath + '.meta')) reject('INVALID_PATH', 'Asset and metadata must be siblings')
  const text = await header(metaPath)
  let guid = null
  if (text !== null) {
    const fields = text.match(/^guid:[^\r\n]*/gm) ?? []
    guid = fields[0]?.match(/^guid:[ \t]*([a-f\d]{32})[ \t]*$/i)?.[1].toLowerCase()
    if (fields.length !== 1 || !guid || /^0+$/.test(guid)) reject('INVALID_GUID', `Invalid GUID: ${metaPath}`)
  }
  const extension = path.extname(assetPath).toLowerCase()
  const kind = extension === '.unity' ? 'scene' : extension === '.prefab' ? 'prefab' : 'asset'
  return { kind, path: assetPath, metaPath, guid }
}

// The process adapter is supplied by code only. Tool input cannot supply process evidence.
export function createUnityInspector(queryEditors) {
  return async (root, action, input = {}) => {
    try {
      if (!['discover', 'register', 'select', 'resources'].includes(action)) reject('INVALID_ACTION', 'Unknown Unity action')
      if (!input || typeof input !== 'object' || Array.isArray(input)) reject('INVALID_INPUT', 'Expected an input object')
      const project = await inspectProject(root)
      if (action === 'discover') return { ok: true, project, ...await discover(project, queryEditors), resources: [] }
      const resources = new Set()
      let instance
      if (action !== 'resources' || input.instanceId !== undefined) {
        if (typeof input.instanceId !== 'string' || !input.instanceId.trim()) reject('INSTANCE_REQUIRED', 'Specify an instanceId from discover')
        const { instances, status } = await discover(project, queryEditors)
        instance = instances.find(item => item.instanceId === input.instanceId)
        if (!instance) reject('INSTANCE_MISMATCH', `No matching editor for this project (${status})`)
        resources.add(`unity:instance:${instance.instanceId}`)
      }
      const paths = input.paths === undefined ? [] : input.paths
      if (!Array.isArray(paths) || (action === 'resources' && !paths.length)) reject('INVALID_PATHS', 'Expected a nonempty paths array')
      const bindings = new Map()
      for (const file of paths) {
        const binding = await bind(root, project, file)
        bindings.set(key(binding.path), binding)
        resources.add(`path:${binding.path}`)
        if (binding.metaPath) resources.add(`path:${binding.metaPath}`)
        if (binding.guid) resources.add(`unity:guid:${project.assetSpace}:${binding.guid}`)
      }
      return { ok: true, project, ...(instance && { instance }), bindings: [...bindings.values()], resources: [...resources].sort() }
    } catch (error) {
      return { ok: false, code: error.code || 'UNITY_ERROR', message: error.message, resources: [] }
    }
  }
}

const inspect = createUnityInspector(localEditors)

export async function unity(root, action, input = {}) {
  return inspect(root, action, input)
}
