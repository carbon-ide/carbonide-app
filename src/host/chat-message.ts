import { statSync, type Stats } from 'node:fs'
import { basename } from 'node:path'
import type { AdapterAttachment } from '../shared/adapters'
import { attachmentsProblem, type ChatFile, type ChatMessage } from '../shared/chat'

/** The image types that every vendor takes as an image. The agent opens any other file by its path. */
const SENT_AS_IMAGE = /\.(png|jpe?g|gif|webp)$/i

export type PreparedMessage = { prompt: string; attachments: AdapterAttachment[] }

/**
 * Turns a message into what an adapter takes. Files are checked again here, because one can be gone or replaced since
 * the user attached it.
 */
export function prepareMessage(
  message: ChatMessage,
  takesImages: boolean
): ({ ok: true } & PreparedMessage) | { ok: false; error: string } {
  const files: ChatFile[] = []
  for (const { kind, path } of message.attachments ?? []) {
    const name = basename(path) || path
    let stat: Stats | undefined
    try {
      stat = statSync(path, { throwIfNoEntry: false })
    } catch {
      // For example a folder without permission, or a network drive that is gone.
      return { ok: false, error: `${name} could not be read. Remove it from the message or attach it again.` }
    }
    if (!stat || (kind === 'folder' ? !stat.isDirectory() : !stat.isFile())) {
      return { ok: false, error: `${name} is no longer there. Remove it from the message or attach it again.` }
    }
    files.push({ kind, path, name, size: kind === 'folder' ? 0 : stat.size })
  }
  const problem = attachmentsProblem(files)
  if (problem) {
    return { ok: false, error: problem }
  }
  const asImage = (file: ChatFile): boolean => takesImages && file.kind === 'image' && SENT_AS_IMAGE.test(file.path)
  const lines = files
    .filter((file) => !asImage(file))
    .map((file) => `Attached ${file.kind === 'folder' ? 'folder' : 'file'}: ${file.path}`)
  return {
    ok: true,
    prompt: [message.prompt, message.context, lines.join('\n')].filter(Boolean).join('\n\n'),
    attachments: files.filter(asImage).map(({ path }) => ({ kind: 'image', path }))
  }
}
