// Reading a message body from a file, for `send_session_message({ message_file })`.
//
// The file is the message: the text is handed to the delivery path exactly as it
// sits on disk — no header of its own, no marker line, no trimming, no
// re-wrapping. Everything this module adds is a REFUSAL, and every refusal names
// the absolute path it resolved to, because "the command landed in the real repo"
// is the failure mode a half-resolved relative path produces.
//
// Only `node:` built-ins are allowed here (see AGENTS.md): this plugin is
// `link:`ed into profiles that ship no `node_modules`.
import { readFileSync, statSync } from 'node:fs'
import { resolve as resolvePath } from 'node:path'

/**
 * The ceiling for a file body, in bytes.
 *
 * Deliberately larger than `config.maxBytes` (the inline `message` budget): a
 * document on disk is a different thing from a sentence typed into a tool call.
 * It is a separate constant rather than a config key so the number a reader sees
 * in the docs is the number the code enforces.
 */
export const MESSAGE_FILE_MAX_BYTES = 256 * 1024

/**
 * The absolute path a caller's argument names.
 *
 * Absolute arguments pass through untouched; relative ones resolve against the
 * CALLER's cwd (the session's own working directory), never against the Host
 * process's cwd — those are different directories and the difference is exactly
 * what makes a relative path dangerous.
 */
export function resolveMessageFilePath(filePath, cwd) {
  if (typeof filePath !== 'string' || filePath.trim() === '') {
    throw new Error('message_file must be a path to a UTF-8 text file')
  }
  const base = typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
  return resolvePath(base, filePath)
}

const inspected = (resolved, error) => {
  const code = error?.code
  if (code === 'ENOENT') return new Error(`message_file does not exist: ${resolved}`)
  if (code === 'ENOTDIR') return new Error(`message_file is not a file (a path component is not a directory): ${resolved}`)
  if (code === 'EACCES' || code === 'EPERM') return new Error(`message_file cannot be read (permission denied): ${resolved}`)
  return new Error(`message_file cannot be inspected (${code ?? String(error?.message ?? error)}): ${resolved}`)
}

/**
 * Read a message body from a file.
 *
 * Returns `{ text, path, bytes }`; `path` is always the resolved absolute path so
 * the caller can report where the message came from. Throws an Error with a
 * user-readable sentence for every refusal — nothing degrades silently, and an
 * unreadable or unusable file is never delivered as an empty message.
 */
export function readMessageFile(filePath, options = {}) {
  const maxBytes = Number.isFinite(options.maxBytes) ? options.maxBytes : MESSAGE_FILE_MAX_BYTES
  const resolved = resolveMessageFilePath(filePath, options.cwd)

  let stat
  try {
    // `statSync` follows links on purpose: a junction pointing at a directory is
    // a directory for this purpose, and must be refused as one.
    stat = statSync(resolved)
  } catch (error) {
    throw inspected(resolved, error)
  }

  if (typeof stat.isFile === 'function' && !stat.isFile()) {
    if (typeof stat.isDirectory === 'function' && stat.isDirectory()) {
      throw new Error(`message_file is a directory, not a file: ${resolved}`)
    }
    throw new Error(`message_file is not a regular file: ${resolved}`)
  }
  // Check the byte count the filesystem reports before reading, so a huge file is
  // never loaded into memory just to be rejected.
  if (Number.isFinite(stat.size) && stat.size > maxBytes) {
    throw new Error(`message_file is too large: ${stat.size} bytes (the limit is ${maxBytes} bytes): ${resolved}`)
  }

  let buffer
  try {
    buffer = readFileSync(resolved)
  } catch (error) {
    throw inspected(resolved, error)
  }

  const bytes = buffer.length
  // Re-checked after the read: the file may have grown in between.
  if (bytes > maxBytes) {
    throw new Error(`message_file is too large: ${bytes} bytes (the limit is ${maxBytes} bytes): ${resolved}`)
  }
  if (bytes === 0) throw new Error(`message_file is empty (0 bytes): ${resolved}`)
  if (buffer.includes(0)) throw new Error(`message_file is not a text file (it contains a NUL byte): ${resolved}`)

  return { text: buffer.toString('utf8'), path: resolved, bytes }
}
