import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { Effect } from 'effect'
import { inboxList, notificationsTerminal } from '../src/contracts.ts'
import { makeInboxPlugin, makeOscScanner, scanOsc, type TerminalNotification } from '../src/index.ts'
import { alice, aliceRef, claude, createThread, database } from './harness.ts'

const esc = '\u001b'
const bel = '\u0007'
const st = `${esc}\\`

/** Feeds `input` in one chunk (`cut` 0) or two cut at `cut`, gathering everything the scanner said. */
const feedOsc = (input: string, cut: number) => {
  const scanner = makeOscScanner()
  let text = ''
  const notifications: Array<TerminalNotification> = []
  for (const chunk of cut <= 0 ? [input] : [input.slice(0, cut), input.slice(cut)]) {
    const result = scanner.push(chunk)
    text += result.text
    notifications.push(...result.notifications)
  }
  return { text, notifications }
}

describe('terminal notification escapes', () => {
  it('reads OSC 9, OSC 777 and OSC 99 and strips them from the text', () => {
    const result = scanOsc(`build ${esc}]9;tests passed${bel}done\n${esc}]777;notify;Deploy;prod is live${st}x${esc}]99;i=1:d=1:p=title;Hello${st}`)
    assert.strictEqual(result.text, 'build done\nx')
    assert.deepStrictEqual(result.notifications, [
      { code: 9, title: '', body: 'tests passed' },
      { code: 777, title: 'Deploy', body: 'prod is live' },
      { code: 99, title: 'Hello', body: '' },
    ])
    assert.strictEqual(result.pending, '')
  })

  it('keeps other OSC sequences, ConEmu progress and plain escapes untouched', () => {
    const title = `${esc}]0;window title${bel}`
    const link = `${esc}]8;;https://example.com${st}link${esc}]8;;${st}`
    const progress = `${esc}]9;4;1;50${bel}`
    const color = `${esc}[31mred${esc}[0m`
    const input = `${title}${link}${progress}${color}`
    const result = scanOsc(input)
    assert.strictEqual(result.text, input)
    assert.deepStrictEqual(result.notifications, [])
  })

  it('joins a sequence split across chunks, one byte at a time, and holds an unterminated one', () => {
    const scanner = makeOscScanner()
    const input = `a${esc}]777;notify;Split;over chunks${st}b`
    let text = ''
    const found = []
    for (const char of input) {
      const result = scanner.push(char)
      text += result.text
      found.push(...result.notifications)
    }
    assert.strictEqual(text, 'ab')
    assert.deepStrictEqual(found, [{ code: 777, title: 'Split', body: 'over chunks' }])

    const held = scanner.push(`c${esc}]9;half`)
    assert.strictEqual(held.text, 'c')
    assert.strictEqual(scanner.pending(), `${esc}]9;half`)
    const rest = scanner.push(` done${bel}d`)
    assert.deepStrictEqual(rest, { text: 'd', notifications: [{ code: 9, title: '', body: 'half done' }], ends: [14] })
  })

  it('assembles kitty chunks by id, decodes base64 and ignores non-text payloads', () => {
    const body = btoa('from base64')
    const result = scanOsc(`${esc}]99;i=7:d=0;Build${st}${esc}]99;i=7:d=0:p=body;all ${st}${esc}]99;i=7:p=body:e=1;${body}${st}${esc}]99;i=8:p=icon;x${st}`)
    assert.strictEqual(result.text, '')
    assert.deepStrictEqual(result.notifications, [{ code: 99, title: 'Build', body: 'all from base64' }])
  })

  it('flushes an unterminated sequence as text when the stream ends, and passes a runaway one through', () => {
    const scanner = makeOscScanner()
    assert.strictEqual(scanner.push(`x${esc}]9;never ends`).text, 'x')
    assert.strictEqual(scanner.flush(), `${esc}]9;never ends`)
    const runaway = `${esc}]9;${'y'.repeat(9_000)}`
    assert.strictEqual(scanOsc(runaway).text, runaway)
  })

  it('keeps an over-cap sequence as text however its terminator is split from it', () => {
    const oversized = `${esc}]9;${'z'.repeat(8_900)}${bel}`
    const whole = scanOsc(oversized)
    assert.strictEqual(whole.text, oversized)
    assert.deepStrictEqual(whole.notifications, [], 'a sequence over the cap is not a notification')

    const split = feedOsc(oversized, 4_000)
    assert.strictEqual(split.text, oversized, 'the same frame is the same text whether or not the terminator was in the chunk')
    assert.deepStrictEqual(split.notifications, [])
  })

  it('caps the frame rather than the chunk: on the cap it is a notification, one byte over it is text, at every split', () => {
    // `ESC ] 9 ;` is four bytes, so 8_188 bytes of body put the frame exactly on the 8 KiB cap.
    const frame = (length: number) => `${esc}]9;${'y'.repeat(length)}${bel}`
    const atCap = frame(8_188)
    const oneOver = frame(8_189)
    const body = 'y'.repeat(8_188)
    const valid = `${esc}]777;notify;Build;green${st}`
    for (const cut of [0, 1, 2, 4_096, atCap.length - 1]) {
      const inside = feedOsc(atCap, cut)
      assert.strictEqual(inside.text, '', `cut ${cut}: a frame on the cap is stripped`)
      assert.deepStrictEqual(inside.notifications, [{ code: 9, title: '', body }], `cut ${cut}: a frame on the cap notifies`)
      const outside = feedOsc(oneOver, cut)
      assert.strictEqual(outside.text, oneOver, `cut ${cut}: one byte over the cap stays text`)
      assert.deepStrictEqual(outside.notifications, [], `cut ${cut}: one byte over the cap notifies nothing`)

      // The oversized frame keeps scanning: the short notification after it is still read, and only it.
      const recovered = feedOsc(`before ${oneOver}after ${valid}`, cut)
      assert.strictEqual(recovered.text, `before ${oneOver}after `, `cut ${cut}: text either side of an oversized frame is kept`)
      assert.deepStrictEqual(recovered.notifications, [{ code: 777, title: 'Build', body: 'green' }], `cut ${cut}: the next valid frame still notifies`)
    }
  })
})

describe('notifications.terminal', () => {
  it.live('records each notification with its source and thread for the human behind the caller', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), makeInboxPlugin()])
      const thread = yield* createThread(kernel)
      const agentForAlice = { ...claude, participant: { ...claude.participant, onBehalfOf: alice.participant } }
      const recorded = yield* kernel
        .invoke(notificationsTerminal, {
          source: { kind: 'shell', id: 'pnpm test' },
          thread: thread.id,
          notifications: [
            { title: '', body: 'tests passed' },
            { title: 'Deploy', body: '' },
          ],
        })
        .pipe(withInvocation(agentForAlice))
      assert.deepStrictEqual(
        recorded.items.map(item => ({ title: item.title, body: item.body, source: item.source, thread: item.thread, participant: item.participant })),
        [
          { title: 'shell pnpm test', body: 'tests passed', source: { kind: 'shell', id: 'pnpm test' }, thread: thread.id, participant: aliceRef },
          { title: 'Deploy', body: 'Deploy', source: { kind: 'shell', id: 'pnpm test' }, thread: thread.id, participant: aliceRef },
        ],
      )
      const listed = yield* kernel.invoke(inboxList, { thread: thread.id }).pipe(withInvocation(alice))
      assert.strictEqual(listed.items.length, 2)
      assert.deepStrictEqual(listed.items[0]?.source, { kind: 'shell', id: 'pnpm test' })

      const nobody = yield* kernel
        .invoke(notificationsTerminal, { source: { kind: 'process', id: 'web' }, notifications: [{ title: 'x', body: 'y' }] })
        .pipe(withInvocation(claude))
      assert.deepStrictEqual(nobody.items, [], 'an agent with no human behind it notifies nobody')
    }).pipe(Effect.provide(database)),
  )

  it.live('records nothing when terminalNotifications is off', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin, runsPlugin(), makeInboxPlugin({ terminalNotifications: false })])
      const recorded = yield* kernel
        .invoke(notificationsTerminal, { source: { kind: 'process', id: 'web' }, notifications: [{ title: 'Ready', body: 'listening' }] })
        .pipe(withInvocation(alice))
      assert.deepStrictEqual(recorded.items, [])
      assert.deepStrictEqual((yield* kernel.invoke(inboxList, {}).pipe(withInvocation(alice))).items, [])
    }).pipe(Effect.provide(database)),
  )
})
