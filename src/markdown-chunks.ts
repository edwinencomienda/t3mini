// A streaming reply is re-rendered ten times a second; parsing all of it each time costs ~12 ms
// for a 30 KB reply. Cut into pieces that parse the same alone, only the last piece changes, so
// the rest come from the parse cache. Used only while a reply streams (a finished reply is
// parsed whole), so a cut that renders slightly differently can only show for a moment.

// Lines that may continue the block before them even after a blank line: list items, quotes,
// tables, footnotes and link definitions, and anything indented (list content, indented code).
const continues = /^(\s|[-*+](\s|$)|\d{1,9}[.)](\s|$)|>|\||\[)/
const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/

// Incremental cache for the streaming reply currently growing by appends: resumes scanning from
// the start of the last chunk instead of re-splitting and rescanning the whole text every tick.
let cachedText = ''
let cachedChunks: string[] = []
let cachedTailStart = 0

function isBlankLine(text: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const c = text.charCodeAt(i)
    if (c !== 32 && c !== 9 && c !== 13) return false
  }
  return true
}

// The text in pieces, cut only before a complete line that starts a new top-level block after a
// blank line, outside fenced code. Joined, the pieces are the text.
export function markdownChunks(text: string): string[] {
  if (text === cachedText && cachedChunks.length) return cachedChunks

  let chunks: string[]
  let chunkStart: number
  let pos: number

  // Streaming fast path: if text grew by appending to the last call, reuse every finished chunk
  // and only scan from the start of the last chunk (guaranteed outside any open fence because a
  // cut never happens inside fenced code).
  if (
    cachedChunks.length > 1 &&
    cachedTailStart > 0 &&
    text.length >= cachedText.length &&
    text.startsWith(cachedText)
  ) {
    chunks = cachedChunks.slice(0, -1)
    chunkStart = cachedTailStart
    pos = cachedTailStart
  } else {
    chunks = []
    chunkStart = 0
    pos = 0
  }

  let fence: string | undefined
  let afterBlank = false
  const len = text.length

  // The last line may still be arriving ("1" becoming "1. item"), so it never starts a piece:
  // only process complete lines that end with '\n'.
  while (pos < len) {
    const nl = text.indexOf('\n', pos)
    if (nl < 0) break
    const blank = isBlankLine(text, pos, nl)
    if (blank) {
      if (fence) afterBlank = false
      else afterBlank = true
      pos = nl + 1
      continue
    }
    const first = text.charCodeAt(pos)
    // Only extract the line slice when needed (fence check or cut check).
    let line: string | undefined
    let marker: RegExpExecArray | null = null
    if (fence || first === 96 || first === 126 || first === 32) {
      line = text.slice(pos, nl)
      marker = fenceLine.exec(line)
    }
    if (fence) {
      if (
        marker &&
        marker[1]![0] === fence[0] &&
        marker[1]!.length >= fence.length &&
        !marker[2]!.trim()
      )
        fence = undefined
      afterBlank = false
      pos = nl + 1
      continue
    }
    if (afterBlank && pos > chunkStart) {
      line ??= text.slice(pos, nl)
      if (!continues.test(line)) {
        chunks.push(text.slice(chunkStart, pos))
        chunkStart = pos
      }
    }
    if (marker) fence = marker[1]
    afterBlank = false
    pos = nl + 1
  }

  chunks.push(text.slice(chunkStart))
  cachedText = text
  cachedChunks = chunks
  cachedTailStart = chunkStart
  return chunks
}
