export type FilePlace = { path: string; line: number | null }

export type TextPart = string | ({ label: string } & FilePlace)

const CODE_FILE =
  /\.(?:[cm]?[jt]sx?|json|mdx?|markdown|s?css|less|html?|ya?ml|toml|csv|txt|py|rb|go|rs|java|kt|swift|sql|prisma|graphql|sh|svg|png|pdf|zip|lock)$/i

/** A Markdown link, or a name in backticks. */
const CANDIDATE = /\[([^\]\n]+)\]\(<?([^)>\n]+?)>?\)|`([^`\s]+)`/g

/** Reads `path`, `path:12`, `path:12:3` and `path#L12`. Null for a web address and for a text that names no file. */
function placeOf(target: string, isLink: boolean): FilePlace | null {
  const [, named = '', line, hashLine] = /^(.*?)(?::(\d+)(?:[:-]\d+)?|#L(\d+)(?:-L?\d+)?)?$/.exec(target) ?? []
  let path = named.replace(/^file:\/\//, '')
  if (!path || /^[a-z][a-z0-9+.-]+:/i.test(path) || path.startsWith('#')) {
    return null
  }
  if (isLink) {
    try {
      path = decodeURI(path)
    } catch {
      // A name with a percent sign of its own.
    }
  } else if (!CODE_FILE.test(path) || /[*{}()<>|]/.test(path)) {
    // A text in backticks is mostly code, so only a clear file name counts.
    return null
  }
  return { path, line: Number(line ?? hashLine) || null }
}

/** Finds the files that a message of the agent names. Everything else stays as it was written. */
export function fileLinks(text: string): TextPart[] {
  const parts: TextPart[] = []
  let end = 0
  for (const match of text.matchAll(CANDIDATE)) {
    const [whole, label, target, code] = match
    const place = placeOf(target ?? code ?? '', target !== undefined)
    if (place) {
      parts.push(text.slice(end, match.index), { label: label ?? code ?? place.path, ...place })
      end = match.index + whole.length
    }
  }
  return [...parts, text.slice(end)].filter((part) => part !== '')
}
