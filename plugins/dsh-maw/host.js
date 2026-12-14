import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { join, sep } from 'node:path'
import { canonical } from './store.js'
import { finish, occupiedDirectories } from './cleanup.js'
import { board, enabledRoots, renderBoard, setEnabled } from './coordination.js'

export const bundle = fileURLToPath(new URL('.', import.meta.url))
// A marketplace or npm install is self-contained and reads the packaged copy.
// A repository checkout may still use the single source of truth under src/.
export const source = (() => {
  const packaged = fileURLToPath(new URL('skills/multiple-agent-workflow-config/', import.meta.url))
  const checkout = fileURLToPath(new URL('../../src/skills/multiple-agent-workflow-config/', import.meta.url))
  return existsSync(join(packaged, 'SKILL.md')) ? packaged : checkout
})()

// Use the canonical checkout so template and reference paths stay valid.
export function registerSkills(skills) {
  const path = join(source, 'SKILL.md')
  const raw = readFileSync(path, 'utf8')
  const parts = /^---\r?\nname: ([\w-]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/.exec(raw)
  if (!parts) throw new Error('MAW: invalid canonical Skill metadata')
  skills.register({ name: parts[1], description: parts[2], path, source: 'runtime',
    content: raw.slice(parts[0].length), resourceBase: { kind: 'directory', path: source } })
  skills.register({ name: 'maw-coordinate', source: 'runtime',
    description: 'MAW 协调冲突、转交、工作树交付、Unity 资源与跨客户端租约。',
    content: readFileSync(join(bundle, 'docs', 'coordinate.md'), 'utf8'),
    resourceBase: { kind: 'directory', path: bundle } })
}

export function registerCommand(ctx, store, fixed = []) {
  ctx.commands.register({ name: 'maw', description: 'MAW · 项目队列与收尾检查，支持 on / off / audit / finish',
    handler({ agent, rawInput }) {
      try {
        const cwd = canonical(ctx.workingDirectory.get(agent.session))
        const op = rawInput.trim()
        if (op === 'on' || op === 'off') setEnabled(store, cwd, op === 'on')
        const matched = [...fixed, ...enabledRoots(store)].sort((a,b) => b.length - a.length)
          .find(path => cwd === path || cwd.startsWith(path.endsWith(sep) ? path : path + sep))
        const root = matched ?? cwd
        if (op === 'audit' || op === 'finish') {
          return finish(store, root, String(agent.id), { cwd, occupied: op === 'finish' ? occupiedDirectories(ctx) : [], cleanup: op === 'finish' })
            .then(report => ({ kind: 'success', text: JSON.stringify(report, null, 2) }), error => ({ kind: 'error', text: error.message }))
        } else if (op && !['status', 'on', 'off'].includes(op)) return { kind: 'error', text: '/maw [on | off | status | audit | finish]' }
        const data = board(store, root, String(agent.id))
        data.enabled = !!matched
        const source = fixed.includes(root) ? '固定配置 roots' : matched ? '在该目录使用 /maw off' : '使用 /maw on 开启'
        return { kind: 'success', text: `${renderBoard(data)}\n${root} · ${source}\n${agent.id}` }
      } catch (error) { return { kind: 'error', text: error.message } }
    } })
}
