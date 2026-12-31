# Code viewer

Read any change as code: a thread's changes, a revision, a range, a pull request or a file at a revision, in a
CodeMirror 6 panel with a filterable file tree, split or unified layout and go to definition pinned to the viewed commit.
Decided in [research/code-viewer-2026-12-20.md](../../research/code-viewer-2026-12-20.md); the working plan is
[plans/work/code-viewer.md](../../plans/work/code-viewer.md) (slice 3).

## What it adds

| Kind          | Id                                                                                                                                                                             | What it does                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Operation     | `viewer.open`                                                                                                                                                                  | Shows a source at a file, side and line: reuses the one open panel on that page, opens one through the page, or names every open panel.   |
| Operation     | `viewer.goto`                                                                                                                                                                  | Moves an open panel to a place of the source it shows; the panel keeps the place it left for Back.                                        |
| Subscription  | `viewer.watch`                                                                                                                                                                 | What a panel (and the page's opener) listens on; a panel counts as open exactly while its watch lives. Internal, not a command.           |
| Panel kind    | `viewer` (`@notrecode/code-viewer/ui/viewer`)                                                                                                                                  | The viewer. Params `source` (compact text, `source-param.ts`), `path`, `side`, `line`; one panel per source (`instanceKey`, `retargets`). |
| Slot item     | `shell.overlays` → `code-viewer.opener`                                                                                                                                        | Draws nothing; opens a `viewer` panel when `viewer.open` finds none to reuse.                                                             |
| Page commands | `page.codeviewer.open`, `page.codeviewer.goto`, `page.codeviewer.changeset`, `page.codeviewer.pullrequest`                                                                     | What the palette, WebMCP, replay and the menus run. The palette lists the thread's changes and one row per pull request of the thread.    |
| Menu items    | `thread.row` and `tab` "Open changes in viewer", `file` "Open in viewer", `revision` "Open in viewer" and "Open all branch changes in viewer", `pull-request` "Open in viewer" | A thread's changes, one of its files, a history revision, the range from trunk to it, or a pull request row.                              |
| Path opener   | `viewer` (needs `revision`, priority 2)                                                                                                                                        | A file link pinned to a revision opens the viewer at that file and line; a live link stays with the other openers.                        |

`viewer.open` and `viewer.goto` are exposed on every channel: `notre viewer open|goto`, the agent and MCP tools of the
same names and the web palette. Both change nothing stored and run only when the person asked. On the CLI the source is
its text: `notre viewer open rev:main`, `range:<from>..<to>`, `changeset:<thread>`, `pr:<number>` or
`file:<revision>:<path>`; text that names no source is refused with these forms.

When the workspace plugin is off the viewer cannot read a source; its error names `notre plugins enable workspace`.

The panel reads through operations it calls by id, so it has no build dependency on their plugins:

- `vcs.resolveSource` (workspace) for the file list, base and head; `vcs.source.trust` to trust a fork's head.
- `vcs.file` (workspace) for each side's text. A side that does not exist (an added or deleted file) is empty.
- `code.hover`, `code.definition`, `code.references`, `code.outline` (code-intel). Without code-intel the sheet says
  which plugin answers and how to enable it; nothing else stops working.

## Keys

| Key         | Does                                                 |
| ----------- | ---------------------------------------------------- |
| `j` / `k`   | Next / previous file the filter keeps, in tree order |
| `n` / `N`   | Next / previous changed chunk                        |
| `]` / `[`   | Next / previous symbol of the outline                |
| `gd` / `gr` | Go to definition / list references at the cursor     |
| `K`         | Hover                                                |
| `o`         | Outline                                              |
| `Alt+Left`  | Back to the place before the last jump               |
| `t`         | Focus the file filter                                |
| `v` / `u`   | Mark the file viewed / go to the next unviewed file  |
| `s`         | Split or unified                                     |
| `/`         | Search in the file                                   |
| `?`         | The keys card                                        |

The filter takes tokens next to plain words: `status:a`, `lang:ts`, `path:src`, `is:unviewed`, `changed:only`,
`generated:hide`, each negated with `-`. Each token shows as a chip; an unknown one says what it expects.

## Panel state

Each panel keeps its own filter, layout, viewed marks, fold state and history. The filter, file and place are written
to the address bar under the panel's own names (`p.code-viewer.<panel>.q`, `.file`, `.at`), so a link reopens the same
view. Below 700 px the panel is unified and starts on the whole file tree when no file was named; once one is picked the tree becomes a drawer, and a bottom bar holds Files, Previous, Next,
Definition, References and Back at 44 px. `code-viewer.phoneBar` chooses what that bar holds, and
`code-viewer.phoneTapCard` (default off) opens a name's card, with its definition and references, on one tap.

## Settings

The server side takes `openWait` (default 15 seconds): how long `viewer.open` waits for a newly opened panel to start
watching before it answers `ViewerNoPage`.

## Proof

- `test/viewer.effect.test.ts`: the panel's states, tree, filter chips, keys, viewed marks, go to definition and Back,
  navigation without code-intel, `viewer.goto` from an agent, the fork trust banner, the narrow layout and the keys card.
- `test/viewer-instances.effect.test.ts`: two panels on one set of changes, on a real kernel, keep their own ids, filter (and
  address-bar name) and layout; `viewer.open` without a panel names both.
- `test/entry-points.test.ts`: the revision, range, pull request, thread header and path-opener entries, and when each
  is left out.
- `test/registry.test.ts`: routing of `viewer.open` and `viewer.goto`, and a panel forgotten when its watch ends.
- `test/source-param.test.ts`, `test/filter.test.ts`, `test/tree.test.ts`: the source text, the filter grammar and the tree.
- `ui/scenes.ts`: empty, loading, error, populated and phone scenes.
- `artifacts/`: captures from a scratch instance on a demo repository: the range from trunk with its file tree
  (`code-viewer-desktop-01-range-tree.png`), a name's card with Go to definition and Find references (`-02-hover-card`),
  the Branch map drawer's entries (`-03-branch-map-entry`), "Open in viewer" on a VCS revision
  (`code-viewer-phone-01-vcs-open-in-viewer.png`) and the references sheet on a phone (`-02-references`).

## Not yet

- The Review context card has no "Open in viewer" action yet: the reviews plugin owns its card actions and has no
  contribution seam; the thread's changes open from the thread header, the thread row menu and the palette.
- `c` opens a line comment that becomes an annotation draft (`annotations.add` with the head's change id as its
  `revision`). Shiki runs in a worker (`@notrecode/web-plugin` `highlight-off-thread.ts`), the visible lines first, and
  a file over `code-viewer.highlightMaxBytes` (default 200 000 bytes) stays plain text. The renderer itself is
  `@notrecode/web-plugin/code-view`, shared with the Review panel.
- Unified deletions are not toned and unchanged runs are not collapsed.
- The tree is the viewer's own; it moves into `@notrecode/web-plugin` when a second plugin needs it.
- The `artifacts/` captures are taken by hand; `NOTRECODE_SCREENSHOTS=1` does not retake them yet.
