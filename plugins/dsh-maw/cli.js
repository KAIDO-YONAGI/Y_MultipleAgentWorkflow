#!/usr/bin/env node
import { Store } from './store.js'
import { board, renderBoard, operate } from './coordination.js'
import { canonical } from './store.js'
import { setTimeout as pause } from 'node:timers/promises'

// One JSON object, via argv or stdin. All clients use the same storage and rules.
try {
  let json = process.argv[2]
  if (!json) {
    process.stdin.setEncoding('utf8')
    json = ''
    for await (const chunk of process.stdin) json += chunk
  }
  const { root = process.cwd(), owner, action, ...data } = JSON.parse(json)
  if (typeof owner !== 'string' || !owner.trim() || owner.length > 256) throw new Error('An explicit client/session owner is required')
  const store = new Store()
  try {
    if (action === 'watch') {
      const project = canonical(root)
      let last
      do {
        const frame = renderBoard(board(store, project))
        if (frame !== last) {
          if (process.stdout.isTTY) console.clear()
          console.log(frame)
          last = frame
        }
        if (data.once) break
        await pause(1000)
      } while (true)
    } else {
      const result = await operate(store, root, owner, action, data)
      console.log(JSON.stringify(result))
      if (result.ok === false) process.exitCode = 1
    }
  } finally { store.close() }
} catch (error) {
  console.log(JSON.stringify({ ok: false, code: error.code ?? 'MAW_ERROR', message: error.message }))
  process.exitCode = 1
}
