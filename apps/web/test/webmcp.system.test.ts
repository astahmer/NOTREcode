import { assert, describe, it } from '@effect/vitest'
import { pageCallOp } from '@notrecode/webmcp/contracts'
import { click, openMenu, openSession, pageCaller, pairedTools, platform, seeAttached, type Viewport, webmcpBrowser } from '@notrecode/web-testing'
import { Effect, Schema } from 'effect'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const variants: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const State = Schema.Struct({
  connection: Schema.String,
  overlays: Schema.Struct({ palette: Schema.Boolean, picker: Schema.Boolean, settings: Schema.Boolean, sidebar: Schema.Boolean }),
  layout: Schema.Struct({
    focusedGroup: Schema.NullOr(Schema.String),
    menu: Schema.NullOr(Schema.String),
    phone: Schema.Boolean,
    groups: Schema.Array(
      Schema.Struct({ id: Schema.String, active: Schema.String, panels: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })) }),
    ),
  }),
  kinds: Schema.Array(Schema.Struct({ id: Schema.String })),
})
const stateOf = (answer: { readonly structuredContent: unknown }) => Schema.decodeUnknownSync(State)(answer.structuredContent)
const SentMessage = Schema.Struct({ id: Schema.String, correlationId: Schema.String })
const CreatedThread = Schema.Struct({ id: Schema.String })
const Shown = Schema.Struct({ thread: Schema.Struct({ panel: Schema.String, threadId: Schema.String }) })

describe('webmcp: agents drive the real web UI through its tools', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'registers page actions and exposed operations, and runs them through the shell update and the kernel',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Noted.'] }]), {
            browserArgs: webmcpBrowser,
            env: { NOTRECODE_WEB_SECOND_PARTICIPANT: 'other-person', NOTRECODE_WEB_SECOND_TOKEN: WallClock.randomId() },
          })
          for (const viewport of variants) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `webmcp-${viewport.name}-${name}.png`)
            const { call, list, pairing, request } = yield* pairedTools(page, viewport)
            const names = (yield* list).map(tool => tool.name)
            for (const expected of ['page.thread.open', 'page.settings.open', 'page.palette.open', 'page.layout.close', 'tools.call'])
              assert.include(names, expected, `${expected} is a tool`)
            assert.notInclude(names, 'page.composer.send')
            assert.isFalse((yield* request(pageCallOp.id, { pairing: WallClock.randomId(), tool: 'page.state' })).ok, 'never substitutes a different target')
            if (viewport.width >= 768) {
              const other = yield* open(viewport, { as: 'other-person' })
              const foreign = yield* pageCaller(other)
              assert.isFalse((yield* foreign(pageCallOp.id, { pairing, tool: 'page.state' })).ok, 'a different participant cannot drive the owner tab')
              yield* Effect.promise(() => other.close())
            }
            assert.notInclude(names, 'demo.write', 'an operation the server does not expose is not a tool')

            const initial = stateOf(yield* call('page.state'))
            assert.strictEqual(initial.connection, 'connected')
            assert.include(
              initial.kinds.map(kind => kind.id),
              'usage',
              'page.state lists the registered panel kinds',
            )

            // Page actions run the shell's own Messages: the layout opens a panel, splits, and the DOM follows.
            const opened = stateOf(yield* call('page.layout.open', { kind: 'usage' }))
            const usage = opened.layout.groups.flatMap(group => group.panels).find(panel => panel.kind === 'usage')
            assert.isDefined(usage, 'the usage panel is in the layout')
            yield* seeAttached(page, `[data-wb-body="${usage?.id ?? ''}"]`)
            if (viewport.width < 768) {
              // A phone's layout menu is a command: opened by name, read back from page.state, closed by name again.
              const listed = stateOf(yield* call('page.layout.menu', { menu: 'add:left' }))
              assert.strictEqual(listed.layout.menu, 'add:left')
              assert.isTrue(listed.layout.phone)
              assert.isNull(stateOf(yield* call('page.layout.menu', { menu: null })).layout.menu)
            }
            if (viewport.width >= 768) {
              // A second thread's tab in the thread group (a side dock is a group too), then split it off.
              const main = opened.layout.groups.find(group => group.panels.some(panel => panel.kind === 'thread'))
              const threadTabs = (state: typeof opened) =>
                state.layout.groups.flatMap(group => group.panels).flatMap(panel => (panel.kind === 'thread' ? [panel.id] : []))
              const other = Schema.decodeUnknownSync(CreatedThread)((yield* call('threads.create', { title: `Split ${viewport.name}` })).structuredContent)
              const second = stateOf(
                yield* call('page.layout.open', { kind: 'thread', params: { threadId: other.id }, to: { _tag: 'Center', group: main?.id ?? '' } }),
              )
              const fresh = threadTabs(second).find(id => !threadTabs(opened).includes(id))
              assert.isDefined(fresh, 'page.layout.open made a second thread tab')
              const groupsBefore = yield* Effect.promise(() => page.locator('[data-wb-group]').count())
              const split = stateOf(yield* call('page.layout.command', { command: 'splitRight', panel: fresh ?? '' }))
              assert.strictEqual(split.layout.groups.length, second.layout.groups.length + 1, 'splitRight made one more group')
              yield* Effect.promise(() => page.locator('[data-wb-group]').nth(groupsBefore).waitFor())
              yield* shoot('01-split-by-agent')
            }

            const palette = stateOf(yield* call('page.palette.open', { query: 'thread' }))
            assert.isTrue(palette.overlays.palette, 'the palette is open')
            yield* Effect.promise(() => page.locator('#palette-input').waitFor())
            assert.strictEqual(yield* Effect.promise(() => page.locator('#palette-input').inputValue()), 'thread')
            yield* shoot('02-palette-by-agent')
            assert.isFalse(stateOf(yield* call('page.overlays.dismiss')).overlays.palette, 'Escape-equivalent closed it')

            // A destructive page action needs its confirmation; a bad input is refused with the reason.
            const unconfirmed = yield* call('page.layout.reset', {})
            assert.isTrue(unconfirmed.isError, 'reset without confirm is refused')
            assert.include(unconfirmed.content[0]?.text ?? '', 'confirm')

            // Exposed operations run as the page's participant, through the kernel, marked `webmcp:` for traces.
            const thread = Schema.decodeUnknownSync(CreatedThread)((yield* call('threads.create', { title: `Agent ${viewport.name}` })).structuredContent)
            const sent = Schema.decodeUnknownSync(SentMessage)(
              (yield* call('messages.send', { thread: thread.id, parts: [{ _tag: 'Text', text: 'written by an agent' }] })).structuredContent,
            )
            assert.match(sent.correlationId, /^webmcp:messages\.send:[a-f0-9-]+$/u, 'the call carries the webmcp correlation id')
            const refused = yield* call('messages.send', { thread: thread.id, parts: [] })
            assert.isTrue(refused.isError, 'the server still validates the input')

            // The thread the agent made opens through a page action, and the timeline shows the agent's message.
            // On a phone one panel shows at a time and the usage panel opened above is focused: show the thread's tab.
            const shown = Schema.decodeUnknownSync(Shown)((yield* call('page.thread.open', { threadId: thread.id })).structuredContent)
            yield* call('page.layout.activate', { panel: shown.thread.panel })
            yield* Effect.promise(() => page.locator('#messages', { hasText: 'written by an agent' }).first().waitFor({ timeout: 0 }))
            yield* shoot('03-thread-by-agent')
            // A phone's strip is one row: Hide folds it into a chip in the status bar, which a phone has on its Search screen.
            if (viewport.width < 768) {
              yield* click(page, 'button', 'Hide')
              yield* openMenu(page, viewport)
              yield* click(page, 'button', 'WebMCP paired')
            }
            yield* click(page, 'button', 'Revoke WebMCP')
            yield* Effect.promise(() => page.locator('#webmcp-pairing-id').waitFor({ state: 'detached' }))
            assert.isTrue((yield* call('page.state')).isError, 'revocation invalidates a tool found before the click')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, one Chromium, two pages each driven through a dozen tool calls.
      120_000,
    )
  })
})
