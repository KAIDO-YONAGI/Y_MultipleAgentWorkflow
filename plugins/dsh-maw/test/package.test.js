import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { diffSkill } from '../scripts/sync-skill.mjs'

const pkg = fileURLToPath(new URL('../package.json', import.meta.url))
const patch = fileURLToPath(new URL('../cordis.patch.yml', import.meta.url))

test('packaged skill copy matches the repository source of truth', async () => {
  const drift = await diffSkill()
  assert.deepEqual(drift.missing, [], 'packaged skill is missing source files')
  assert.deepEqual(drift.changed, [], 'packaged skill differs; run npm run sync:skill')
  assert.deepEqual(drift.extra, [], 'packaged skill has files absent from the source')
})

test('bundle identity matches the package name for marketplace installs', async () => {
  const manifest = JSON.parse(await readFile(pkg, 'utf8'))
  const row = (await readFile(patch, 'utf8')).split('\n').find(line => line.includes('name:'))
  assert.match(row, new RegExp(`'${manifest.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`))
  assert.equal(manifest.private, false)
  assert.match(manifest.engines.dsh, /0\.2\.2-rc\.5/)
  assert.ok(manifest.files.includes('skills/**'))
  const client = await readFile(new URL('../client.js', import.meta.url), 'utf8')
  assert.match(client, new RegExp(`id: '${manifest.name}'`))
})
