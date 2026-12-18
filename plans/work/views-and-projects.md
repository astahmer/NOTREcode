# Views and project scope in the web shell (2026-12-17)

Status: `DECIDED` (owner, 2026-12-16/17, after mockup rounds A → B9 and M1); nothing built.

Two new shell concepts, each its own plugin and each off on a fresh install:

1. **Views**: several live workspaces side by side, each with a name, a colour, its own projects, its own open tabs and its own dock layout. Switching view swaps the whole workspace (Arc Spaces).
2. **Project scope**: project bubbles (All + the view's projects) choose the project of the panels that today carry their own project dropdown (Threads, VCS history), and the dropdowns go away.

The mockups are on the Doop canvas `0_GiHd9ZvH` ("NOTREcode — Vues & Projets"): frames B4 (the owner's own view bar), B8 (desktop layout), B9 (juggling sequence), M1 (phone). Decisions taken on the canvas are also in its Memory.

**Resume here:** V1–V7 built on local branch `vp/integrate` (nothing pushed). Council round 2 (two Claude seats, Opus and Sonnet; Flash not configured): median 5.5 each, below 8. Shared defects to fix next: phone thread list floats under ~150 px of empty space; the phone header does not name the view; app launchers in tinted squares compete with project bubbles (make them plain glyphs, a divider after the projects); the current-project mark should be the same pill on phone and desktop, in the project colour; the column-2 tint should be a light wash; count badges are full pills. The "+" that adds a project to the view and Remove from view landed (VP16); project pictures landed (VP17: set, detected, bubble menu; a detected-cache refresh and a CLI `--file` flag are not done); the view switch no longer flashes the next view's bubbles (VP15). Kept as decided by the owner, not changed: the dark view bar (B4), the tinted column 2 (VP8). A test instance waits for the owner's feedback.

## 1. Decisions

| #   | Topic                    | Status    | Direction                                                                                                                                                                                                                                                                                                                         |
| --- | ------------------------ | --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| VP1 | Two independent features | `DECIDED` | Views and project scope are separate plugins. Any combination works: neither (today's shell), views only, project scope only, both. Disabling either returns that part of the shell to today's behaviour (golden rule 1).                                                                                                          |
| VP2 | Defaults                 | `DECIDED` | Both off on a fresh install: the shell looks like today until the person turns one on.                                                                                                                                                                                                                                            |
| VP3 | A view wraps a layout    | `DECIDED` | A view is a live dock layout plus a name, a colour, a list of projects and its open tabs. With views off there is one implicit view, which is today's single layout. Views sit above layouts: the views switch is a shell setting (per installation, overridable per device), never a property of a layout.                     |
| VP4 | Project scope is layout  | `DECIDED` | The bubble column and the project-apps column are layout areas, like the docks. A layout (and so a view, and a preset) includes them or not, so one view can have project scope and another not.                                                                                                                                 |
| VP5 | Two levels of preset     | `DECIDED` | A **layout preset** (today's `docklayout.presets.*`) replaces the current view's layout only. A **workspace preset** (new) describes the whole screen: views on or off, the views (name, colour, projects), each view's layout and project scope. Applying a workspace preset with views off turns views off. Both export and import (golden rule 5). |
| VP6 | Turning views off        | `DECIDED` | The current view's layout becomes the single layout; the other views are set aside, not deleted, and come back unchanged when views are turned on again; the switch can be undone (golden rule 17).                                                                                                                              |
| VP7 | Plugins declare scope    | `DECIDED` | A panel kind or rail item declares, as data, whether it follows the project (`follows project`) or is global. Undeclared means global (golden rule 16). A panel that follows the project shows its own project dropdown when project scope is off in the current layout, and hides it and follows the bubble when it is on. Today: Threads (`plugins/threads/src/ui/project-picker.ts`) and VCS history (`plugins/workspace/src/ui/vcs-history.ts`). |
| VP8 | Desktop layout (B8)      | `DECIDED` | View bar on top (B4): the app's chrome tone (owner, 2026-12-18: not black), active view tab filled with the view colour and joined to a stripe of that colour below. Column 1 (60 px): All + project bubbles on top, the global rail items in the foot (Usage, theme, links, plugins, settings, connection). Column 2 (60 px, tinted with the project colour, the project name on top): only the items that follow the project. Thread list 240 px, status bar unchanged. |
| VP9 | Juggling tabs (B9)       | `DECIDED` | Focusing a tab moves the bubble to that tab's project and reloads the open side panel, so the lit bubble always names the current project. Clicking a bubble reloads only the open side panel; open tabs are never touched. A thread never changes project.                                                                         |
| VP10 | The ring (B9)           | `DECIDED` | After a bubble click, the clicked bubble is filled (it drives the side panel) and the active tab's project keeps a ring in its colour; the ring on the active tab's bubble stays. The "Active tab · Back" line and the project name above column 2 were removed (owner, 2026-12-18); the phone drawer's box keeps the name as its first row. The next tab change realigns everything. |
| VP11 | Phone (M1)              | `DECIDED` | No view bar on the thread screen, only a 6 px stripe in the active view's colour. A project chip with its mini-bubble under the tabs opens the drawer. The drawer holds, top to bottom: the views as buttons, a scrolling row of bubbles, the project's apps (Threads, VCS) on its tint, the list, the global rows.             |
| VP12 | All                     | `DECIDED` | All aggregates every project of the view: the side panel groups by project, each row and tab carries its project's colour dot, and a new thread asks for a project.                                                                                                                                                               |
| VP13 | Views per device        | `DECIDED` (owner, 2026-12-18) | A device can only turn views off for itself (`views.devices.set { device, views: 'off' }`); turning them on for one device while the installation has them off is refused, since it would show views parked for everyone. Settings row and page command still missing. |
| VP14 | Reorder by drag (owner, 2026-12-18) | `DECIDED` | Project bubbles and view tabs reorder by dragging, as the rail's launchers do: Effect UI's HTML drag and drop (the one the rail foot and Organize rail use), the half dropped on says before or after, the rail's 2 px accent insertion line. All stays first and does not drag. Each drop is a page command: a view's tabs `page.views.move` (`views.move { id, to }`, clamped); bubbles `page.views.projects` (`views.update { id, projects }`) while the page names the view's projects (`data-view-projects` with `data-view-id`), else `page.projectscope.move` (`projects.move`). Keyboard: Alt with an arrow on a focused bubble; Move left / Move right in a tab's menu. |
| VP15 | A view switch shows its projects with its layout (owner, 2026-12-18) | `DECIDED` | From a view whose layout scopes the project to one whose layout does not, the bubbles redrew with the next view's projects, then vanished: the bar wrote `data-view-projects` on the press, before `page.layout.reload` swapped the layout. The bar now holds a switch's projects (`data-view-projects-next`, `pageScope.setViewProjects(…, withLayout)`), the shell moves them onto the page in the pass that writes the reloaded layout's `data-layout-project-scope` (`ShellModel.layoutReloads`, `ViewProjectsOnPage.promote`), and the bubbles read both as one value (`pageScope.shownLayoutChanges`). |
| VP16 | Add and remove a view's projects (owner, 2026-12-18) | `DECIDED` | While a view names the projects, a `+` ends the bubbles (rail column and drawer row): the threads plugin's Add project picker (`@notrecode/threads/project-picker`, lent by the page) with the view's projects left out (`exclude`) and its own trigger name; its pick joins the view, last. A bubble's context menu (right click, context-menu key, long press where the browser sends `contextmenu`) offers Remove from view; the project and its threads stay, and the side views following it go back to All. Both run `page.views.projects`. With no view naming projects there is neither. Palette rows: not yet, they need a query listing the active view's projects and two operations that add or remove one path (rows cannot compute a list minus one). |
| VP17 | A project's picture (owner, 2026-12-18) | `DECIDED` | A bubble can draw a picture instead of the initials (Discord's server icons, Orca's repo icons), same size and corners, the pill and the ring unchanged, and the initials again when the picture fails to load; the phone chip's mini bubble too. **Data:** a base64 `data:` URL in the threads plugin's `projects` table (`image`, migration `013-project-image`), returned by `projects.list` with `imageSource: 'set' \| 'detected' \| null`. Chosen over an artifact reference: the picture is one small value that belongs to the project row, the rail needs every picture at once with the list it already reads, and the artifacts plugin can be off (golden rule 1) or prune it. `ProjectImage` (Schema) keeps PNG, JPEG, WebP, ICO and SVG of at most 256 KB (participants' avatar limit), the bytes matching the type; an SVG carrying script, an event handler, `javascript:`, an embedded document or an outside reference is refused, not cleaned. **Operation:** `projects.setImage { path, image \| null }`, `@ui` only (a paired token or a guest reads the list but does not change it), a typed `ProjectImageRejected` with a hint; CLI `notre projects set-image <path> --image "data:image/png;base64,$(base64 -w0 logo.png)"` (the generated CLI reads no file; clearing is `--input '{"path":…,"image":null}'`); page command `page.projectscope.image`. **Detection:** on by default (`plugins.builtin.threads.config.detectProjectImages`), read-only, never writes the folder: a project with no set picture shows the first of logo.svg/png, icon.svg/png, .github/logo.*, assets/logo.*, favicon.svg/png/ico, public/favicon.* that is a regular file inside the folder and passes `ProjectImage`; logos before favicons (a favicon is often a 16 px letter). Read once per server start and kept in memory. Clearing a set picture brings a detected one back; only the setting hides it. **Menu:** every project bubble's context menu offers Change image… (the page's own hidden file input, the file read client-side into a data URL, type and size checked there too) and, while a person set one, Remove image; Remove from view stays for views. Both draw at once. |

## 2. Model (to settle in V1)

- `View`: `{ id, name, color, projects: ProjectId[], layout: LayoutDocument, projectScope: boolean }`; its open tabs are the panels in its layout.
- `Workspace`: `{ views: { enabled: boolean, active: ViewId, list: View[], parked: View[] } }`; with views off, `list` holds one implicit view.
- Active project: derived from the focused tab when it has a project; a bubble click sets a side-panel override cleared by the next tab change (VP9, VP10).
- Panel kind and rail item metadata gain `project: 'follows' | 'global'` (default `global`).
- Operations (every channel, golden rule 3): `views.list`, `views.create`, `views.update`, `views.switch`, `views.remove` (destructive opt-in), `views.enable`/`views.disable`; workspace presets under the existing presets family (`docklayout.presets.*` gains a `workspace` kind, or a sibling family; decide in V1).

## 3. Chunks

| #   | Chunk                                                                                                                         | State       |
| --- | ----------------------------------------------------------------------------------------------------------------------------- | ----------- |
| V1  | Contracts: `View`, `Workspace`, the `project` scope field on panel kinds and rail items, operations, workspace preset shape    | not started |
| V2  | `project-scope` plugin: bubble column, project-apps column, Threads and VCS follow the bubble, dropdowns hidden when on       | not started |
| V3  | Juggling rules VP9/VP10 (focused tab → bubble → side panel, bubble click → side panel only, the ring)                         | not started |
| V4  | `views` plugin: view bar (B4), one layout per view, switch, create/rename/colour/remove, park and restore when turned off     | not started |
| V5  | Workspace presets: save, apply (including views off), export, import, undo                                                    | not started |
| V6  | Phone (M1): stripe, project chip, drawer with views, bubbles and apps                                                          | not started |
| V7  | Proof: a test per combination of VP1 (four rows), two views kept independent, desktop and phone screenshots, any-plugin-off rows for both plugins | not started |

## 4. Open

1. Which other panels follow the project (Terminal, Checks, Board, Diff)? Global until a panel declares otherwise.
2. What column 2 shows when All is active (proposed: "ALL" label, apps aggregate every project).
3. The TUI's counterpart of views and bubbles.
4. Where views and their colours are stored (per installation with a per-device override, VP3) and how a device without the views plugin reads a workspace that has views.

## 5. References borrowed

Arc Spaces (one colour and one workspace per space), Discord's server column (bubbles, pill, badges), Chrome tab groups (the active tab joined to a coloured band), VS Code Peacock (a coloured bar per workspace), VS Code multi-root (the focused editor chooses the project), Slack's workspace switcher (views in the phone drawer).

## 6. Execution (2026-12-17)

No jj repository in this checkout: each executor works in its own git worktree on a local branch `vp/<chunk>`; nothing is pushed. The lead merges the branches in order and runs the checks. Code map (facts the chunks rely on):

- Panel kinds and slot items: `PanelKind` / `SlotItem` in `packages/runtime-contracts/src/ui.ts` (~803, ~875); the shell registry spreads every field (`plugins/docklayout/src/ui/sources.ts` 609-623), so a new field needs no shell edit.
- Rail: `railBelowAdd` draws the `shell.rail-projects` region (`apps/web/src/web/shell/shell-view.ts` 187-200, 840-856); nobody fills it today. The phone drawer turns it into "Projects" rows (`sidebar.ts`).
- Layout: `LayoutFields` in `plugins/docklayout/src/layout/schema.ts` 228-247; documents per device and presets in `plugins/docklayout/src/plugin.ts` (SQLite); shell store `apps/web/src/web/shell/layout-store.ts`.
- Project filters today: the thread list's Combobox `projectPicker()` in `plugins/threads/src/ui/thread-list.ts` ~2326 (URL field `project`, `''` = all); VCS history's root `SelectField` in `plugins/workspace/src/ui/vcs-history.ts` ~1460 (follows the focused thread through `FocusedThread`). A project id is an absolute path (`KnownProject`, `projects.list`).
- Page-level client state pattern: `packages/web-plugin/src/focused-thread.ts` (an `<html>` attribute plus a MutationObserver stream).
- New built-in plugin template: `plugins/keep-awake`; register in `packages/runtime/distribution.json` (`packages` and `plugins.builtin`, `"enabled": false`), `apps/web/package.json`, `docs/catalog/<id>.md`, then `node --run regen`.

### Waves

| Wave | Chunks (parallel inside a wave)                              | Needs          | Owns (disjoint)                                                                                              |
| ---- | ------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------ |
| 1    | V1 contracts                                                  | —              | `packages/runtime-contracts/src/ui.ts`, `packages/web-plugin/src/scoped-project.ts`, `plugins/docklayout/src/layout/schema.ts`, the two `ui-metadata.ts` declarations, `plugins/views/{package.json,src/contracts.ts}` |
| 2    | A: V2 + V3 `project-scope` · B: V4 `views`                    | V1             | A: `plugins/project-scope/**`, `plugins/threads/src/ui/thread-list.ts`, `plugins/workspace/src/ui/vcs-history.ts`. B: `plugins/views/**`, `apps/web/src/web/shell/**` (view bar region) |
| 3    | C: V5 workspace presets · D: V6 phone                         | A, B           | C: `plugins/views/src/presets*`. D: `apps/web/src/web/shell/sidebar.ts`, the phone parts of both plugins     |
| 4    | V7 proofs + a Claude design review of B8/B9/M1 against the screenshots | all    | tests and `apps/web/artifacts/` only                                                                         |

Shared generated files (`distribution.json`, `apps/web/package.json`, `pnpm-lock.yaml`, `*.gen.ts`): each wave-2 branch edits its own entries; the lead resolves by rerunning `node --run regen` after the merge.

### V1 decisions (settled here)

1. `ProjectScope = Schema.Literals(['follows', 'global'])`; `project?: ProjectScope` on `PanelKind` and `SlotItem`; undeclared = global. Threads (`threads` kind) and VCS history (`vcsHistoryPanel`) declare `follows`.
2. VP4: `projectScope?: boolean` on the layout (`LayoutFields`); absent = off. It travels with layout presets unchanged.
3. The scoped project is page state, like the focused thread: `<html data-scoped-project>`; attribute absent = scope off (panels show their own dropdown), `''` = All, else a project path. `ScopedProject` service in `packages/web-plugin/src/scoped-project.ts` (`current`, `changes`, `switches`). Only the `project-scope` island writes it.
4. Views storage: per installation, in the `views` plugin's own table, served by `views.*` operations; the shell keeps loading its layout through `docklayout.get/set`, and the views plugin maps the device's document to the active view with `around` contributions on those operations, so docklayout learns nothing about views (architecture rule 2).
5. Workspace presets are `views.presets.{list,get,save,apply,remove,export,import}` (a sibling family; layout presets stay in docklayout). `remove` and `views.remove` take `confirm: true` with no default; without it they return a preview (golden rule 17).

### Done per chunk

- V1: decode tests for the new fields and the views contracts; `pnpm exec vitest run --project unit apps/web/test/ui-metadata-contract.test.ts plugins/docklayout/test` green; `node --run typecheck` clean.
- V2/V3: an island test per follower (dropdown shown with no attribute, hidden and following with it); a test of VP9/VP10 (tab focus moves the bubble; bubble click leaves tabs untouched; the ring); `shell-regions.effect.test.ts` updated; plugin off → today's shell.
- V4: two views keep independent layouts (two instances, change one); switch, park on disable, restore on enable, undo; authz refusal test per operation.
- V5: apply with views off turns views off; export → import round trip.
- V6/V7: desktop and phone screenshots (`NOTRECODE_SCREENSHOTS=1`); the four VP1 combinations; each plugin off boots.
