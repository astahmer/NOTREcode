import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { BrowsedFolder, KnownProject, projectsAdd, projectsBrowse, projectsList } from '../projects-contracts.ts'
import { threadsGet } from '../contracts.ts'
import { Effect, Schema, Stream } from 'effect'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { PhoneLook } from '@notrecode/web-plugin/phone-look'
import { folderPicker } from '@notrecode/web-plugin/folder-picker'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { KernelClient } from '@notrecode/web-plugin/client'
import { HostCall } from '@notrecode/web-plugin/host-call'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { projectName, projectNames } from './project-names.ts'

/** The picker's naming of a folder, for a line that names a project without drawing the picker. */
export { projectName, projectNames } from './project-names.ts'
import { ThreadRow } from './thread-list-helpers.ts'
import { ProjectMark } from './project-mark.ts'
import { projectDropTarget, projectTargetAttribute, readProjectDrop } from '@notrecode/web-plugin/project-drag'

/**
 * t3code's project picker, as a combobox over the server's folders: an empty search lists the recent projects, a typed
 * path (`~/dev/`, `/srv/app`) lists the folders under it through `projects.browse`, and Enter on a folder opens it
 * (`~/dev/` → `~/dev/notrecode/`) until "Use …" picks the folder that is open. `choose` is the new-thread page's folder
 * chip (`Chose`, `''` for the server's own folder); `add` is the thread list's Add project (`projects.add`, then `Added`).
 * A thread that exists draws its folder as a quiet chip: a thread never moves.
 */

const PickerMode = Schema.Literals(['choose', 'add'])

const Browse = Schema.Struct({
  directory: Schema.String,
  parent: Schema.NullOr(Schema.String),
  home: Schema.String,
  filter: Schema.String,
  folders: Schema.Array(BrowsedFolder),
  truncated: Schema.Boolean,
})
type Browse = typeof Browse.Type

/** `host`: the paired server whose folders the chip lists (`web.serverInvoke`); `''` is this server. */
const PickerProps = Schema.Struct({
  id: Schema.String,
  mode: PickerMode,
  openInitially: Schema.optionalKey(Schema.Boolean),
  project: Schema.String,
  threadId: Schema.String,
  host: Schema.optionalKey(Schema.String),
  /** Add mode's trigger drawn as a rail tile (the rail's Add project): its class, and the popup opens to its right. */
  railTrigger: Schema.optionalKey(Schema.String),
  /** Add mode's trigger drawn as a head icon (the thread list's toolbar): its class and a folder-plus. */
  headTrigger: Schema.optionalKey(Schema.String),
  /**
   * The id of an element the popup opens beside, as the thread list's View menu does (owner, 2026-12-19): past its
   * inline end, top-aligned, so it clears the sidebar instead of covering its rows.
   */
  besideAnchor: Schema.optionalKey(Schema.String),
  /**
   * Add mode opened from elsewhere (`folderPicker.open`): its trigger is drawn unseen, as
   * the anchor, and closing gives focus to the element with this id instead of that trigger.
   */
  returnFocus: Schema.optionalKey(
    Schema.String,
  ) /** The side the popup opens on, when not the trigger's own (a rail tile's right, Add project's bottom, the chip's top). */,
  side: Schema.optionalKey(Schema.Literals(['top', 'right', 'bottom'])),
  /** Add mode's trigger's name and tip (`Add project` when left out): what the pick adds the folder to. */
  addLabel: Schema.optionalKey(Schema.String),
  /** Known projects the list leaves out (the project bubbles' `+` offers only the ones its view does not name yet). */
  exclude: Schema.optionalKey(Schema.Array(Schema.String)),
  /** A phone's New page with `threads.newPageHeading` on: the chooser is a bordered 44 px control wearing the project's picture. */
  newPage: Schema.optionalKey(Schema.Boolean),
})

export const ProjectPickerEvents = UiSchema.TaggedEnum({
  Chose: { project: Schema.String },
  Added: { path: Schema.String },
  /** Clone a repository…: the page opens the clone dialog (`page.composer.clone`), into `parent`, with what was typed. */
  RequestedClone: { source: Schema.String, parent: Schema.String },
})

export const PickerMessage = UiSchema.TaggedEnum({
  Toggled: { open: Schema.Boolean },
  Typed: { value: Schema.String },
  Loaded: {
    projects: Schema.Array(KnownProject),
    server: Schema.String,
    home: Schema.String,
    /** Each recent project's picture (`projects.list`'s `image`), by path; a project without one is absent or `null`. */
    icons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  },
  LoadedThread: { project: Schema.NullOr(Schema.String) },
  /** `threads.projectTiles` arrived (`project-tiles`): whether the New page draws recent projects as tiles. */
  LoadedProjectTiles: { projectTiles: Schema.Boolean },
  Browsed: { query: Schema.String, result: Schema.NullOr(Browse), error: Schema.String },
  Picked: { value: Schema.String },
  Closing: {},
  Added: { path: Schema.String, error: Schema.String },
})

/** Item values: what a pick does is in its prefix, so a folder name can never be mistaken for an action. */
const noFolderValue = 'none'
const cloneValue = 'clone'
const pick = (path: string) => `pick:${path}`
const open = (path: string) => `open:${path}`

const isTypedPath = (query: string) => query.startsWith('/') || query.startsWith('~')

/** A pasted clone address (t3code's Git URL source): the picker offers to clone it instead of searching for it. */
const isCloneAddress = (query: string) => /^(?:https?:\/\/|ssh:\/\/|git@)\S+$/u.test(query)

/** Where a clone goes: beside the most recent project (`~/dev/app` → `~/dev`), else the home folder. */
const cloneParent = (model: { readonly projects: ReadonlyArray<KnownProject>; readonly home: string }) => {
  const recent = model.projects[0]?.path
  if (recent === undefined) return '~'
  const parent = recent.slice(0, Math.max(recent.lastIndexOf('/'), 1))
  return tilde(parent, model.home)
}

/**
 * t3code's browse: a typed path is a folder and a name being typed in it (`~/dev/notre` → `~/dev/` and `notre`). The folder
 * is read once; the name filters its rows here, so a keystroke never waits on the server or picks from a stale list.
 */
const splitTyped = (query: string) => {
  if (query === '~') return { directory: '~/', leaf: '' }
  const cut = query.lastIndexOf('/')
  return { directory: query.slice(0, cut + 1), leaf: query.slice(cut + 1) }
}

/** What `projects.browse` is asked for a query: the folder alone, or with a hidden name's dot (hidden folders list only then). */
const browseRequest = (query: string) => {
  if (!isTypedPath(query)) return query
  const typed = splitTyped(query)
  return typed.leaf.startsWith('.') ? `${typed.directory}.` : typed.directory
}

/** `~` for the home folder, so a row reads `~/dev/<repo>`, never one person’s absolute home. */
const tilde = (path: string, home: string) => {
  if (home === '' || home === '/') return path
  if (path === home) return '~'
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

/** What `runtime.info` says of the server's own folder, the one field the picker reads. */
const decodeInfo = Schema.decodeUnknownOption(Schema.Struct({ project: Schema.NullOr(Schema.String) }))

/** The recent projects, the server's own folder and the home folder, read when the popup opens. */
export class LoadProjects extends Command.Service<LoadProjects>()('project-picker/Load', {
  args: { host: Schema.String },
  success: PickerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ host }) =>
        Effect.gen(function* () {
          const listed = yield* HostCall.typed(client, host, projectsList, {}).pipe(Effect.orElseSucceed(() => ({ projects: [] })))
          const info = yield* HostCall.call(client, { host, operation: 'runtime.info', input: {}, readOnly: true }).pipe(Effect.option)
          const server = info._tag === 'Some' ? decodeInfo(info.value) : undefined
          const home = yield* HostCall.typed(client, host, projectsBrowse, { path: '~' }).pipe(
            Effect.map(result => result.home),
            Effect.orElseSucceed(() => ''),
          )

          return PickerMessage.Loaded({
            icons: Object.fromEntries(listed.projects.map(project => [project.path, project.image])),
            projects: listed.projects,
            server: server !== undefined && server._tag === 'Some' ? (server.value.project ?? '') : '',
            home,
          })
        })
    }),
  )
}

export class LoadThread extends Command.Service<LoadThread>()('project-picker/Thread', { args: { threadId: Schema.String }, success: PickerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }) =>
        client.invoke(threadsGet, { thread: threadId }).pipe(
          Effect.map(thread => PickerMessage.LoadedThread({ project: thread.project })),
          Effect.orElseSucceed(() => PickerMessage.LoadedThread({ project: null })),
        )
    }),
  )
}

/** The folders under the typed path; a newer keystroke cancels the read before it (`switch`). */
export class BrowseFolders extends Command.Service<BrowseFolders>()('project-picker/Browse', {
  args: { query: Schema.String, host: Schema.String },
  success: PickerMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ query, host }) =>
        HostCall.typed(client, host, projectsBrowse, { path: query }).pipe(
          Effect.map(result => PickerMessage.Browsed({ query, result, error: '' })),
          Effect.catch(error => Effect.succeed(PickerMessage.Browsed({ query, result: null, error: describeError(error) }))),
        )
    }),
  )
}

/** A folder picked from the browser joins the known projects, so it is a recent project next time. */
export class AddProject extends Command.Service<AddProject>()('project-picker/Add', {
  args: { path: Schema.String, host: Schema.String },
  success: PickerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ path, host }) =>
        HostCall.typed(client, host, projectsAdd, { path }).pipe(
          Effect.map(project => PickerMessage.Added({ path: project.path, error: '' })),
          Effect.catch(error => Effect.succeed(PickerMessage.Added({ path, error: describeError(error) }))),
        )
    }),
  )
}

const chipBase = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 0.75,
  maxWidth: '220px',
  height: '28px',
  paddingInline: 1,
  borderWidth: 0,
  borderStyle: 'solid',
  borderRadius: 'md',
  backgroundColor: 'transparent',
  color: 'fg-muted',
  font: 'inherit',
  fontSize: 'sm',
  cursor: 'pointer',
  _hover: { backgroundColor: 'bg-hover', color: 'fg' },
  _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  phone: { height: '44px', maxWidth: '160px' },
} as const

/** The New page's chooser on a phone: a bordered 44 px control, a raised surface and 13 px medium text. */
const newPageChipBase = {
  ...chipBase,
  height: '44px',
  minWidth: 0,
  paddingInline: 1.5,
  borderWidth: '1px',
  borderColor: 'border',
  backgroundColor: 'bg-raised',
  boxShadow: 'raised',
  color: 'fg',
  fontWeight: 'medium',
  // The row is 358 px on a 390 px phone: the two choosers and their 8 px gap fit, and the project's name is cut only once
  // the row is really full (the project's chooser gives way before the machine's).
  phone: { height: '44px', flexShrink: 100 },
} as const

const styles = {
  chip: css.class(chipBase),
  newPageChip: css.class(newPageChipBase),
  /** The project's picture inside the chooser: `ProjectMark` at 20 px, a step over its regular row size. */
  chipMark: css.class({ flex: 'none', display: 'inline-flex', '& [data-project-mark]': { width: '20px', height: '20px' } }),
  quiet: css.class({ cursor: 'default', _hover: { backgroundColor: 'transparent', color: 'fg-muted' } }),
  positioner: css.class({
    margin: 0,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    overflow: 'visible',
    outline: 'none',
    zIndex: 30,
    // A tight pane hides the chip it anchors to (`paneTight`, folded into ⋯): the popup it opens still shows.
    visibility: 'visible',
    '&:not([style*="--anchor-width"])': { opacity: 0, pointerEvents: 'none' },
  }),
  popup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    width: '360px',
    maxHeight: 'min(440px, var(--available-height, 440px))',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
    // A phone's picker is a bottom sheet (DSH): the whole width, over the home bar.
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      bottom: 0,
      width: 'auto',
      maxHeight: '80dvh',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      paddingBottom: 1.5,
    },
  }),
  searchBox: css.class({ position: 'relative', flex: 'none', marginBottom: 0.5, color: 'fg-subtle' }),
  searchIcon: css.class({ position: 'absolute', top: 0, bottom: 0, left: '10px', display: 'flex', alignItems: 'center', pointerEvents: 'none' }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '32px',
    paddingBlock: 0,
    paddingRight: 1.25,
    paddingLeft: 4,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    appearance: 'none',
    outline: 'none',
    _focusVisible: { borderColor: 'focus' },
    phone: { height: '44px', fontSize: 'lg' },
  }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 'px', minHeight: 0, overflowY: 'auto' }),
  heading: css.class({ paddingInline: 1.25, paddingTop: 0.75, paddingBottom: 0.25, color: 'fg-subtle', fontSize: 'xs', fontWeight: 'medium' }),
  folderRow: css.class({ display: 'flex', alignItems: 'center', gap: 1.25, paddingInlineStart: '10px' }),
  folderName: css.class({ flex: 1, minWidth: 0 }),
  folderAction: css.class({
    minWidth: '44px',
    minHeight: '32px',
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'center',
    phone: { minHeight: '44px' },
  }),
  entry: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    phone: { minHeight: '44px' },
  }),
  label: css.class({ flex: 1, minWidth: 0 }),
  searchHinted: css.class({ $raw: { paddingRight: '96px' } }),
  enterHint: css.class({
    position: 'absolute',
    top: 0,
    bottom: 0,
    right: '10px',
    display: 'flex',
    alignItems: 'center',
    color: 'fg-subtle',
    fontSize: 'xs',
    pointerEvents: 'none',
    phone: { display: 'none' },
  }),
  separator: css.class({ height: '1px', marginBlock: 0.5, backgroundColor: 'border' }),
  /** The folder that tells two projects of the same name apart, muted after the name (VS Code's `index.ts · src/a`). */
  suffix: css.class({ flex: 'none', color: 'fg-subtle', fontSize: 'xs' }),
  path: css.class({ flex: 'none', maxWidth: '45%', color: 'fg-subtle', fontSize: 'xs' }),
  /** The New page's recent projects as tiles: four across a 390 px sheet, wrapping so every one stays reachable. */
  tiles: css.class({
    display: 'grid',
    gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
    gap: 0.5,
    paddingInline: 0.5,
    paddingBlock: 0.25,
  }),
  tile: css.class({
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'center',
    gap: 0.5,
    minWidth: 0,
    minHeight: '44px',
    paddingBlock: 0.75,
    paddingInline: 0.25,
    borderRadius: 'md',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': {
      backgroundColor: 'bg-hover',
      outlineWidth: '2px',
      outlineStyle: 'solid',
      outlineColor: 'focus',
      outlineOffset: '-2px',
    },
    '&[aria-selected="true"]': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent', outlineOffset: '-2px' },
    phone: { minHeight: '44px' },
  }),
  tileLabel: css.class({ width: '100%', textAlign: 'center', fontSize: 'xs' }),
  icon: css.class({ flex: 'none', color: 'fg-muted' }),
  note: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'sm' }),
  error: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'danger-ink', fontSize: 'sm' }),
}

const PickerModel = Schema.Struct({
  open: Schema.Boolean,
  /** `threads.projectTiles`, read when the picker opens: large picture tiles for the New page's recent projects. */
  projectTiles: Schema.Boolean,
  query: Schema.String,
  projects: Schema.Array(KnownProject),
  icons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  server: Schema.String,
  home: Schema.String,
  browse: Schema.NullOr(Browse),
  /** The requested directory. A null listing keeps its actions disabled until this request succeeds. */
  browsed: Schema.String,
  /**
   * The row that opened the folder being read, `''` otherwise. It stays in the list during the read: the kit drops the
   * highlight when a key comes up over an empty list, and the next Enter would take nothing.
   */
  opening: Schema.String,
  /** The folder of the thread this chip belongs to, once read; `null` before or when it has none. */
  threadProject: Schema.NullOr(Schema.String),
  /** The thread was read: one with no folder draws "Pick a folder" instead of nothing. */
  threadLoaded: Schema.Boolean,
  error: Schema.String,
})
type PickerModel = typeof PickerModel.Type

/** Focus back on the control that opened an unseen picker (`returnFocus`), once the popup has closed. */
const FocusElement = Command.make('project-picker/FocusElement', { args: { id: Schema.String } }, ({ id }) =>
  Effect.sync(() => document.getElementById(id)?.focus()).pipe(Effect.as(Component.noop)),
)

/** `threads.projectTiles` (`config.get`, read-only, one key): a server that cannot say keeps the rows. */
const projectTilesKey = 'threads.projectTiles'
const ConfiguredProjectTiles = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Json })) })
const readProjectTiles = Stream.fromEffect(
  Effect.gen(function* () {
    const answer = yield* KernelClient.use(client => client.invokeById('config.get', { keys: [projectTilesKey] }, { readOnly: true }))
    const { settings } = yield* Schema.decodeUnknownEffect(ConfiguredProjectTiles)(answer)

    return PickerMessage.LoadedProjectTiles({ projectTiles: settings[0]?.value === true })
  }).pipe(Effect.catch(() => Effect.succeed(PickerMessage.LoadedProjectTiles({ projectTiles: false })))),
)

const PickerDef = Html.component({ name: 'ProjectPicker', props: PickerProps, model: PickerModel, message: PickerMessage, events: ProjectPickerEvents })

interface Row {
  readonly value: string
  readonly label: string
  readonly detail: string
  readonly icon: string
  readonly section: string
  /** The folder that tells two projects of the same name apart, drawn muted after the label (VS Code's `a · src/a`). */
  readonly suffix: string
  /** A recent project's path: the row wears its mark (`ProjectMark`) instead of the folder icon. */
  readonly project?: string
}

const rowsOf = (model: PickerModel, mode: typeof PickerMode.Type, forThread: boolean, exclude: ReadonlyArray<string>): ReadonlyArray<Row> => {
  const query = model.query.trim()
  const useLabel = mode === 'add' ? 'Add' : 'Use'
  // Several folders may be called `project`: each namesake grows the shortest parent run that tells it apart.
  const names = projectNames(model.projects.map(project => project.path))
  const known = model.projects
    .filter(project => !exclude.includes(project.path))
    .map(project => ({
      value: pick(project.path),
      label: names.get(project.path)?.name ?? project.name,
      detail: tilde(project.path, model.home),
      icon: iconMasks.folder,
      section: mode === 'add' ? 'Recent' : 'Recent projects',
      suffix: names.get(project.path)?.suffix ?? '',
      project: project.path,
    }))
  // Only names within the same directory reuse a listing.
  const browse = model.browse
  const leaf = isTypedPath(query) ? splitTyped(query).leaf.toLowerCase() : ''
  const matching = (browse?.folders ?? []).filter(folder => folder.name.toLowerCase().includes(leaf))
  const folders = matching.map(folder => ({
    value: open(folder.path),
    label: folder.name,
    detail: folder.repository ? 'repository' : '',
    icon: iconMasks.folder,
    section: browse === null ? '' : tilde(browse.directory, model.home),
    suffix: '',
  }))
  if (query === '') {
    // A new thread may run in no folder (a plain chat); the server's own folder is one folder among the others.
    const none =
      mode === 'choose' && !forThread
        ? [{ value: noFolderValue, label: 'No folder', detail: '', icon: iconMasks.chat, section: 'Recent projects', suffix: '' }]
        : []
    const server =
      mode === 'choose' && model.server !== '' && !model.projects.some(project => project.path === model.server)
        ? [
            {
              value: pick(model.server),
              label: projectName(model.server).name,
              detail: 'server folder',
              icon: iconMasks.folder,
              section: 'Recent projects',
              suffix: '',
            },
          ]
        : []
    // Only the new-thread page clones: the dialog is the page's, and a thread that exists never moves.
    const clone =
      mode === 'choose' && !forThread
        ? [{ value: cloneValue, label: 'Clone a repository…', detail: '', icon: iconMasks.download, section: 'Browse', suffix: '' }]
        : []
    return [
      ...none,
      ...known,
      ...server,
      {
        value: open(model.home === '' ? '~' : model.home),
        label: 'Browse folders…',
        // Add mode's popup is a path field over the recent projects: Browse is one more way in, not a section.
        detail: mode === 'add' ? '' : '~',
        icon: iconMasks.folder,
        section: mode === 'add' ? '' : 'Browse',
        suffix: '',
      },
      ...clone,
    ]
  }
  if (mode === 'choose' && !forThread && isCloneAddress(query))
    return [{ value: cloneValue, label: `Clone ${query}`, detail: '', icon: iconMasks.download, section: 'Clone a repository', suffix: '' }]
  const directory = browse === null ? model.opening.slice('open:'.length) : browse.directory
  if (isTypedPath(query) && directory !== '') {
    // The open folder's own row keeps the value of the row that opened it: the highlight stays on it, so Enter, Enter
    // opens a folder and then takes it.
    const use = {
      value: open(directory),
      // Named alone until its folders are read: the row offers what Enter does, and Enter takes nothing before that.
      label: browse === null ? tilde(directory, model.home) : `${useLabel} ${tilde(directory, model.home)}`,
      detail: '',
      icon: browse === null ? iconMasks.folder : iconMasks.check,
      section: '',
      suffix: '',
    }
    // A typed name ranks its folders first: `~/dev/notre` then Enter opens notrecode; a bare folder offers itself first.
    return leaf === '' ? [use, ...folders] : [...folders, use]
  }
  const needle = query.toLowerCase()
  return [...known.filter(row => row.detail.toLowerCase().includes(needle)), ...folders]
}

// The host menu owns focus until its closing draw. Open the combobox on the next frame.
export const OpenAfterHost = Command.make('project-picker/OpenAfterHost', { args: {} }, () =>
  Effect.callback<typeof PickerMessage.Type>(resume => {
    const frame = requestAnimationFrame(() => resume(Effect.succeed(PickerMessage.Toggled({ open: true }))))
    return Effect.sync(() => cancelAnimationFrame(frame))
  }),
)

export const ProjectPickerNoDeps = PickerDef.make({
  init: $ => {
    const base = $.set({
      open: false,
      projectTiles: false,
      query: '',
      projects: [],
      icons: {},
      server: '',
      home: '',
      browse: null,
      browsed: '',
      opening: '',
      threadProject: null,
      threadLoaded: false,
      error: '',
    })
    // A paired server's thread draws its machine, never a folder of this one: nothing to read.
    if (ThreadRow.hostOf($.props.threadId) !== '') return base
    if ($.props.threadId !== '') return base.run(LoadThread.make({ threadId: $.props.threadId }))
    if ($.props.openInitially) return base.run(OpenAfterHost.make({}))
    // The chip names the server's own folder before it is ever opened.
    return $.props.mode === 'choose' ? base.run(LoadProjects.make({ host: $.props.host ?? '' })) : base
  },
  // ⋯'s folded folder entry (a tight pane) and a refused tool's Pick a folder open this picker where its chip sits: a
  // new thread's, or a plain chat's, which draws the picker until it has a folder. The list's Add project… opens its own.
  subscriptions: $ => [
    $.props.mode === 'add' || ($.props.mode === 'choose' && ($.props.threadId === '' || ($.model.threadLoaded && $.model.threadProject === null)))
      ? Subscription.make('folded', $.props.id, id =>
          folderPicker.requests.pipe(
            Stream.filter(pickerId => pickerId === id),
            Stream.map(() => PickerMessage.Toggled({ open: true })),
          ),
        )
      : false,
    // The New page's picker follows threads.projectTiles: read once with the page, before it opens, so rows never flash first, the way the thread list reads
    // threads.listSort. Add mode and a thread's quiet folder chip never ask.
    $.props.mode === 'choose' && $.props.threadId === '' ? Subscription.make('project-tiles', readProjectTiles) : false,
  ],
  update: {
    Toggled: ($, { open }) => {
      if (!open) return $.evolve({ open })
      if ($.props.openInitially && !$.model.open)
        return $.evolve({ open, query: '~/', browsed: '~/', browse: null, opening: '', error: '' }).run(
          BrowseFolders.make({ host: $.props.host ?? '', query: '~/' }),
        )
      return $.model.open
        ? $
        : $.evolve({ open, query: '', browsed: '', browse: null, opening: '', error: '' }).run(LoadProjects.make({ host: $.props.host ?? '' }))
    },
    Loaded: ($, { projects, server, home, icons }) => $.evolve({ projects, server, home, icons }),
    LoadedThread: ($, { project }) => $.evolve({ threadProject: project, threadLoaded: true }),
    LoadedProjectTiles: ($, { projectTiles }) => $.evolve({ projectTiles }),
    Typed: ($, { value }) => {
      const next = $.evolve({ query: value, error: isCloneAddress(value.trim()) && !$.model.browse ? $.model.error : '' })
      const request = browseRequest(value.trim())
      // A pasted clone address is no folder name: the picker offers to clone it, and reads nothing.
      if (request === '' || (request === $.model.browsed && $.model.browse !== null) || isCloneAddress(value.trim())) return next
      return next.evolve({ browsed: request, browse: null, opening: '' }).run(BrowseFolders.make({ query: request, host: $.props.host ?? '' }))
    },
    Browsed: ($, { query, result, error }) =>
      query === $.model.browsed ? $.evolve({ browse: result, home: result?.home ?? $.model.home, browsed: query, opening: '', error }) : $,
    Picked: ($, { value }) => {
      const browsed = $.model.browse
      const typed = $.model.query.trim()
      // The folder is still being read: its row takes nothing yet.
      if (value === $.model.opening) return $
      if (($.props.openInitially || $.model.browsed !== '') && !browsed && value === cloneValue) return $
      if ($.props.openInitially && typed !== '' && value.startsWith('pick:') && !browsed?.folders.some(folder => pick(folder.path) === value)) return $
      const opensOpenFolder = browsed !== null && isTypedPath(typed) && splitTyped(typed).leaf === '' && value === open(browsed.directory)
      if (value.startsWith('open:') && !opensOpenFolder) {
        const path = tilde(value.slice('open:'.length), $.model.home)
        const query = path.endsWith('/') ? path : `${path}/`
        return $.evolve({ query, browsed: query, browse: null, opening: value, error: '' }).run(BrowseFolders.make({ query, host: $.props.host ?? '' }))
      }
      if (value === noFolderValue) return $.evolve({ open: false }).emit(ProjectPickerEvents.Chose({ project: '' }))
      if (value === cloneValue) {
        const typed = $.model.query.trim()
        return $.evolve({ open: false }).emit(
          ProjectPickerEvents.RequestedClone({
            source: isCloneAddress(typed) ? typed : '',
            parent: $.model.browse ? tilde($.model.browse.directory, $.model.home) : cloneParent($.model),
          }),
        )
      }
      if (!value.startsWith('pick:') && !opensOpenFolder) return $
      const path = value.slice(value.indexOf(':') + 1)
      const known = $.model.projects.some(project => project.path === path)
      if ($.props.mode === 'choose' && known) return $.evolve({ open: false }).emit(ProjectPickerEvents.Chose({ project: path }))
      return $.run(AddProject.make({ path, host: $.props.host ?? '' }))
    },
    Closing: $ =>
      $.props.returnFocus === undefined ? $.evolve({ open: false }) : $.evolve({ open: false }).run(FocusElement.make({ id: $.props.returnFocus })),
    Added: ($, { path, error }) => {
      if (error !== '') return $.evolve({ error })
      const closed =
        $.props.returnFocus === undefined ? $.evolve({ open: false }) : $.evolve({ open: false }).run(FocusElement.make({ id: $.props.returnFocus }))
      return $.props.mode === 'add' ? closed.emit(ProjectPickerEvents.Added({ path })) : closed.emit(ProjectPickerEvents.Chose({ project: path }))
    },
  },
  view: (h, model) => {
    const props = h.props
    const forThread = props.threadId !== ''
    // A paired server's thread works in that machine's folder: nothing here may pick one for it, and its folder is not
    // this server's to name (its `project` stays null so no panel here reads a path of another disk). The chip names
    // the machine the work happens on.
    const machine = ThreadRow.hostOf(props.threadId)
    if (machine !== '')
      return h.span
        .attr('id', props.id)
        .attr('data-machine-chip', machine)
        .attr('data-tip', `Runs on ${machine}`)
        .attr('data-tip-side', 'top')
        .class(classes(styles.chip, styles.quiet))
        .children(h.span.class(iconMasks.monitor).attr('aria-hidden', 'true'), h.span.class(truncate).children(machine))
    if (forThread && (!model.threadLoaded || model.threadProject !== null)) {
      const project = model.threadProject
      if (project === null) return h.span
      return h.span
        .attr('id', props.id)
        .attr('data-project-chip', project)
        .attr('data-tip', project)
        .attr('data-tip-side', 'top')
        .class(classes(styles.chip, styles.quiet))
        .children(h.span.class(iconMasks.folder).attr('aria-hidden', 'true'), h.span.class(truncate).children(projectName(project).name))
    }
    const waiting = model.browsed !== '' && model.browse === null
    const rows = rowsOf(model, props.mode, forThread, props.exclude ?? []).filter(row => !waiting || row.value !== cloneValue)
    const query = model.query.trim()
    const items = rows.map(row => ({ value: row.value, label: row.label }))
    const chosen = props.project
    const triggerLabel = forThread ? 'Pick a folder' : chosen === '' ? 'No folder' : projectName(chosen).name
    const placeholder = props.openInitially
      ? 'Find a folder or paste a Git URL'
      : props.mode === 'add'
        ? 'Type a path: ~/dev/…'
        : 'Search projects or type a path…'
    const rowView = (combobox: Component.Headless.Parts<typeof Combobox>, row: Row, index: number) => {
      const heading =
        row.section !== '' && row.section !== rows[index - 1]?.section ? [h.div.class(styles.heading).attr('aria-hidden', 'true').children(row.section)] : []
      if (props.openInitially && query !== '' && row.value.startsWith('open:') && row.icon === iconMasks.folder) {
        const path = row.value.slice(5)
        return [
          ...heading,
          h.div.class(styles.folderRow).children(
            h.span.class(iconMasks.folder).attr('aria-hidden', 'true'),
            h.span.class(classes(styles.folderName, truncate)).children(row.label),
            h.button
              .attr('type', 'button')
              .class(classes(buttonClasses.ghostSm, styles.folderAction))
              .attr('data-open-project', path)
              .attr('aria-label', `Open ${row.label}`)
              .on('click', PickerMessage.Picked({ value: pick(path) }))
              .children('Open'),
            combobox
              .item({ element: h.div, value: row.value })
              .class(classes(styles.entry, styles.folderAction))
              .attr('data-folder-option', row.value)
              .attr('aria-label', `Browse ${row.label}`)
              .children(h.span.class(iconMasks.chevron).attr('aria-hidden', 'true')),
          ),
        ]
      }
      // Add mode's Browse folders… sits apart from the recent projects, under a hairline.
      const apart = props.mode === 'add' && row.project === undefined && rows[index - 1]?.project !== undefined && query === ''
      return [
        ...heading,
        ...(apart ? [h.div.class(styles.separator).attr('aria-hidden', 'true')] : []),
        combobox
          .item({ element: h.div, value: row.value })
          .class(styles.entry)
          .attr('data-folder-option', row.value)
          .attr('data-tip', row.value.includes(':') ? row.value.slice(row.value.indexOf(':') + 1) : undefined)
          .children(
            row.project === undefined
              ? h.span.class(classes(row.icon, styles.icon)).attr('aria-hidden', 'true')
              : ProjectMark.draw(h, { name: row.label, icon: model.icons[row.project] }),
            h.span.class(classes(styles.label, truncate)).children(row.label),
            row.suffix !== '' && h.span.class(styles.suffix).children(`· ${row.suffix}`),
            row.detail !== '' && h.span.class(classes(styles.path, truncate)).children(row.detail),
          ),
      ]
    }
    // The New page's search-empty view: its recent projects as large picture tiles (threads.projectTiles), while No
    // folder, the server's folder, Browse and Clone stay rows around them in today's order. Typing returns to rows.
    const showTiles = props.mode === 'choose' && !forThread && model.projectTiles && query === ''
    const tileView = (combobox: Component.Headless.Parts<typeof Combobox>, row: Row) => {
      const chosen = props.project !== '' && row.project === props.project
      const label = row.suffix === '' ? row.label : `${row.label} · ${row.suffix}`
      return combobox
        .item({ element: h.div, value: row.value })
        .class(styles.tile)
        .attr('data-folder-option', row.value)
        .attr('data-project-tile', row.project ?? '')
        .attr('aria-selected', chosen ? 'true' : 'false')
        .children(
          ProjectMark.draw(h, { name: row.label, icon: model.icons[row.project ?? ''] ?? null, size: 'large' }),
          h.span.class(classes(styles.tileLabel, truncate)).children(label),
        )
    }
    const sheet = PhoneLook.sheet()
    return Combobox(h, {
      key: 'project-picker',
      props: {
        open: model.open,
        inputValue: model.query,
        items,
        filteredItems: items,
        // A list of picks the kit keeps open on (`multiple`, always empty): opening a folder stays in the popup, and a
        // pick that chooses a folder closes it here.
        multiple: true,
        ...(sheet === undefined ? {} : { modal: true }),
        value: [],
        inputInPopup: true,
        // An unseen trigger cannot take focus back: `returnFocus` names who does.
        ...(props.returnFocus === undefined ? {} : { finalFocus: false }),
        autoHighlight: true,
        id: props.id,
        ...(props.besideAnchor !== undefined
          ? { anchor: props.besideAnchor, side: 'inline-end', align: 'start', sideOffset: 16, collisionAvoidance: { fallbackAxisSide: 'end' } }
          : { side: props.side ?? (props.railTrigger !== undefined ? 'right' : props.mode === 'add' ? 'bottom' : 'top'), align: 'start', sideOffset: 4 }),
      },
      onEmit: {
        RequestedOpen: () => PickerMessage.Toggled({ open: true }),
        // The kit closes an emptied list by itself (`none`): a folder still being read keeps the popup open.
        RequestedClose: ({ reason }) => (reason === 'none' ? undefined : PickerMessage.Closing()),
        Picked: ({ value }) => {
          const picked = Array.isArray(value) ? value.at(-1) : value
          return typeof picked === 'string' ? PickerMessage.Picked({ value: picked }) : undefined
        },
        // Only typing changes the path: a pick that opens a folder keeps the path it wrote, never the row's label.
        RequestedInputValue: ({ inputValue, reason }) => (reason === 'input-change' ? PickerMessage.Typed({ value: inputValue }) : undefined),
        Highlighted: () => undefined,
        Settled: () => undefined,
      },
      view: combobox => {
        const renderedRows = rows.flatMap((row, index) => {
          if (showTiles && row.project !== undefined) {
            if (index > 0 && rows[index - 1]?.project !== undefined) return []
            let end = index
            while (end + 1 < rows.length && rows[end + 1]?.project !== undefined) end += 1
            const tiles = rows.slice(index, end + 1)
            const heading =
              row.section !== '' && row.section !== rows[index - 1]?.section
                ? [h.div.class(styles.heading).attr('aria-hidden', 'true').children(row.section)]
                : []
            return [
              ...heading,
              h.div
                .class(styles.tiles)
                .attr('role', 'group')
                .attr('aria-label', row.section === '' ? undefined : row.section)
                .children(...tiles.map(tile => tileView(combobox, tile))),
            ]
          }
          return rowView(combobox, row, index)
        })
        const trigger =
          props.mode === 'add' && props.returnFocus !== undefined
            ? combobox
                .trigger(h.button)
                .attr('type', 'button')
                .attr('id', `${props.id}-trigger`)
                .attr('tabindex', '-1')
                .attr('aria-label', props.addLabel ?? 'Add project')
            : props.mode === 'add'
              ? combobox
                  .trigger(h.button)
                  .attr('type', 'button')
                  .attr('id', `${props.id}-trigger`)
                  .attr('aria-label', props.addLabel ?? 'Add project')
                  .attr('data-tip', props.addLabel ?? 'Add project')
                  .attr('data-tip-side', props.side ?? (props.railTrigger !== undefined ? 'right' : 'bottom'))
                  .class(props.railTrigger ?? props.headTrigger ?? classes(buttonClasses.iconSm, phoneTargets))
                  .children(h.span.class(props.headTrigger !== undefined ? iconMasks.folderPlus : iconMasks.plus).attr('aria-hidden', 'true'))
              : combobox
                  .trigger(h.button)
                  .attr('type', 'button')
                  .attr('aria-label', forThread ? 'Pick a folder for this thread' : `Folder: ${triggerLabel}`)
                  .attr('data-tip', forThread ? 'Pick a folder for this thread' : chosen === '' ? 'A plain chat: no folder' : chosen)
                  .attr('data-tip-side', 'top')
                  .attr('data-project-chip', chosen)
                  .class(props.newPage === true ? styles.newPageChip : styles.chip)
                  .children(
                    props.newPage === true && chosen !== ''
                      ? h.span.class(styles.chipMark).children(ProjectMark.draw(h, { name: triggerLabel, icon: model.icons[chosen] ?? null }))
                      : h.span.class(iconMasks.folder).attr('aria-hidden', 'true'),
                    h.span.class(truncate).children(triggerLabel),
                    h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'),
                  )
        const target =
          props.mode === 'choose' && !forThread
            ? trigger
                .attr(projectTargetAttribute, 'choose')
                .dropTarget(projectDropTarget('copy'))
                .on('drop', drop => {
                  const path = readProjectDrop(drop)?.paths[0]
                  return path !== undefined && model.projects.some(project => project.path === path) ? PickerMessage.Picked({ value: pick(path) }) : undefined
                })
            : trigger
        return h.span.children(
          target,
          sheet !== undefined && combobox.backdrop(h.div.class(sheet.backdropClass)),
          combobox.positioner(h.div.class(styles.positioner)).children(
            combobox
              .popup(h.div.class(styles.popup))
              .attr('id', `${props.id}-popup`)
              .attr('data-project-picker', props.mode)
              .children(
                sheet?.handle(h, () => PickerMessage.Closing()),
                props.openInitially && h.div.class(styles.heading).children(props.host || 'This machine'),
                h.div
                  .class(styles.searchBox)
                  .attr('data-sheet-search', '')
                  .children(
                    h.span.class(styles.searchIcon).children(h.span.class(iconMasks.search).attr('aria-hidden', 'true')),
                    combobox
                      .input(h.input)
                      .attr('id', `${props.id}-search`)
                      .attr('aria-label', props.mode === 'add' ? 'Folder path' : 'Search projects or type a path')
                      .attr('placeholder', placeholder)
                      .attr('autocomplete', 'off')
                      .attr('spellcheck', 'false')
                      .class(classes(styles.search, props.mode === 'add' ? styles.searchHinted : false)),
                    // A typed path is added with Enter (the highlighted row is the open folder's own): the field says so.
                    props.mode === 'add' && h.span.class(styles.enterHint).attr('aria-hidden', 'true').children('Enter to add'),
                  ),
                combobox.list(h.div.class(styles.list)).children(...renderedRows),
                (rows.length === 0 || model.opening !== '') &&
                  model.error === '' &&
                  h.p.class(styles.note).children(waiting || isTypedPath(model.query.trim()) ? 'Reading folders…' : 'No project matches.'),
                model.browse?.truncated === true &&
                  model.browsed === browseRequest(model.query.trim()) &&
                  h.p.class(styles.note).children('More folders match: type more of the name.'),
                props.mode === 'choose' &&
                  !forThread &&
                  (waiting || (props.openInitially && query !== '' && !isCloneAddress(query))) &&
                  h.button
                    .attr('type', 'button')
                    .class(classes(styles.entry, buttonClasses.ghostSm))
                    .attr('data-folder-option', cloneValue)
                    .attr('disabled', waiting ? '' : undefined)
                    .on('click', PickerMessage.Picked({ value: cloneValue }))
                    .children(h.span.class(iconMasks.download).attr('aria-hidden', 'true'), 'Clone a repository…'),
                model.error !== '' && h.p.class(styles.error).attr('role', 'alert').children(model.error),
              ),
          ),
        )
      },
    })
  },
})

export const ProjectPicker = ProjectPickerNoDeps.pipe(
  Component.provide([LoadProjects.layer, LoadThread.layer, BrowseFolders.layer, AddProject.layer], { local: true }),
)
