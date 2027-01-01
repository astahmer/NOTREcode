# Write a plugin

Everything in NOTREcode is a plugin on the same public API you use here: the agent loop, storage, the CLI's commands, the
MCP server. This guide builds `hello`, a plugin with one query, one write and one destructive write, and takes it
through every step a real plugin needs. Every code block below is a file of [`hello-plugin/`](hello-plugin/), and
[`hello-plugin/test/hello.test.ts`](hello-plugin/test/hello.test.ts) and
[`docs/test/hello-plugin.system.test.ts`](../test/hello-plugin.system.test.ts) build and run exactly those files, so
this page cannot drift from working code.

| Step                                                   | You write                              | NOTREcode gives you                                       |
| ------------------------------------------------------ | -------------------------------------- | --------------------------------------------------------- |
| [1. Manifest](#1-manifest)                             | `notrecode.plugin.json`                | install, enable, configure, revert, onboarding            |
| [2. Contracts](#2-contracts)                           | `defineOperation` with Effect Schemas  | typed calls, JSON Schema, validation on every channel     |
| [3. Implementation](#3-implementation)                 | `definePlugin` + `contribute(op).impl` | hot reload, explain, guards and decorators from others    |
| [4. Exposure and rendering](#4-exposure-and-rendering) | one `exposeTools` entry per operation  | agent tool, MCP tool, `notre` command, web palette action |
| [5. Configuration](#5-configuration)                   | a config Schema                        | `notre plugins configure`, forms, validation, export      |
| [6. Permissions and grants](#6-permissions-and-grants) | `capabilities.access`                  | an isolated `node --permission` child with exactly that   |
| [7. Tests](#7-tests)                                   | `runConformance` + behaviour tests     | the checks every built-in passes                          |
| [8. Run it](#8-run-it)                                 | nothing                                | `notre hello greet Ada`, MCP, the SDK                     |
| [9. Package and share](#9-package-and-share)           | a git repo, npm package or pack        | lockfile with content hashes, packs                       |

Read [PRINCIPLES.md](../../PRINCIPLES.md) once: the rules below follow from it.

## 1. Manifest

`notrecode.plugin.json` says what the plugin is. The Schema is `PluginManifest` in
[`packages/runtime/src/manifest.ts`](../../packages/runtime/src/manifest.ts); the plugin manager reads it on install
([plugins/plugin-manager/README.md](../../plugins/plugin-manager/README.md#manifest)).

<!-- include: hello-plugin/notrecode.plugin.json -->

1. `id` is lower-case and becomes the first segment of every operation (`hello.*`) and the `notre hello …` command group.
   A third-party plugin generates commands only under its own group.
2. `entry` is the module whose default export is the plugin; `config` names the export holding its config Schema.
3. `capabilities.operations` lists what it serves; `requires.plugins` and `requires.operations` what it needs (the manager refuses to enable it without them, with the command that fixes each), and `requires.notrecode` pins the plugin API it is written against (`pluginApiVersion`). `after` names plugins it boots after when they are on, without needing them; the distribution's built-ins boot in `requires` and `after` order. A dependency may pin a range (`{ "id": "hello-dependency", "version": "^1.2" }`), and `requires.resources` asks for binaries on the `PATH`, environment variables and `memoryMb`; one `PluginRequirementsMissing` reports every unmet item with its `fix` before anything is written. Ranges are an npm subset (`1.2.3`, `1.2`, `^1.2`, `~1.2`, `>=1 <2`, `^1 || ^2`), no hyphen ranges. `placement` (`local` default) is recorded and shown; a non-local one runs locally with a diagnostic until a loader exists.
4. `onboarding` (not needed here) adds guided setup steps: see the greeter example in the manager's README.

The `package.json` beside it holds nothing NOTREcode-specific: NOTREcode, Effect and the kernel are peers the installation
provides. A plugin imports these, and the installation answers each with the copy it runs, so services and schemas are
the host's own: `effect`, `effect/encoding`, `effect/process`, `effect/sql`, `@effect/platform-node/NodeSocket`, every `@notrecode/kernel/*` subpath (`operation`, `contribution`, `plugin`, …; there is no root),
`@notrecode/runtime`, `@notrecode/mcp`, `@notrecode/mcp/contracts`, `@notrecode/storage`, `@notrecode/tools-core/workspace`,
`@notrecode/docklayout/contracts` and `@notrecode/runtime-contracts/` `exposure`, `ui`, `ui-host`, `http-streams`, `page-commands`,
`redacted-string`, `secrets`, `services`, `shared-panels`, `wall-clock` (`packages/runtime/src/plugin-api-modules.ts`). Anything else the plugin bundles or installs
beside itself. Import them by package name, never by a path or a `file:` URL into a checkout: under
`plugins.imports: 'closure'` a path makes the whole package part of your plugin, a second copy that every save loads again
(about 2 seconds instead of 50 ms).

<!-- include: hello-plugin/package.json -->

## 2. Contracts

Business logic is an operation. A contract is data: an id, a kind (`query`, `mutation`, `stream`, `subscription`), a
description and Effect Schemas for input, output and error, so it serializes across processes, machines and languages.

<!-- include: hello-plugin/src/contracts.ts -->

The rules every contract follows (each is a conformance check, see [step 7](#7-tests)):

1. **The description is the documentation.** Agents choose tools by it; `notre --help`, MCP and the
   [operations reference](../reference/operations.md) print it.
2. **A write says when it runs.** A mutation's description ends with "Runs only when the person asked." so an agent
   never calls it unasked.
3. **A destructive operation takes an explicit opt-in** with no default: `confirm: Schema.Literal(true)`. `notre` sets it
   with `--yes` (or asks on a terminal), MCP clients show a warning. An operation that is destructive only with one Boolean
   field true names that field in `asksAs.onlyWith` instead, and the field has no default.
4. **Every error carries a `hint`**: what to change or run next. `NotMet` names the command that fixes it.
5. **Schemas serialize.** Use `Struct`, `Literals`, `Array`, `Date`, `Uint8Array`…; a bare `Schema.declare` has no JSON
   form and fails at the transport.

## 3. Implementation

A plugin is `definePlugin({ id, version, operations, setup })`. `setup` runs once per generation in its own scope and
returns contributions: `impl` here, and `admit`, `prepare`, `around`, `finalize`, `observe` to guard, rewrite, wrap,
transform or watch any operation, yours or another plugin's ([kernel README](../../packages/kernel/README.md#phases)).

<!-- include: hello-plugin/src/plugin.ts -->

1. **Keep per-generation state inside `setup`.** A hot reload builds the next generation, swaps it in and closes the
   old one (make-before-break): anything acquired with `Scope` closes with it, a module-level registry would not.
2. **Never import another plugin's implementation.** Call its operations through the kernel (`invoke(op, input)`), so
   whoever replaced or guarded them is honoured.
3. **No `node:*` imports.** Use Effect's `FileSystem`, `Path`, `ChildProcess`, `HttpClient`; the entry point provides
   them, so the plugin runs on Node, Bun, workerd and in an isolated child.
4. Work that spawns, fetches or runs long leaves one span per unit (`Effect.withSpan('<subject> <verb>')`).

## 4. Exposure and rendering

`exposeTools` is the one declaration that puts an operation on every channel (golden rule 3): an agent tool, an MCP
tool on the built-in server, a generated `notre` command with flags from its Schema and completions, and a web palette
action. An operation you keep local still gets classified, with the reason:
`{ _tag: 'Internal', operation, reason }`. An operation only your own views call (a panel's live feed, a stream it
plays) is `{ _tag: 'View', operation, reason }`: `tools.ids` lists it under `views` so it is discoverable, it is never
offered as a tool, and `@tools` does not grant it: a remote client reaches it only when its own grant names the
operation.

Each `Tool` entry may carry ([plugins/mcp/README.md](../../plugins/mcp/README.md#exposure-entries-render-cli-complete)):

1. `destructive: true` — marks it for every channel; the CLI asks before running it.
2. `render` — how the CLI, the TUI and the palette print the result: `{ _tag: 'Text', lines: ['{text}'] }` templates
   with formats (`{met|join:, }`), or a `Table`.
3. `cli` — the command's spelling: `positional: ['name']` makes it `notre hello greet Ada` instead of `--name Ada`.

## 4b. User interface: panels and slots

A plugin adds UI as data, next to its operations, and ships the code in its own `ui/` folder. The web app needs no
change: it lists the declarations (`ui.contributions`), loads each body the first time it is shown (through the
`ui.module` operation, so it also works over the relay) and draws it. The worked example is [`hello-panel/`](hello-panel/),
two Effect UI bodies, proved by
[hello-panel/test/ui.test.ts](hello-panel/test/ui.test.ts) and, in a real browser,
[apps/web/test/workbench.system.test.ts](../../apps/web/test/workbench.system.test.ts). It is also a plugin you can
install (`notre plugins add docs/guide/hello-panel`): its manifest names the `ui.*` operations it contributes to and its
entry exports them as `contracts`, because an installed plugin runs isolated and an isolated plugin's `whenLoaded`
contributions match only the operations its entry exports.

```ts
import { serveUiFolder } from '@notrecode/runtime-contracts/ui-host'
import { definePlugin } from '@notrecode/kernel/plugin'
import { contributeUi, uiModule } from '@notrecode/runtime-contracts/ui'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { Effect, Path } from 'effect'

/**
 * A plugin that adds UI and nothing else: a `scratchpad.note` panel kind (open it from any group's menu, as many
 * times as you like, each with its own text) and a `statusbar.items` entry. Both are prebuilt modules in `ui/`,
 * served from this folder by `serveUiFolder`; the web app needs no change to show them. Each body draws an Effect UI
 * component through the plugin UI API, and the page mounts it as an island.
 */
// An isolated install matches only the operations the entry exports; the manifest declares the same two.
export const contracts = [uiContributions, uiModule]

export default definePlugin({
  id: 'scratchpad',
  version: '1.0.0',
  setup: Effect.gen(function* () {
    const path = yield* Path.Path
    const root = path.resolve(import.meta.dirname, '..')
    return [
      yield* serveUiFolder({ plugin: 'scratchpad', root }),
      contributeUi({
        plugin: 'scratchpad',
        entries: [
          {
            _tag: 'PanelKind',
            plugin: 'scratchpad',
            id: 'scratchpad.note',
            title: 'Scratchpad',
            icon: 'panel',
            source: { _tag: 'Module', path: 'ui/note.js' },
          },
          {
            _tag: 'SlotItem',
            plugin: 'scratchpad',
            slot: 'statusbar.items',
            id: 'scratchpad.status',
            title: 'Scratchpad',
            source: { _tag: 'Module', path: 'ui/status.js' },
          },
        ],
      }),
    ]
  }),
})
```

1. **A panel kind** is a dockable panel. A person opens it from any group's menu ("New Scratchpad"), as many times as
   they like; each instance keeps its own model and shares nothing with another tab of the same kind. `multiple: false`
   makes it a singleton. A panel of many things that another panel opens on one of them (Workstreams on a thread) lists
   those params in `narrowedBy`: opened from the rail or the palette it shows everything again. An Effect UI island keeps its model in the page, so it starts fresh after a reload — keep what
   must outlive the page in the kernel (an operation of your plugin), not in the model.
2. **A slot item** goes into a named place the shell draws. Every slot, with the params its items receive as
   `IslandParams` and where it draws, is listed in `slotCatalog` (`packages/runtime-contracts/src/slot-catalog.ts`): the ones
   plugins fill most are `statusbar.items`, `thread.header.lead` / `thread.header.actions`, `thread.composer.dock`,
   `timeline.card:<tool>`, `timeline.tool.meta` and `shell.rail-foot`. Order items with `before` / `after` / `rank`;
   `replace` stands in for another item of the slot. An item that draws nothing for some params says when it draws
   instead of hiding itself: `when: [{ param: 'at', not: '0' }]` (every clause holds; `equals` or `not`, a missing param
   reads as `''`). The shell checks it before it loads the item's code.
   **A tool view** says how the timeline draws your tools' rows, as data so the row draws with no chunk:
   `{ _tag: 'ToolView', plugin, id, tool: 'fs.read', label: 'Read', summary: ['{input.path}'], result: ['{output.total} matches'] }`.
   Each template line reads the call's `input` or `output` (`.length` counts a list); the first whose every field is
   there is drawn. The core tools describe their own rows the same way (`plugins/tools-core/src/tool-views.ts`); a tool
   nobody describes gets the generic row.
3. **The body** (`ui/note.js`) is a prebuilt ES module whose default export receives the plugin UI API and returns what
   the page draws (`source: { _tag: 'Module', path: 'ui/note.js' }`). The API hands over the namespaces the module draws
   with, since the module itself bundles no framework (it arrives over `data:`, so it cannot import one). It may carry
   WebAssembly as base64 and compile it: the page's policy allows that, and still refuses `eval`.

   - `api.html` (`@effect/ui/html`): `Html.component({ name, model, message, events }).make({ init, update, view })` —
     the component, its Schema model, its message union and its events union.
   - `api.ui` (`@effect/ui`): `UiSchema.TaggedEnum(...)` for those unions, `Component`, and `Command.Service` for the
     work that calls the kernel.
   - `api.kit.Popover` (`@effect/ui-kit`'s): a list that opens from a chip is this Popover, the
     page's one popover: a press outside or Escape closes it and the focus goes back to the chip
     (`plugins/server-clients/src/ui/clients-chip.ts`).
   - `api.Schema`, `api.Effect`, `api.Option`, `api.invoke(operationId, input)`, `api.toast(...)`: the page's own Effect, so a call is
     the same kernel call as any client's, checked and granted the same way.
   - `api.stream(operationId, input)` and `api.Stream` (`map`, `filter`, `mapEffect`, `catch`, `unwrap`, `make`, `empty`):
     a subscription followed on the page's own stream channel (resumed across reconnects, shared with identical
     followers), each element as JSON. Follow it from the component's
     `subscriptions` (`api.ui.Subscription.make('changes', api.stream(...).pipe(api.Stream.mapEffect(decode), …))`) and
     decode each element with your Schema; `plugins/presence/src/ui/watching.ts` follows `presence.changed` this way. A page
     that cannot stream fails it with `StreamUnavailable`.
   - `api.dialog.confirm({ title, body, confirmLabel, tone })` and `api.dialog.ask(request)`: a question a person answers
     in the page's one dialog, asked in your plugin's name (the page sets `plugin`; a module cannot ask as another). It
     resumes with the decision (`true` for a confirm's yes), or fails `DialogBusy` while another question is open and
     `DialogUnavailable` on a page too old to ask. An island bundled with the page asks through the `PageDialog` service
     from `@notrecode/web-plugin/dialog` instead (`askPerson` in `@notrecode/web-plugin/ask-person` for a yes/no).
   - `api.params`: the slot item's input or the panel's params as text (`{ threadId, callId }`), read inside a Command
     with `api.params.use(params => …)` (`api.params.useSync` outside one).
   - `api.focusedThread`: the page's focused thread, `current()` (`''` for none) and `switches(thread => message)`, each
     later focus as a message for a subscription. Page chrome such as the status bar passes no thread in its input, so a
     thread switch keeps its items mounted: an item that shows the focused thread's state follows `switches`.
   - `api.urlState`: the panel's shareable filter, sort and search in the address bar. `api.urlState.make({ plugin,
     fields: { q: api.Schema.String }, defaults: { q: '' } })` declares them once; `read` (an Effect of this panel's
     values), `write(values, 'push' | 'replace')` and `changes` (Back and Forward) keep each panel's values under its
     own names (`p.<plugin>.<panel>.q`), so two panels of one kind keep their own. An island imports the same
     `PanelUrl` from `@notrecode/web-plugin/url-state`.

   Return `{ component, events }` — the component and its events schema, `api.ui.UiSchema.TaggedEnum({})` when it emits
   none — and the page mounts it as an island: one per panel instance or slot item, each with its own model, and each
   event typed where it crosses. An event of `{ _tag: 'OpenPanel', kind, params }` opens a panel, which is how the page's
   own islands move the user between panels. `beside: true` opens it in a split; `besideSameKind: true` splits for the first
   panel of that kind and adds the next ones as tabs of its group, so a list keeps one column of details; the
   group the click came from never counts (unless the panel asking is of that kind itself), so the list stays in view. Style with the design tokens as CSS variables in `.style({...})` —
   `'var(--notre-color-fg)'`, `'var(--notre-font-mono, ui-monospace, monospace)'` — so the module follows the page's theme
   instead of hard-coding a colour:

   ```js
   // A panel body, written for the plugin UI API: the page hands it the namespaces it draws with (`api.ui` for
   // `UiSchema`, `api.html` for `Html`) and it answers an Effect UI component plus the events it emits. The page mounts
   // that component as an island, one per open Scratchpad tab, so each tab keeps its own model in the page (a reload starts
   // empty: what must outlive the page belongs in an operation). The module bundles neither framework.
   export default api => {
     const Model = api.Schema.Struct({ text: api.Schema.String })
     const Message = api.ui.UiSchema.TaggedEnum({ Edited: { text: api.Schema.String } })
     const Events = api.ui.UiSchema.TaggedEnum({})
     const Note = api.html.Html.component({ name: 'ScratchpadNote', model: Model, message: Message, events: Events }).make({
       init: () => ({ text: '' }),
       update: { Edited: ($, { text }) => $.set({ text }) },
       view: (h, state) =>
         h.textarea
           .attr('aria-label', 'Scratchpad')
           .attr('data-scratchpad', '')
           .value(state.text)
           .on('input', ({ value }) => Message.Edited({ text: value }))
           .style({
             boxSizing: 'border-box',
             width: '100%',
             height: '100%',
             padding: '16px',
             border: '0',
             resize: 'none',
             background: 'var(--notre-color-bg)',
             color: 'var(--notre-color-fg)',
             font: '14px/1.6 var(--notre-font-mono, ui-monospace, monospace)',
             outline: 'none',
           }),
     })
     return { component: Note, events: Events }
   }
   ```

A body that reads data writes the read as a Command, as `plugins/presence/src/ui/watching.ts` does: `class Load extends
api.ui.Command.Service()('scratchpad/Load', { args: {}, success: Message }) {}`, a `Load.toLayer(...)` whose function
calls `api.invoke` or `api.params`, and `Component.provide([…])` on the component the factory returns.

A default export that throws, or returns anything but `{ component, events }`, is refused when the body loads: its
panel names the plugin and the module, points here and keeps the module's own error as the cause.

4. **An isolated plugin** cannot run code in the page: it ships a `Frame` (`{ _tag: 'Frame', path: 'ui/settings.html' }`),
   a sandboxed iframe that reaches the kernel only through `postMessage` (`notre.invoke` → `notre.result`; it gets its input
   as `notre.init`, and may ask for it again with `notre.ready`), for the operations its plugin serves plus the cross-plugin
   reads its manifest declares it calls (`capabilities.access.operations`). It asks a person a question with
   `notre.ask { id, request }` and gets `notre.answer { id, decision }` (or `{ id, error: { _tag, message, hint } }`); a question
   needs no grant, runs nothing, and is asked in the frame's own plugin name. It opens another panel with
   `notre.open { kind, params, beside? }` (a plugin's page is `{ kind: 'plugin', params: { plugin: 'usage' } }`), as an
   island's `OpenPanel` does; opening is the only page action a frame takes.
5. **A frame gets the app's tokens.** It cannot read the page's stylesheet, so `notre.init` also carries
   `theme: { scheme: 'light' | 'dark', tokens: { '--notre-color-fg': '#171717', … } }`: every `--notre-*` variable of the
   styling contract ([apps/web README](../../apps/web/README.md#styling-a-plugin-view)) as it resolves in the page right
   now. When the user's scheme flips, the page sends `{ type: 'notre.theme', theme }` with the new values. Set them on your
   root and write your CSS against the variables, with fallbacks so the page still draws on its own:

```js
addEventListener('message', ({ data }) => {
  if (data?.type !== 'notre.init' && data?.type !== 'notre.theme') return
  for (const [name, value] of Object.entries(data.theme.tokens)) document.documentElement.style.setProperty(name, value)
  document.documentElement.style.colorScheme = data.theme.scheme
})
```

```css
body {
  font-family: var(--notre-font-sans, system-ui);
  color: var(--notre-color-fg, CanvasText);
  background: transparent;
}
button {
  border-radius: var(--notre-radius-md, 8px);
  border: 1px solid var(--notre-color-border-strong, GrayText);
}
```

**A frame that keeps values for everyone in the thread** declares the shared panel it keeps them in:
`{ _tag: 'Frame', path: 'ui/board.html', shared: { kind: 'board', id: 'board' } }`. The kind is one your own plugin
declared with `sharePanel`; `id` names the panel param whose value is the panel's id (without it the thread has one
panel of the kind). The page opens that panel of the thread the panel is open for (`threadId`), so a frame never
names a thread or a panel itself, and it never calls `sharedPanels.*`: such a call is refused. Load the helper the
host serves and use the same `notre.state` an agent's page does:

```html
<script src="/ui/frame/notre/state.js"></script>
<script src="board.js"></script>
```

```js
// ui/board.js: the frame runs only scripts the host serves, none written inline.
let count = 0
notre.state.on(values => {
  count = values.count ?? 0
  draw(count)
})
button.onclick = () => notre.state.set('count', count + 1)
```

Under the frame the page draws one line when what changes there is not saved (opened from no thread, a kind your
plugin did not declare, a page that failed to load its part) and says what to do. A frame that writes its own
messages posts `{ type: 'notre.state-on' }`, gets `notre.state-values { post, seen, values }` and sets a key with
`notre.state-set { n, key, value, pressed, at }`. `notre.state.labels({ key: 'words a person reads' })` names the keys
in a notice (one message, Schema-decoded as `notre.state-labels { labels }`); a key with no label reads as itself. A frame opens panels of its own thread only: `notre.open` naming
another `threadId` is dropped, one naming none gets the frame's own.

**Where the person is in a long page.** A stored page, an agent's or a plugin's, tells where its reader is with
`notre.place({ item, offset })`: `item` is the `data-anchor` name of the part on screen and `offset` how far down that
part is, from 0 to 1 (without an item, how far down the whole page is). Call it from a scroll handler. Somebody who
follows the reader into the page is scrolled to the same part, and the follower's own scroll or key press in the page
ends their following. The frame posts `{ type: 'notre.place', item, offset }`; the host answers with
`{ type: 'notre.state-place', item, offset }` and the frame scrolls there. Its own scroll, key or press posts
`{ type: 'notre.page-acted' }`; a scroll the host made is not one. The artifacts contract tells agents the same.

6. **A full Effect UI view outside the page's bundle** ships as a prebuilt island:
   `{ _tag: 'Island', module: '@me/cameras/ui/panel', path: 'ui/panel.js', style: 'ui/panel.css' }`. Write the view as a
   bundled plugin does (`src/ui/panel.ts`, default-exporting its `IslandModule`, importing `@effect/ui`,
   `@notrecode/web-plugin`, `css` from `@notrecode/design/css`), and build it with
   `buildIslands({ root, islands: [{ entry: 'src/ui/panel.ts', name: 'panel' }], watch? })` from
   `@notrecode/web/island-build`: the page lends its own instances of what `LentModules` in
   `@notrecode/web-plugin/shared-modules` lists, so the view's `KernelClient` and `IslandParams` are the page's, and the
   build refuses an `effect` member the page does not lend. Everything else the view imports is bundled into the one file.
   To colour code, use the page's highlighter (`Highlight` from `@notrecode/web-plugin/highlight`) instead of bundling
   shiki: `Highlight.lines({ code, language: path })` yields lines of `{ text, tone }` tokens, or `null` for plain text.
   Draw each token as a span with `Highlight.toneClasses[tone]`; those classes are styled by the page's stylesheet.
   `plugins/shared-panels/test/counter/src/ui/panel.ts` is a worked example built and installed as anybody's plugin is
   (`plugins/shared-panels/test/counter.system.test.ts`). `plugins/reviews/src/ui/review.ts` shows a larger view, but it
   is bundled with the page and imports parts the page does not lend to an installed plugin.
   With `plugins.imports: 'closure'`, `watch: true` rebuilds on save and the open panel loads the new build
   ([hot reload](hot-reload.md#multi-file-local-plugins)).
7. **First-party plugins ship `Module` bodies**, not frames: a frame still cannot use the page's primitives (its
   buttons, dialogs, fonts loaded by the page), only its tokens. Frames are for code the user has not trusted.
8. **A button needs no code**: a slot item whose source is a `Command`
   (`{ _tag: 'Command', command: 'page.panel.open', input: { kind: 'backlog.board' } }`) is drawn by the page as one of its own controls, from
   the item's `title` and `icon`, and a press runs that page command as a palette row does. The left rail's foot
   (`shell.rail-foot`) takes them: the backlog's Board is `rank: 100`, between the page's own Install (200), theme (500),
   Settings (600) and connection dot (700); the item's `id` is the button's element id. On a phone the same items are
   the menu drawer's rows. `plugins/backlog/src/ui-metadata.ts` (`boardLauncher`) is the worked example.
9. **A context menu entry needs no code either**: a `MenuItem` adds an entry to one of the page's menus (VS Code's
   `menus`): `tab` (a tab's menu and the thread's ⋯; facts `{panel}`, `{threadId}`), `thread.row` (`{threadId}`),
   `message` (a message's ⋯; `{threadId}`, `{messageId}`, `{text}`, its first 500 characters, and `{title}`, its first
   line) and `file` (a changed or produced file's row; `{path}`, `{threadId}`). Its `input` names those facts as
   templates and a pick runs its page command with them filled; an entry naming a fact the menu has empty right now (a
   tab that is not a thread) is left out, and a template naming a fact its menu never has is refused when it decodes.
   Entries sort by `group` (`open`, `copy`, `move`, `plugin`), `rank` and id, after the menu's own.
   `plugins/backlog/src/ui-metadata.ts` (`addMessageMenuItem`) is the worked example.
10. **A file path an answer links to** (`[add](src/add.ts:42)`) opens through a `PathOpener` (opencode's `LinkHandler`):
    the page command it runs, with `{path}`, `{line}` (a number, left out when the link names none; `:42` and `#L42`
    both read) and `{threadId}` filled, the `extensions` it claims (without the dot; none: any file) and a `priority`.
    The highest priority opener that claims a path draws it as a button; with none the path stays code. A path the
    answer's revision did not hold stays code too, unless the opener says `unversioned: true` (Download on a build output).
    An `address` (`{ file: '{path}', thread: '{threadId}' }`, the parameters of the page that shows the file) draws the
    path as a link, so a modified press and the browser's own menu work; `newTab: true` opens that address in a browser
    tab on a plain press too, with Copy link beside the path (`pagePathOpener` in `plugins/tools-core/src/ui-metadata.ts`).
    `plugins/host-open/src/ui-metadata.ts` (`openPathOpener`) is the worked example.
11. **A page command can carry a default key**: `keys: ['Mod+Shift+D']` on a `PageCommand` (a chord holding `Mod` or
    `Alt`, or a go-to sequence `G B`, at most two) runs it with `{}` from anywhere on the page, after the page's own keys.
    The `?` sheet lists it under your plugin and the palette prints it beside the command's row. A key the page keeps
    (its own, the composer's, the browser's copy, find, reload or close-tab chords) or one two plugins claim binds
    nothing, and the sheet says which: load order never picks. Remapping a key is not offered yet.
12. **A fenced code block takes buttons and renderers** (opencode's `CodeBlockAction` and `CodeBlock`). A
    `CodeBlockAction` puts a button before the block's Copy on the blocks whose language (the fence's word, lowercase)
    is in its `languages`: the page command it runs, with `{text}` (the code), `{language}` and `{threadId}` filled, and a
    `rank`. A slot item of `markdown.code:<language>` draws a whole block in place of its code with
    `{ threadId, language, text }`; the bar keeps its buttons and Copy. `language` and `text` also come as the component's own
    props (both optional strings), so it can draw them in its first frame. Both wait for the closing fence, so a streaming
    block stays code. `plugins/terminal/src/ui-metadata.ts` (`runCodeBlock`) is the worked example of an action. A
    block-level HTML comment whose first word names it (`<!--name …-->`) is never drawn as text: a slot item of
    `markdown.comment:<name>` draws it where it stands with `{ threadId, name }`. The body comes as the component's own
    props, `text` and `open` (both optional strings; `open` is `'true'` until its `-->` arrives): the item stays mounted
    while they change, so it can draw what has streamed so far. A comment nobody claims stays hidden. NOTREui's card is
    the example.
13. **A status item needs no code**: a `StatusItem` names a query (`operation`, `input`, a dotted `field`, a `watch`
    subscription), the `label` templates its answer fills (`{count}`, the count `field` reads; `{path}`, a field of the
    answer; the first template that fills wins) and the page command a press runs. The web status bar, the TUI status
    line and `notre status` all draw it from that one declaration; while `field` counts zero, or the query fails, it draws
    nothing. `rows` names a second query, read only while the item is open, whose answer is drawn as a list: groups of
    rows with a title, a detail, an age and the page command a press runs (`StatusRows`; `threads.atWork` is the example).
    `rows.reading` and `rows.empty` replace the list's opening and empty lines when set, `rows.action` declares the one
    button a row draws with a row's `act` as its input (never chosen by an answer), and a group's `command` opens what
    it is about; `processes.statusRows` is the example.
14. **A panel's header actions are data**: `PanelKind.actions` (title, icon, page command, input, `primary`), as VS Code's
    view `menus`. The frame draws them where the panel sits now: the view's own title row in the main area and on a phone
    (Linear), the sidebar's title bar in a sidebar; `primary` actions show inline in declared order up to the bar's
    budget, the rest fold into `⋯`. They are always visible, never on hover only, and a disabled one stays in place dimmed
    with its reason in the tip.
15. **A row kind names its actions**: `RowKind.rowActions`, at most eight operation ids in order. With the row focused,
    ⌘K lists them above everything else, the first two answer Enter and Mod+Enter, and each reads as its verb under the
    row's heading (`Thread: Fix login` › `Archive`), as Raycast's action panel does.
16. **A short walkthrough is data**: a `Walkthrough` (`plugin`, `id`, `title`, `panel` and 1 to 4 `steps` of
    `{ target, title, text, phoneText? }`) points at one panel kind's controls one after the other. `target` is `#id`,
    `[data-name]` or `[data-name="value"]`, never a free selector, and `text` is one sentence under 90 characters
    (`phoneText` replaces it on a phone when the step names something a phone does not show).
    The shell offers it in the palette (and a plugin's own menu runs the same `page.walkthrough.start` command with its
    id), rings the control inside the focused panel of that kind and puts a small card beside it; missing or hidden
    controls are skipped, and nothing opens on its own or is stored. `plugins/backlog/src/ui-metadata.ts`
    (`boardWalkthrough`) is the worked example.
17. **A page's floor on a phone.** What floats over a phone's page (follow mode's tag) stands above the bottom bar and
    above the page's own bottom controls, which carry the CSS anchor name `--notre-phone-floor` (the thread's composer,
    a board's toolbar). A panel kind with buttons at its bottom edge names its control row the same way, as a literal
    `anchorName: '--notre-phone-floor'`, or the tag covers them.

Try it in the dev app: `NOTRECODE_WEB_PLUGINS=docs/guide/hello-panel/src/plugin.ts pnpm --filter @notrecode/web run dev`
(`NOTRECODE_WEB_ENABLE=members` also turns on a built-in that is off by default).

### Serving bytes over HTTP

A view that needs a URL (a `<video src>`, an `<img src>`, a download) gets one on the web app's own origin from a
stream operation the plugin declares as data, with `contributeHttpStream` from `@notrecode/runtime-contracts/http-streams`:
`{ plugin: 'cameras', path: 'live', operation: 'cameras.stream', authorization: 'plugin-link', param: 'cameraId', query: ['token'],
contentType: { default: 'video/mp4', by: 'format', values: { … } }, statuses: { 'CameraRefused.check-failed': 403 } }`
serves `GET /plugins/cameras/live/<cameraId>?token=…`. The route carries no session and runs the operation as a
service, so the operation is the gate: hand out a short-lived token from an authenticated operation and check it in the
stream; `authorization: 'plugin-link'` says it does, and a declaration without it is refused (401) before the
operation runs. Only passive media types are served (audio, video, raster images, text, JSON, bytes, MJPEG; never HTML,
SVG or a script, 415), with `X-Content-Type-Options: nosniff`, and a path segment that is malformed (`%ZZ`) or decodes to
`.`, `..`, `/` or `\` is refused (400). `notre ops run http.streams` lists what is served.

## 5. Configuration

The `configSchema` export (named by the manifest's `config`) is validated by `plugins.configure`, published as JSON
Schema (forms in the web UI are generated from it) and exported with the rest of the setup. The plugin reads it in
`setup` through `PluginControl.settingsOf('<id>')`; a configure applies a new generation, so the setup reads the new
value. `Effect.serviceOption` keeps the plugin usable in a bare kernel (a test) with its defaults.

```sh
notre plugins configure hello '{"greeting":"Hi"}'
notre plugins info hello        # the config it runs with and where each value came from
```

## 6. Permissions and grants

An installed plugin runs **isolated** unless the user grants it `trusted`: one `node --permission` child per
generation, with exactly the access its manifest requests and the user granted
([plugin-host isolation](../../packages/plugin-host/README.md#isolation-two-trust-tiers-gap-p-1)). `hello` needs
nothing, so it runs with an empty grant. A plugin that does more asks for it in `capabilities.access`:

```json
{
  "capabilities": {
    "permissions": ["net"],
    "access": { "fs": { "read": ["$data"], "write": ["$data"] }, "secrets": ["GITHUB"], "operations": ["threads.list"] }
  }
}
```

Each entry becomes a grant token (`fs.read:<path>`, `net`, `secret:GITHUB`, `operation:threads.list`).
`notre plugins install` lists the missing tokens and asks; `--grant <token>` passes them, `--grant trusted` runs the
plugin in-process. The grant is part of the plugin's recorded version, so `plugins.revert` restores the previous one
([plugin-manager grants](../../plugins/plugin-manager/README.md#grants)). Credentials are always references
(`secret:ALIAS`), resolved host-side.

## 7. Tests

`@notrecode/conformance` runs the checks every built-in plugin runs ([packages/conformance](../../packages/conformance/README.md)):
contracts serialize, writes say when they run, destructive operations take an opt-in, errors carry hints, every
operation is classified, the plugin loads with only its declared requirements, it survives unload and load twice,
it imports no Node built-in, and — given its directory and grant — it runs isolated. Behaviour tests use
`@effect/vitest` against the real kernel, no mocks.

<!-- include: hello-plugin/test/hello.test.ts -->

The system test installs the plugin the way a user does — `plugins.install` from its directory through the real
runtime, isolated, then calls and configures it — and runs the `isolated-grants` check:

<!-- include: ../test/hello-plugin.system.test.ts -->

## 8. Run it

While developing, install the directory; the manager copies it into a content-addressed directory, locks its hash and
loads it live. Re-run `notre plugins update hello` after an edit (or keep a `*.plugin.ts` file under
`~/.notrecode/plugins/` for hot reload on save).

```sh
notre plugins install ./hello-plugin
notre hello greet Ada                  # Hello Ada         (the render spec)
notre hello greet Ada --shout --json   # {"text":"HELLO ADA!"}
notre hello meet Ada
notre hello forget Ada                 # asks first: destructive (--yes in scripts)
notre tools                            # hello.* among the tools agents and MCP clients see
```

The same operations are MCP tools (`notre mcp serve`), palette actions in the web UI and calls in the SDK. Type them in
your own project with `pnpm run sdk:gen --home ~/.notrecode --only 'hello.*' --augment --out src/notrecode-operations.ts`
([packages/sdk](../../packages/sdk/README.md#typed-access-to-every-exposed-operation-pnpm-run-sdkgen)).

## 9. Package and share

`plugins.install` (`notre plugins add`) takes a directory (`./plugin`), a git URL (`github:me/notrecode-plugin-hello#v1`,
any `….git`, with `path` for a subdirectory), a tarball URL (`https://…/plugin.tgz`, e.g. a release asset or an R2
object) or an npm package (`name`, `@scope/name`, `npm:<spec>`). The quickest way to share one is GitHub:
`notre plugins publish` checks the manifest, the GitHub remote, a clean tree and the `v<version>` tag, `--push` pushes
the tag, and it prints the line others run. `plugins.lock.json` records what it resolved to and a `sha256` over every file, so
`notre plugins sync` reproduces the same plugins elsewhere and refuses changed content.

A **pack** shares a whole setup in one step — plugins (with config and grant), agents, skills, triggers, MCP servers and
prompts — and `packs.remove` undoes exactly what it applied ([plugin-manager packs](../../plugins/plugin-manager/README.md#packs)):

```json
{
  "format": "notrecode.pack",
  "schema": 2,
  "name": "hello-pack",
  "description": "Hello, preconfigured.",
  "plugins": [{ "id": "hello", "source": "github:me/notrecode-plugin-hello#v1", "config": { "greeting": "Hi" } }]
}
```

```sh
notre packs preview ./hello-pack       # every item and what it would do; changes nothing
notre packs install ./hello-pack --yes
```

## Checklist

1. Every operation has a description; writes end with "Runs only when the person asked."; destructive ones take
   `confirm: true`; every error has a `hint`.
2. Every operation is a `Tool` or an `Internal` with its reason; tools that print something have a `render`.
3. State lives in `setup`; no `node:*` imports; one span per unit of I/O.
4. `runConformance` passes, behaviour tests run against the real kernel, CLI output or screenshots are kept as evidence
   (golden rule 9).
5. Options have a Schema and sensible defaults; anything that spends tokens, money or machine time on its own is off by
   default.
