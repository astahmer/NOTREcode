# @notrecode/shared-panels

A panel in a thread can keep what people set in it: a ticked box is still ticked after a reload, on the phone, and for
everybody else who has the thread open. This plugin stores those values and brings each change to every open copy of the
panel. Which panels do this is up to the plugins that own them: each says so with one declaration.

The first one is the `artifacts` plugin: HTML an agent stores in a thread can keep what people tick or type in it.

On by default. Nothing runs until such a panel is opened. `notre plugins disable shared-panels` turns it off: a
panel is still drawn and says that changes are not saved, and what was set stays stored until the plugin is on again.

## What a person sees

1. A change shows at once, and a moment later in every other browser that has the thread open.
2. When two people change different things at the same time, both changes stay. When they change the same thing, the later
   one stays.
3. While the connection is gone, changes still show, with a line that says to keep the panel open. They are saved when the
   connection is back. If somebody else changed the same thing meanwhile, their value stays and a line says so.
4. Somebody who may read the thread but not write in it can still press things. A line says that this is not saved.
5. While this plugin is off, a line says that changes are not saved. The owner of the server gets the button that turns it
   on; everybody else is told to ask the owner. What people change meanwhile is saved once it is on, if they keep it open.

## Share a panel of your plugin

[`test/counter`](test/counter) is a whole plugin, three files: a number everybody in a thread counts together. Copy the
folder, build its view, and `notre plugins add <folder>` installs it. It imports nothing of `shared-panels`.

The manifest, `notrecode.plugin.json`:

```json
{
  "id": "counter",
  "name": "Counter",
  "description": "Counts the seats to book for a thread, together with everybody who has it open.",
  "version": "1.0.0",
  "area": "general",
  "tags": ["ui"],
  "icon": "panel",
  "entry": "src/plugin.ts",
  "capabilities": {
    "operations": ["sharedPanels.kinds", "sharedPanels.check", "ui.contributions", "ui.module"],
    "permissions": []
  }
}
```

The server side, `src/plugin.ts`. `sharePanel` returns contributions, so it goes into what `setup` returns. It exports as
`contracts` the operations the helpers contribute to without defining them: an installed plugin runs isolated and can
only match a contribution against an operation it knows.

```ts
import { definePlugin } from '@notrecode/kernel/plugin'
import { sharePanel, sharedPanelsCheck, sharedPanelsKinds } from '@notrecode/runtime-contracts/shared-panels'
import { contributeUi, uiModule } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { Effect, Path, Schema } from 'effect'

/**
 * The operations `sharePanel`, `contributeUi` and `serveUiFolder` contribute to without defining them. Each returns a
 * `whenLoaded`, which an isolated plugin can only match against an operation it knows (`isolate-runner.ts`).
 */
export const contracts = [sharedPanelsKinds, sharedPanelsCheck, uiContributions, uiModule]

/** The whole server side. It names nothing of the plugin `shared-panels`, and loads without it. */
export default definePlugin({
  id: 'counter',
  version: '1.0.0',
  operations: [],
  setup: Effect.gen(function* () {
    const path = yield* Path.Path

    return [
      // The one declaration that shares the panel.
      ...sharePanel({ kind: 'counter', plugin: 'counter', value: Schema.Int }),
      yield* serveUiFolder({ plugin: 'counter', root: path.resolve(import.meta.dirname, '..') }),
      contributeUi({
        plugin: 'counter',
        entries: [
          {
            _tag: 'PanelKind',
            plugin: 'counter',
            id: 'counter',
            title: 'Seats to book',
            icon: 'panel',
            // Opened from a thread, the panel is given that thread. Nobody fills `copy`, so one thread may have two counters open.
            params: ['threadId', 'copy'],
            instanceKey: 'copy',
            opensIn: 'beside',
            source: { _tag: 'Island', module: 'counter/ui/panel', path: 'ui/panel.js', style: 'ui/panel.css' },
          },
        ],
      }),
    ]
  }),
})
```

The view, `src/ui/panel.ts`, which opens the shared panel with `openSharedPanel`:

```ts
import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { openSharedPanel } from '@notrecode/web-plugin/shared-panel'
import { Effect, Schema, Stream } from 'effect'

const Message = UiSchema.TaggedEnum({
  NoThread: {},
  Counted: { loaded: Schema.Boolean, count: Schema.Int },
  Noticed: { text: Schema.String },
  Pressed: { count: Schema.Int },
})
type Message = typeof Message.Type

/** The counter of the thread this panel was opened from. Every copy of the panel in a page shares one connection to it. */
const openCounter = (thread: string) => openSharedPanel({ thread, kind: 'counter', id: 'seats' })

/** What to draw: the number, also after a press of one's own, and the one line to tell the person. */
const shown = Stream.unwrap(
  Effect.gen(function* () {
    const thread = (yield* IslandParams)['threadId'] ?? ''
    if (thread === '') return Stream.make(Message.NoThread()).pipe(Stream.map((message): Message => message))
    const panel = yield* openCounter(thread)

    return Stream.merge(
      panel.values.pipe(
        Stream.map(({ loaded, values }): Message => Message.Counted({ loaded, count: typeof values['count'] === 'number' ? values['count'] : 0 })),
      ),
      panel.notice.pipe(Stream.map((notice): Message => Message.Noticed({ text: notice?.text ?? '' }))),
    )
  }),
)

class Save extends Command.Service<Save>()('counter/Save', { args: { count: Schema.Int }, success: Schema.Void }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const panel = yield* openCounter((yield* IslandParams)['threadId'] ?? '')

      return ({ count }) => panel.set('count', count)
    }),
  )
}

const styles = {
  row: css.class({ display: 'flex', alignItems: 'center', gap: 1, '& button': { minWidth: '44px', minHeight: '44px' } }),
  count: css.class({ minWidth: '56px', textAlign: 'center', fontSize: 'xl', fontVariantNumeric: 'tabular-nums' }),
  notice: css.class({ display: 'grid', gap: 1, justifyItems: 'start', maxWidth: '72ch', color: 'fg-muted', fontSize: 'sm' }),
  line: css.class({ margin: 0, overflowWrap: 'anywhere' }),
}

const Model = Schema.Struct({ thread: Schema.Boolean, loaded: Schema.Boolean, count: Schema.Int, notice: Schema.String })

const Counter = Html.component({ name: 'Counter', model: Model, message: Message, events: IslandEvents })
  .make({
    init: $ => $.set({ thread: true, loaded: false, count: 0, notice: '' }),
    subscriptions: () => [Subscription.make('counter', shown)],
    update: {
      NoThread: $ => $.evolve({ thread: false }),
      Counted: ($, { loaded, count }) => $.evolve({ loaded, count }),
      Noticed: ($, { text }) => $.evolve({ notice: text }),
      Pressed: ($, { count }) => $.run(Save.make({ count }).pipe(Command.asNoop)),
    },
    view: (h, { thread, loaded, count, notice }) => {
      const button = (name: string, sign: string, next: number) =>
        h.button
          .attr('type', 'button')
          .attr('aria-label', name)
          .attr('disabled', !loaded || next < 0 ? '' : undefined)
          .class(buttonClasses.secondary)
          .on('click', Message.Pressed({ count: next }))
          .children(sign)

      return h.div.class(panelClasses.page).children(
        PanelParts.header(h, { title: 'Seats to book' }),
        thread
          ? h.div.class(styles.row).children(
              button('One seat less', '−', count - 1),
              h.output
                .attr('aria-label', 'Seats to book')
                .attr('aria-busy', String(!loaded))
                .class(styles.count)
                .children(loaded ? String(count) : '…'),
              button('One seat more', '+', count + 1),
            )
          : h.p.class(styles.line).children('Open this from a thread to count in it.'),
        notice !== '' &&
          h.div
            .attr('role', 'status')
            .class(styles.notice)
            .children(h.p.class(styles.line).children(...PanelParts.inlineCode(h, notice)), HintActions.buttons(h, notice)),
      )
    },
  })
  .pipe(Component.provide([Save.layer], { local: true }))

/**
 * The island module the test's `buildIslands` bundles by path; knip cannot see that build read the default export.
 * @public
 */
export default { component: Counter, events: IslandEvents } satisfies IslandModule
```

The page loads a built view. `buildIslands` from `@notrecode/web/island-build` writes `ui/panel.js` and `ui/panel.css`:
`buildIslands({ root, islands: [{ entry: 'src/ui/panel.ts', name: 'panel' }] })`.

The panel stays open as long as the scope it was opened in. Draw only from `panel.values`, also after your own `set`, and
show `panel.notice` near the panel: it is the one line to tell the person, or `null`. A line may name a command: draw
`HintActions.buttons` (`@notrecode/web-plugin/hint-actions`) under it, and the person can press it.

Use one key per thing a person can change: the later of two changes to one key wins; for a tally give each person a key.

`kind` and `id` are the same in the server declaration and in the view: keep them in one shared constant. An id keeps its
meaning; use a new one when what it stands for changes.

What else `sharePanel` takes:

| Option    | What it does                                                                                                                                                                                                                                                             |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `value`   | A Schema for one value. Any JSON when you leave it out. A value it refuses is not stored.                                                                                                                                                                                |
| `writers` | `people` (the default): only a person changes the panel. `anyone`: agents and programs too. Today a view and a built-in plugin's server code (operation `sharedPanels.set`) can write; an installed plugin has no server-side call for it yet, and an agent has no tool. |
| `limits`  | The most keys, bytes in one value and bytes in one panel. Default 1,000 keys, 16,000 bytes and 256,000 bytes.                                                                                                                                                            |
| `resolve` | Which stored values an id stands for, when that is not the id itself. Two versions of one thing can share their values, and the older one can be `closed`.                                                                                                               |

Call `SharedPanels.refresh` after the answer of `resolve` changed, so that open views ask again. A plugin that calls it
lists `sharedPanels.refresh` under `capabilities.access.operations` in its `notrecode.plugin.json`, or the call is refused
and nothing is refreshed; an installed plugin is isolated, and the person grants it as `operation:sharedPanels.refresh`
(the install or enable command asks for it).

A plugin that declares a panel does not depend on this one: without it, the declaration does nothing.

## Operations

| Operation              | Kind         | What                                                                                                      |
| ---------------------- | ------------ | --------------------------------------------------------------------------------------------------------- |
| `sharedPanels.get`     | query        | Every key and value set in a thread, by kind and panel. Agents read it as a tool.                         |
| `sharedPanels.kinds`   | query        | Which kinds of panels are shared, by which plugin, who may write, and the limits.                         |
| `sharedPanels.watch`   | subscription | One panel: every value, then each change. Only an open panel uses it.                                     |
| `sharedPanels.set`     | mutation     | Sets or removes keys of one panel. An open view and a built-in plugin's server code use it.               |
| `sharedPanels.check`   | query        | Internal: asks the plugin that owns a kind which stored values an id stands for, and if it takes a value. |
| `sharedPanels.refresh` | mutation     | Internal: tells open views to ask the owner of their kind again.                                          |

Reading needs the right to read the thread, changing needs the right to write in it (`queue`). `sharedPanels.kinds` names
no thread and holds nothing that anybody set. Values are data: a ticked box is never an approval or an answer to an agent.

## Settings

`shared-panels.ceiling` is the most one panel may keep, whatever its plugin asks for: 5,000 keys, 64,000 bytes a value and
8,000,000 bytes a panel by default.

## Limits

1. Everybody who may read a thread reads all its shared values, also the ones of a panel they never opened. Do not keep a
   secret in one.
2. A thread that is moved to another machine and back starts without values.
3. A change made while offline is lost when the tab is closed before the connection is back.
4. Deleting a thread for good deletes its values.

## Tests

`test/shared-panels.test.ts` (storage, order, limits, who may write), `test/open-shared-panel.test.ts` (the browser side
against a real server: lost answers, lost connections, notices), `test/counter.test.ts` (a plugin that knows only the
contract), `test/counter-isolated.test.ts` (the same plugin as an installed one, on its own),
`test/counter.system.test.ts` (built, installed and open in two signed-in browsers) and
`apps/web/test/shared-page.system.test.ts` (a page an agent wrote, in two signed-in browsers).
