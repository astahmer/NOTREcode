import { assert, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { openPanel, openSession, platform, runPageCommand } from '@notrecode/web-plugin/testing'
import { Effect, Schema } from 'effect'

/**
 * How many elements a browser restyles when one letter changes. A terminal measures each letter it has not drawn yet by
 * putting it in the page and reading its width, so a style rule that reaches the whole page is paid once per letter: on
 * 2026-12-29 that blocked a thread for seconds. The count comes from the browser's own trace, never from a clock.
 */
const human = { id: 'owner', kind: 'human', installation: null }
const messages = 60
const at = Date.UTC(2026, 11, 24)
const thread = {
  format: 'notrecode.threads.export',
  version: 1,
  exportedAt: at,
  thread: {
    id: 'reading',
    title: 'An invented thread',
    project: null,
    createdBy: human,
    createdAt: at - messages * 60_000,
    updatedAt: at,
    archivedAt: null,
    forkedFrom: null,
    importedFrom: null,
  },
  messages: Array.from({ length: messages }, (_, index) => ({
    id: `m${index + 1}`,
    thread: 'reading',
    seq: index + 1,
    author: index % 9 === 0 ? human : { ...human, kind: 'agent', id: 'agent' },
    parts: [{ _tag: 'Text', text: `Message ${index}\n${'Paragraph. '.repeat(30)}` }],
    onBehalfOf: null,
    correlationId: `m${index + 1}`,
    at: at - (messages - index) * 60_000,
  })),
}

const Trace = Schema.Struct({
  traceEvents: Schema.Array(Schema.Struct({ name: Schema.String, args: Schema.optional(Schema.Struct({ elementCount: Schema.optional(Schema.Number) })) })),
})

it.layer(platform, { excludeTestServices: true })(it => {
  it.effect(
    'a letter the terminal measures restyles the letter, not the page',
    () =>
      Effect.gen(function* () {
        const session = yield* openSession('[]', { devArgs: ['--token', 'web-test-owner'], env: { NOTRECODE_WEB_OWNER: '1' } })
        const imported = yield* session.invoke('threads.import', { document: thread, asNew: true })
        const { id } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(imported)
        const page = yield* session.open({ name: 'desktop', width: 1440, height: 800 })
        const meta = (name: string) => Effect.promise(async () => (await page.locator(`meta[name="notrecode-${name}"]`).getAttribute('content')) ?? '')
        yield* invokeOperation({
          server: yield* meta('server'),
          token: yield* meta('token'),
          operation: 'terminal.open',
          input: { thread: id, key: 'one', size: { cols: 80, rows: 24 }, command: 'printf THE-END; exec sleep 600' },
        })
        yield* Effect.promise(() => page.goto(`${new URL(page.url()).origin}/?view=thread&thread=${id}`))
        yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached' }))
        yield* openPanel({ page, kind: 'terminal', params: { thread: id, key: 'one' } })
        // The thread and the terminal side by side, as the page draws them again after a reload.
        const panel = new URL(page.url()).searchParams.get('panel') ?? ''
        yield* runPageCommand({ page, command: 'page.layout.move', input: { panel, to: { _tag: 'Root', edge: 'right' } } })
        yield* Effect.promise(() => page.locator('[data-wb-root][data-wb-saved="true"]').waitFor({ state: 'attached' }))
        yield* Effect.promise(() => page.reload())
        yield* Effect.promise(() => page.locator('.xterm-rows > div', { hasText: 'THE-END' }).waitFor())
        yield* Effect.promise(() => page.locator('[data-part="composer-bar"]').first().waitFor())
        const browser = page.context().browser()
        if (browser === null) return yield* Effect.die('the page has no browser to trace')
        yield* Effect.promise(() => browser.startTracing(page, { categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline'] }))
        const size = yield* Effect.promise(() =>
          page
            .locator('.xterm-width-cache-measure-container > *')
            .first()
            .evaluate((letter: HTMLElement) => {
              for (const text of 'abcdefghij') {
                letter.textContent = text.repeat(32)
                void letter.offsetWidth
              }
              return letter.ownerDocument.querySelectorAll('*').length
            }),
        )
        const buffer = yield* Effect.promise(() => browser.stopTracing())
        const { traceEvents } = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Trace))(buffer.toString())
        const restyled = traceEvents.flatMap(event => (event.name === 'UpdateLayoutTree' ? [event.args?.elementCount ?? 0] : []))
        assert.isAbove(size, 300, 'the thread and the terminal are drawn')
        assert.isAbove(traceEvents.length, 0, 'the browser recorded its work')
        // The caret, a clock or the panel's own frame may restyle a little meanwhile; ten letters on the whole page are over 10,000.
        assert.isBelow(
          restyled.reduce((sum, count) => sum + count, 0),
          1_000,
          `elements restyled for ten letters: ${restyled.join(', ')}`,
        )
        // The canvas gives the width the page itself would, in each weight and slant xterm draws.
        const widths = yield* Effect.promise(() =>
          page.locator('.xterm-width-cache-measure-container > *').evaluateAll((letters: Array<HTMLElement>) => {
            const own = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetWidth')
            return letters.flatMap(letter =>
              ['W', 'i', '.', '0', '\u00e9', '\u2500', '\u2588', '\u2713', '\u25cf', '\u4e00', '\u{1f600}'].map(text => {
                letter.textContent = text.repeat(32)
                return { text, asked: letter.offsetWidth, page: Number(own?.get?.call(letter)) }
              }),
            )
          }),
        )
        assert.lengthOf(widths, 44)
        // One pixel over 32 letters is what rounding can move.
        assert.deepStrictEqual(
          widths.filter(({ asked, page: drawn }) => drawn === 0 || Math.abs(asked - drawn) > 1),
          [],
        )
      }).pipe(Effect.scoped),
    // A server, a browser and a shell start first.
    60_000,
  )
})
