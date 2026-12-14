import { win32 } from 'node:path'

// Best effort over free text, not a general secret detector. A matching
// delimiter is a better end boundary than whitespace (paths can contain it).
const absoluteStart = String.raw`(?:file:/+|[a-z]:[\\/]|[\\/])`
const delimiters = [['<', '>'], ['"', '"'], ["'", "'"], ['“', '”'], ['‘', '’'], ['「', '」'], ['『', '』'], ['`+', '`+']]
const enclosedPath = new RegExp(delimiters.map(([open, close]) =>
  `(${open})[ \\t]*${absoluteStart}[^\\r\\n]*?(${close})`).join('|'), 'gi')
const barePath = new RegExp(String.raw`(^|[\s"'\x60(<>=\[\]：]|:(?!//))${absoluteStart}[^\s"'\x60<>()[\]，。；]+`, 'gim')
function redactPaths(text) {
  return text.replace(enclosedPath, (...args) => {
    const [open, close] = args.slice(1, -2).filter((part) => part !== undefined)
    return `${open}[path omitted]${close}`
  }).replace(barePath, '$1[path omitted]')
}

export function projectSessionReply(snapshot) {
  const { events, inheritedEventCount } = snapshot
  if (!Array.isArray(events) || !Number.isSafeInteger(inheritedEventCount)
    || inheritedEventCount < 0 || inheritedEventCount > events.length) {
    throw new Error('cannot verify the session transcript boundary')
  }
  let turn
  let text = ''
  let reply
  let files = []
  for (let i = inheritedEventCount; i < events.length; i++) {
    const { type, data } = events[i]
    if (type === 'turn/start') {
      turn = data.turn
      text = ''
    } else if (type === 'assistant/message' && !data.interrupted && turn !== undefined && data.turn === turn) {
      // Do not let a tool-only or reasoning-only message mask visible text.
      const visible = data.message.content.filter((block) => block.type === 'text')
        .map((block) => block.text).join('\n')
      if (visible.trim() !== '') text = visible
    } else if (type === 'turn/end' && turn !== undefined && data.turn === turn) {
      if (data.reason.kind === 'completed' && text !== '') reply = redactPaths(text)
      turn = undefined
    } else if (type === 'deliverables/presented') {
      files = data.files.flatMap(({ path }) => {
        const name = win32.basename(path)
        return name !== '' && name !== '.' && name !== '..' && !/[:\\/]/.test(name) ? [{ name }] : []
      })
    }
  }
  return { ...(reply === undefined ? {} : { reply }), files }
}
