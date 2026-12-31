import { assert, describe, it } from '@effect/vitest'
import { Schema } from 'effect'
import { ScreenOutputMismatch, ScreenSpecs } from '../src/tui.ts'

/**
 * krt-7: `ScreenSpecs.decode` is the one decode about sixty screen specs run on a remote operation's answer. A server on
 * another version answers a shape the screen does not declare, and a plain `Error` there reaches the TUI as a red line of
 * Schema jargon with no next step. It throws a `ScreenOutputMismatch` instead: tagged, `Error`-shaped for the one surface
 * that prints `message`, and carrying the upgrade the person can run.
 */

/** A screen row as the specs declare it: enough to make a drifted answer fail to decode. */
const RowKey = Schema.Struct({ thread: Schema.String })

/** What `decode` threw, or nothing when it answered: a failure of another kind is the caller's bug, not this screen's. */
const caught = (decode: () => void): ScreenOutputMismatch | undefined => {
  try {
    decode()
    return undefined
  } catch (error) {
    if (error instanceof ScreenOutputMismatch) return error
    throw error
  }
}

describe('a screen whose operation output drifted', () => {
  it('throws a tagged ScreenOutputMismatch that carries the upgrade, not a bare Error', () => {
    const error = caught(() => ScreenSpecs.decode(RowKey, { wrong: 1 }))
    assert.ok(error !== undefined, 'a drifted answer is refused instead of decoded')
    assert.strictEqual(error._tag, 'ScreenOutputMismatch')
    assert.strictEqual(error.hint, 'update the client and the server to the same version')
    // The TUI's one-line error row reads `message`, so the sentence a person sees stays the one its tests pin.
    assert.ok(error instanceof Error, 'the mismatch stays an Error, so a surface printing `message` shows it')
    assert.include(error.message, 'the operation output does not match the screen')
  })

  it('decodes an answer that does match the screen, so the sixty specs keep their synchronous call', () => {
    assert.deepStrictEqual(ScreenSpecs.decode(RowKey, { thread: 'threads.demo' }), { thread: 'threads.demo' })
    assert.strictEqual(
      caught(() => ScreenSpecs.decode(RowKey, { thread: 'threads.demo' })),
      undefined,
    )
  })
})
