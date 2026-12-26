/** A text area has only `\n`, so a text has to look like this to be compared with it. */
export function toEditor(text: string): string {
  return text.replace(/\r\n?/g, '\n')
}

/** Gives an edited text the line ends that the file had, or an edit of one line would change all of them. */
export function fromEditor(text: string, crlf: boolean): string {
  return crlf ? text.replace(/\n/g, '\r\n') : text
}

export function hasCrlf(text: string): boolean {
  const first = text.indexOf('\n')
  return first > 0 && text[first - 1] === '\r'
}
