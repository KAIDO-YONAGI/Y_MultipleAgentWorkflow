#!/usr/bin/env node
// Regenerate the packaged Skill copy from the repository source of truth.
// The package must be self-contained: a GitHub or npm install has no ../../src.
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const pkg = join(here, '..')
const source = join(pkg, '..', '..', 'src', 'skills', 'multiple-agent-workflow-config')
const target = join(pkg, 'skills', 'multiple-agent-workflow-config')
const marker = join(target, '.generated-from')

export async function syncSkill() {
  await rm(join(pkg, 'skills'), { recursive: true, force: true })
  await mkdir(target, { recursive: true })
  await cp(source, target, { recursive: true })
  const files = await list(target)
  await writeFile(marker, 'src/skills/multiple-agent-workflow-config\n', 'utf8')
  return files
}

async function list(root, current = root) {
  const entries = await readdir(current, { withFileTypes: true })
  const out = []
  for (const entry of entries) {
    const path = join(current, entry.name)
    if (entry.isDirectory()) out.push(...await list(root, path))
    else out.push(relative(root, path).split(sep).join('/'))
  }
  return out.sort()
}

/** Files whose packaged content differs from the source, as slash-separated paths. */
export async function diffSkill() {
  const files = await list(source)
  const packaged = await list(target).catch(() => [])
  const missing = new Set(files.filter(file => !packaged.includes(file)))
  const changed = new Set()
  for (const file of files.filter(file => !missing.has(file))) {
    const a = await readFile(join(source, file))
    const b = await readFile(join(target, file))
    if (!a.equals(b)) changed.add(file)
  }
  const extra = packaged.filter(file => file !== '.generated-from' && !files.includes(file))
  return { missing: [...missing], changed: [...changed], extra }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const files = await syncSkill()
  console.log(`packaged ${files.length} files from ${source}`)
}
