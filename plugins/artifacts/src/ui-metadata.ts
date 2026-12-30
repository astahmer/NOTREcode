import { PageCommands } from '@notrecode/runtime-contracts/page-commands'
import type { UiContribution } from '@notrecode/runtime-contracts/ui'
import { Schema } from 'effect'

/**
 * The thread parameter the Deliverables panel reads (`IslandParams`): the thread whose files it lists, so two panels of
 * two threads show their own deliverables, and no panel borrows another thread's.
 */
export const deliverablesThreadParam = 'threadId'

/**
 * The Deliverables panel (`VISION.md` line 118, "a view of deliverables"; `COMPARISON.md` "Rich artifacts"): the
 * store's files, or one thread's, as a day-grouped thumbnail grid with a real preview of images and Markdown, each
 * card's source conversation and message, URL filters and a lightbox with ← →. Its kind is declared next to the plugin
 * and its code is the island the page fetches from `@notrecode/artifacts/ui/deliverables` when a panel first draws it,
 * never with the page's first load.
 *
 * `multiple: true`: two panels keep their own loaded pages, filters and open lightbox.
 */
export const deliverablesPanel = {
  _tag: 'PanelKind',
  plugin: 'artifacts',
  id: 'deliverables',
  title: 'Deliverables',
  category: 'work',
  description: 'Files agents stored or a message attached, with a preview of each.',
  icon: 'package',
  multiple: true,
  source: { _tag: 'Island', module: '@notrecode/artifacts/ui/deliverables' },
} satisfies UiContribution

/**
 * The page and diagram card under each `artifacts.put` tool row: a stored HTML page in a sandboxed, no-network frame, a
 * Mermaid diagram through the diagrams plugin's `markdown.code:mermaid` item. The slot hands it the tool call as
 * `threadId` + `callId`; its code is the island the page fetches from `@notrecode/artifacts/ui/render-card`.
 */
export const renderCardSlot = {
  _tag: 'SlotItem',
  plugin: 'artifacts',
  slot: 'timeline.card:artifacts.put',
  id: 'artifacts.render-card',
  title: 'Page or diagram',
  source: { _tag: 'Island', module: '@notrecode/artifacts/ui/render-card' },
} satisfies UiContribution

/** The thread parameter the Media panel reads: the thread whose media it shows, or `everyThread`. */
export const mediaThreadParam = 'threadId'

/** The thread param of All media. An empty one is taken: the layout reads it as "follow the focused thread". */
export const everyThread = 'all'

/**
 * The Media panel (owner round 43, `plugins/artifacts/README.md`): every picture, page card and file
 * a thread's messages carry or name, as Google Photos' day-grouped grid with Telegram's shared-media scope, opened from
 * the thread's ⋯ and the palette. `threadId` is filled from the focused thread; `page.artifacts.allmedia` opens it with
 * `everyThread`. Two panels keep their own filters, order and open item (`PanelUrl`, rule 7).
 */
export const mediaPanel = {
  _tag: 'PanelKind',
  plugin: 'artifacts',
  id: 'media',
  title: 'Media',
  category: 'work',
  description: 'Every picture, page and file sent in a thread, by day.',
  icon: 'image',
  multiple: true,
  params: [mediaThreadParam, 'folder'],
  keywords: 'gallery photos screenshots images pictures files',
  source: { _tag: 'Island', module: '@notrecode/artifacts/ui/media' },
} satisfies UiContribution

/** Media… on one thread: the thread's ⋯, a tab's menu, the palette and WebMCP all run it. */
export const mediaCommand = {
  _tag: 'PageCommand',
  plugin: 'artifacts',
  id: 'page.artifacts.media',
  title: 'Media…',
  description: 'Open the Media panel on one thread: every picture, page and file its messages carry or name, by day, with who sent each and in which turn.',
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString })),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'media', params: { threadId: '{input.threadId}' } },
} satisfies UiContribution

/** The Media panel over every thread the person may read. */
export const allMediaCommand = {
  _tag: 'PageCommand',
  plugin: 'artifacts',
  id: 'page.artifacts.allmedia',
  title: 'All media',
  description: 'Open the Media panel over every thread: every picture, page and file, by day, filterable by thread, sender and kind.',
  input: PageCommands.input(Schema.Struct({})),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'media', params: { threadId: everyThread } },
  palette: [{ label: 'Open all media', icon: 'image', keywords: 'gallery photos screenshots images pictures files every thread', input: {} }],
} satisfies UiContribution

/** Media… as an entry of a thread tab's menu and the thread's ⋯ (a tab that is not a thread leaves it out). */
export const mediaMenuItem = {
  _tag: 'MenuItem',
  plugin: 'artifacts',
  id: 'media',
  menu: 'tab',
  title: 'Media…',
  icon: 'image',
  group: 'open',
  command: 'page.artifacts.media',
  input: { threadId: '{threadId}' },
} satisfies UiContribution

/**
 * The files an agent handed over, under each `artifacts.deliver` tool row: a row a file with its name, kind, size and
 * Download; a press on the row opens the File preview panel. The slot hands it the call's result as `output`.
 */
export const fileCardSlot = {
  _tag: 'SlotItem',
  plugin: 'artifacts',
  slot: 'timeline.card:artifacts.deliver',
  id: 'artifacts.file-card',
  title: 'Delivered files',
  source: { _tag: 'Island', module: '@notrecode/artifacts/ui/file-card' },
} satisfies UiContribution

/** A delivery's own timeline row: how many files, since the card under it names each one. */
export const deliverToolView = {
  _tag: 'ToolView',
  plugin: 'artifacts',
  id: 'artifacts.view.artifacts.deliver',
  tool: 'artifacts.deliver',
  label: 'Files delivered',
  summary: ['{input.files.length}'],
} satisfies UiContribution

/** What the File preview panel reads (`IslandParams`): the thread it opened from, the stored file and the name it was delivered under. */
export const filePreviewParams = { thread: 'threadId', id: 'id', name: 'name' } as const

/**
 * One stored file beside the thread that delivered it, as Claude's artifact pane: rendered Markdown, a page, an image, a
 * PDF or text, with Copy and Download. One per thread (`threadId` is its key), so the next file pressed replaces the one
 * shown instead of stacking tabs; two threads keep their own.
 */
export const filePreviewPanel = {
  _tag: 'PanelKind',
  plugin: 'artifacts',
  id: 'file-preview',
  title: 'File preview',
  category: 'work',
  description: 'One file an agent handed over, rendered, with Copy and Download.',
  icon: 'file',
  multiple: true,
  // The file fills the pane: a page, a PDF and code are as wide as the room they get.
  pageColumn: false,
  params: [filePreviewParams.thread, filePreviewParams.id, filePreviewParams.name],
  needs: [filePreviewParams.id],
  instanceKey: filePreviewParams.thread,
  opensIn: 'beside',
  keywords: 'download readme document markdown pdf csv table',
  source: { _tag: 'Island', module: '@notrecode/artifacts/ui/file-preview' },
} satisfies UiContribution

/** Opens the File preview panel on one stored file: the card's rows, an agent and WebMCP all run it. */
export const filePreviewCommand = {
  _tag: 'PageCommand',
  plugin: 'artifacts',
  id: 'page.artifacts.preview',
  title: 'Preview file',
  description:
    'Show one stored file in the File preview panel beside a thread: `id` is the artifact id `artifacts.deliver` or `artifacts.put` answered, `name` the file name to show. The panel of that thread loads the new file.',
  input: PageCommands.input(Schema.Struct({ threadId: Schema.NonEmptyString, id: Schema.NonEmptyString, name: Schema.String })),
  authority: 'any',
  readOnly: true,
  run: { _tag: 'OpenPanel', kind: 'file-preview', params: { threadId: '{input.threadId}', id: '{input.id}', name: '{input.name}' } },
} satisfies UiContribution

/**
 * A closed ```` ```csv ```` or ```` ```tsv ```` fence drawn as a table, in place of its code (`markdown.code:<language>`), wherever
 * the page draws Markdown. The block keeps its bar and Copy; with this plugin off the fence stays code.
 */
const tableBlock = (language: 'csv' | 'tsv') =>
  ({
    _tag: 'SlotItem',
    plugin: 'artifacts',
    slot: `markdown.code:${language}`,
    id: `artifacts.${language}-block`,
    title: `${language.toUpperCase()} table`,
    source: { _tag: 'Island', module: '@notrecode/artifacts/ui/table-block' },
  }) satisfies UiContribution

export const tableBlocks = [tableBlock('csv'), tableBlock('tsv')]
