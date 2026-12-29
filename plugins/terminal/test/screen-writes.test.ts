import { assert, describe, it } from '@effect/vitest'
import { maxWriteChars, pieceWriter } from '../src/ui/screen-writes.ts'

/** Takes pieces as xterm does: kept in a queue, `parse` takes the oldest and tells the writer. */
const screen = () => {
  const queue: Array<{ readonly text: string; readonly parsed: () => void }> = []
  const taken: Array<string> = []
  const parse = () => {
    const piece = queue.shift()
    if (piece === undefined) return false
    taken.push(piece.text)
    piece.parsed()
    return true
  }
  return { taken, parse, write: (text: string, parsed: () => void) => void queue.push({ text, parsed }) }
}

describe('what the terminal writes to its screen', () => {
  it('is cut in small pieces that together are the same text, a later write after an earlier one', () => {
    const terminal = screen()
    const writer = pieceWriter(terminal)
    const replay = 'a long line \u001b[31mred\u001b[0m '.repeat(500)
    writer.write(replay)
    for (let turn = 0; turn < 5; turn += 1) terminal.parse()
    writer.write('the answer')
    while (terminal.parse());
    assert.strictEqual(terminal.taken.join(''), `${replay}the answer`)
    assert.isAtMost(Math.max(...terminal.taken.map(piece => piece.length)), maxWriteChars)
    writer.write('one more')
    while (terminal.parse());
    assert.strictEqual(terminal.taken.at(-1), 'one more', 'the screen takes text again once it was idle')
  })

  it('ends with the piece in hand when the terminal closes midway', () => {
    const terminal = screen()
    const writer = pieceWriter(terminal)
    writer.write('x'.repeat(maxWriteChars * 100))
    for (let turn = 0; turn < 5; turn += 1) terminal.parse()
    writer.stop()
    while (terminal.parse());
    assert.lengthOf(terminal.taken, 6)
  })
})
