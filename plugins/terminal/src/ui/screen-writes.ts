/**
 * The most text one write hands to xterm. It gives the page a turn every 12 ms, but only between two writes: the saved
 * output a reload replays (up to 256 KB) in a single write was one task, seconds long when the output held many line
 * inserts or links. 32, because a piece is never interrupted: 256 costly characters still took up to 180 ms. A cut inside
 * an escape or a surrogate pair is safe: xterm keeps both open until the next write.
 */
export const maxWriteChars = 32

/**
 * Hands text to xterm in order, each piece once the one before is parsed. xterm goes on with what it was given after it is
 * disposed, so the rest waits here, where `stop` drops it.
 */
export const pieceWriter = (terminal: { readonly write: (text: string, parsed: () => void) => void }) => {
  let waiting = ''
  let at = 0
  let writing = false
  const next = () => {
    writing = at < waiting.length
    if (!writing) return
    const piece = waiting.slice(at, at + maxWriteChars)
    at += maxWriteChars
    terminal.write(piece, next)
  }
  return {
    write: (text: string) => {
      waiting = waiting.slice(at) + text
      at = 0
      if (!writing) next()
    },
    stop: () => {
      waiting = ''
      at = 0
    },
  }
}
