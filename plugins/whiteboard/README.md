# @notrecode/whiteboard

[Excalidraw](https://github.com/excalidraw/excalidraw) whiteboards stored per thread and project, with the same verbs
for agents, the CLI, MCP and the web panel. Off by default (`notre plugins enable whiteboard`): once on, its eight
operations join every agent's tool list.

## Provenance

Ported from `@dshfiles/whiteboard` 0.1.0 (MIT, [astahmer/dshfiles](https://github.com/astahmer/dshfiles),
`plugins/@dshfiles/whiteboard`): the scene shape and limits (`src/model.ts`), the verbs (`src/api.ts`), the recovery
messages (`src/errors.ts`), the revision-checked SQLite store with soft delete (`src/store.ts`, `src/migrations.ts`) and
`sceneTexts`. Excalidraw itself is MIT; dshfiles chose it over tldraw because the tldraw SDK needs a licence key in
production.

## Operations

| Operation            | Kind     | What it does                                                                                                                                         |
| -------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `whiteboard.list`    | query    | Boards in the caller's thread and project (or the `project`/`thread` named), `includeDeleted`                                                        |
| `whiteboard.read`    | query    | One board's summary, scene JSON and the text of every text element                                                                                   |
| `whiteboard.create`  | mutation | A board in the caller's (or named) thread and project, optionally with first `shapes`                                                                |
| `whiteboard.update`  | mutation | Rename, change the shapes it names, remove ids (`remove`), set appState / add files; refused whole when one of them changed since `expectedRevision` |
| `whiteboard.draw`    | mutation | Add boxes, text, arrows and lines (bound to shapes by id) without Excalidraw JSON                                                                    |
| `whiteboard.export`  | query    | SVG text or base64 PNG (`scale` 1–4), rendered on the server                                                                                         |
| `whiteboard.remove`  | mutation | Move to Recently deleted; `confirm: true`                                                                                                            |
| `whiteboard.restore` | mutation | Bring a deleted board back with its scene                                                                                                            |
| `whiteboard.open`    | mutation | Ready a board to be drawn on together: copies an older board into its shared panel, once                                                             |

Configuration: `plugins.builtin.whiteboard.config.maxSceneBytes` (default 900 KiB, upstream's limit), read when the
plugin loads.

## The panel

**Whiteboards** in the new-tab launcher: the boards with their scope (thread, project or all threads), shape count and
last edit; **New board** creates one in the focused thread; **Remove** asks first. Opening a board loads Excalidraw
0.18.0-6917251 and React 18.3.1 as one lazy chunk with its own stylesheet, so the page carries neither;
the drawing is fitted to the pane. A board is drawn together: its shapes, pictures, background and grid are the values
of one shared panel (kind `whiteboard`, a key per shape). A shape is sent when it is let go, from the revision it was
made on; when somebody else changed it first, the parts only this person changed go on top of theirs
(`src/merge.ts`), and the panel says when both changed the same part. What others change comes in at once, outside
this person's undo, and never replaces a shape in their hand. A board made before is copied into its panel the first
time it is opened (`whiteboard.open`), checked against the original, which its row keeps. Without the shared-panels
plugin, or with pictures while the file store is off, a board opens to look at only and says what to turn on. When
its thread is deleted for good, a board stays with its drawing and belongs to the installation from then on, not to
its project, which could show it to more people.

The Excalidraw version is a pinned build of its `master` (npm tag `next`, 2026-12-17), what excalidraw.com runs: the last
stable release, 0.18.1, still has the old export dialog. Its number sorts below 0.18.1 but its code is newer; move to the
next stable release when there is one.

The page's own look for bare checkboxes and radios is reset inside the editor (`src/ui/canvas.ts`), because Excalidraw
lays invisible native ones over the switches it draws. A file exported from the editor starts from the board's title.

| Desktop                                                | Phone                                                |
| ------------------------------------------------------ | ---------------------------------------------------- |
| ![Boards list](artifacts/wb-list-desktop.png)          | ![Boards list](artifacts/wb-list-phone.png)          |
| ![An agent's board](artifacts/wb-board-desktop.webp)   | ![An agent's board](artifacts/wb-board-phone.webp)   |
| ![The export dialog](artifacts/wb-export-desktop.webp) | ![The export dialog](artifacts/wb-export-phone.webp) |

Excalidraw's hand-drawn fonts are served by the app itself (`apps/web/public/excalidraw/`, licence beside them). The
library's esm.sh fallback is patched out of the dependency (`patches/@excalidraw__excalidraw@0.18.0-6917251.patch`), so a
board asks no other host for a font. `plugins/whiteboard/test/board-fonts.system.test.ts` proves it: zero off-origin
requests.

## Deltas from upstream

1. **Scope.** A board has a `project`, a `thread`, or both (upstream: one project root path). Without filters a caller
   in a thread lists that thread's boards and its project's project-wide boards.
2. **Drawing on the server.** Upstream queued Mermaid or Excalidraw skeletons and let the browser editor convert them the
   next time the board opened, so a board an agent drew stayed `pending` until a person looked. Here `whiteboard.draw`
   writes finished Excalidraw elements (container-bound labels, arrow bindings both ways, edge-clipped endpoints); text
   width is estimated (0.55 em per glyph) and the editor re-measures on open.
3. **Export.** New: `whiteboard.export` draws the scene as SVG with clean strokes (not rough.js) and rasterizes it with
   `sharp` (libvips + librsvg, loaded on the first PNG export). Where sharp does not install, PNG fails with a hint to
   export SVG.
4. **One `update` instead of `write` + `rename`**, and ids, revisions and timestamps are owned by the store.

## Not migrated

1. Mermaid conversion (`@excalidraw/mermaid-to-excalidraw` needs the browser DOM): agents draw with shapes.
2. `xstate-diagram` (`machineToMermaid`): notrecode's machines are XState v6; port it when a caller needs it.
3. The project-preference page and its "Recently deleted" view: the web panel lists live boards; deleted ones come back
   with `whiteboard.restore`.
4. "Keep mine" on a conflict (upstream overwrote the newer scene): the panel only offers the newer version.

## Tests

`pnpm exec vitest run plugins/whiteboard/test/whiteboard.test.ts`
