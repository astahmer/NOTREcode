import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Combobox } from '@effect/ui-kit'
import { BrowsedFolder, KnownProject, projectsAdd, projectsBrowse, projectsIcons, projectsList } from '../projects-contracts.ts'
import { threadsGet } from '../contracts.ts'
import { Effect, Schema, Stream } from 'effect'
import { classes, phoneTargets, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { folderPicker } from '@notrecode/web-plugin/folder-picker'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { KernelClient } from '@notrecode/web-plugin/client'
import { HostCall } from '@notrecode/web-plugin/host-call'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { projectName, projectNames } from './project-names.ts'
import { ThreadRow } from './thread-list-helpers.ts'
import { ProjectMark } from './project-mark.ts'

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
    /** Each recent project's own icon (`projects.icons`), by path; a project without one is absent or `null`. */
    icons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  },
  LoadedThread: { project: Schema.NullOr(Schema.String) },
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
          // A server without `projects.icons` (an older one, a portable runtime) draws every project's badge.
          const icons = yield* HostCall.typed(client, host, projectsIcons, { paths: listed.projects.slice(0, 60).map(project => project.path) }).pipe(
            Effect.map(result => Object.fromEntries(result.icons.map(each => [each.path, each.icon]))),
            Effect.orElseSucceed(() => ({})),
          )

          return PickerMessage.Loaded({
            icons,
            projects: listed.projects,
            server: server !== undefined && server._tag === 'Some' ? (server.value.project ?? '') : '',
            home,
          })
        })
    }),
  )
}

class LoadThread extends Command.Service<LoadThread>()('project-picker/Thread', { args: { threadId: Schema.String }, success: PickerMessage }) {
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

const styles = {
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    maxWidth: '220px',
    height: '28px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { height: '44px', maxWidth: '160px' },
  }),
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
  icon: css.class({ flex: 'none', color: 'fg-muted' }),
  note: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'fg-subtle', fontSize: 'sm' }),
  error: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.75, color: 'danger-ink', fontSize: 'sm' }),
}

const PickerModel = Schema.Struct({
  open: Schema.Boolean,
  query: Schema.String,
  projects: Schema.Array(KnownProject),
  icons: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  server: Schema.String,
  home: Schema.String,
  browse: Schema.NullOr(Browse),
  /** The query the shown `browse` answers; a row for an older query is never picked. */
  browsed: Schema.String,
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
  // The last listing stays until the next one lands: the rows never blank between keystrokes, and the highlight keeps
  // its row across the read. A typed path's name filters the folder's rows here.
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
        ? [{ value: cloneValue, label: 'Clone a repository…', detail: '', icon: iconMasks.branch, section: 'Browse', suffix: '' }]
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
        icon: mode === 'add' ? iconMasks.folder : iconMasks.search,
        section: mode === 'add' ? '' : 'Browse',
        suffix: '',
      },
      ...clone,
    ]
  }
  if (mode === 'choose' && !forThread && isCloneAddress(query))
    return [{ value: cloneValue, label: `Clone ${query}`, detail: '', icon: iconMasks.branch, section: 'Clone a repository', suffix: '' }]
  if (isTypedPath(query) && browse !== null) {
    // The open folder's own row keeps the value of the row that opened it: the highlight stays on it, so Enter, Enter
    // opens a folder and then takes it.
    const use = {
      value: open(browse.directory),
      label: `${useLabel} ${tilde(browse.directory, model.home)}`,
      detail: '',
      icon: iconMasks.check,
      section: '',
      suffix: '',
    }
    // A typed name ranks its folders first: `~/dev/notre` then Enter opens notrecode; a bare folder offers itself first.
    return leaf === '' ? [use, ...folders] : [...folders, use]
  }
  const needle = query.toLowerCase()
  return [...known.filter(row => row.detail.toLowerCase().includes(needle)), ...folders]
}

export const ProjectPickerNoDeps = PickerDef.make({
  init: $ => {
    const base = $.set({
      open: false,
      query: '',
      projects: [],
      icons: {},
      server: '',
      home: '',
      browse: null,
      browsed: '',
      threadProject: null,
      threadLoaded: false,
      error: '',
    })
    // A paired server's thread draws its machine, never a folder of this one: nothing to read.
    if (ThreadRow.hostOf($.props.threadId) !== '') return base
    if ($.props.threadId !== '') return base.run(LoadThread.make({ threadId: $.props.threadId }))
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
  ],
  update: {
    Toggled: ($, { open }) => {
      if (!open) return $.evolve({ open })
      return $.model.open ? $ : $.evolve({ open, query: '', error: '' }).run(LoadProjects.make({ host: $.props.host ?? '' }))
    },
    Loaded: ($, { projects, server, home, icons }) => $.evolve({ projects, server, home, icons }),
    LoadedThread: ($, { project }) => $.evolve({ threadProject: project, threadLoaded: true }),
    Typed: ($, { value }) => {
      const next = $.evolve({ query: value, error: '' })
      const request = browseRequest(value.trim())
      // A pasted clone address is no folder name: the picker offers to clone it, and reads nothing.
      if (request === '' || request === $.model.browsed || isCloneAddress(value.trim())) return next
      return next.run(BrowseFolders.make({ query: request, host: $.props.host ?? '' }))
    },
    Browsed: ($, { query, result, error }) => (query === browseRequest($.model.query.trim()) ? $.evolve({ browse: result, browsed: query, error }) : $),
    Picked: ($, { value }) => {
      const browsed = $.model.browse
      const typed = $.model.query.trim()
      const opensOpenFolder = browsed !== null && isTypedPath(typed) && splitTyped(typed).leaf === '' && value === open(browsed.directory)
      if (value.startsWith('open:') && !opensOpenFolder) {
        const path = tilde(value.slice('open:'.length), $.model.home)
        const query = path.endsWith('/') ? path : `${path}/`
        return $.evolve({ query, error: '' }).run(BrowseFolders.make({ query, host: $.props.host ?? '' }))
      }
      if (value === noFolderValue) return $.evolve({ open: false }).emit(ProjectPickerEvents.Chose({ project: '' }))
      if (value === cloneValue) {
        const typed = $.model.query.trim()
        return $.evolve({ open: false }).emit(ProjectPickerEvents.RequestedClone({ source: isCloneAddress(typed) ? typed : '', parent: cloneParent($.model) }))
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
    const rows = rowsOf(model, props.mode, forThread, props.exclude ?? [])
    const query = model.query.trim()
    const items = rows.map(row => ({ value: row.value, label: row.label }))
    const chosen = props.project
    const triggerLabel = forThread ? 'Pick a folder' : chosen === '' ? 'No folder' : projectName(chosen).name
    const placeholder = props.mode === 'add' ? 'Type a path: ~/dev/…' : 'Search projects or type a path…'
    const rowView = (combobox: Component.Headless.Parts<typeof Combobox>, row: Row, index: number) => {
      const heading =
        row.section !== '' && row.section !== rows[index - 1]?.section ? [h.div.class(styles.heading).attr('aria-hidden', 'true').children(row.section)] : []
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
      view: combobox =>
        h.span.children(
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
                  .class(styles.chip)
                  .children(
                    h.span.class(iconMasks.folder).attr('aria-hidden', 'true'),
                    h.span.class(truncate).children(triggerLabel),
                    h.span.class(iconMasks.chevronDown).attr('aria-hidden', 'true'),
                  ),
          combobox.positioner(h.div.class(styles.positioner)).children(
            combobox
              .popup(h.div.class(styles.popup))
              .attr('id', `${props.id}-popup`)
              .attr('data-project-picker', props.mode)
              .children(
                h.div.class(styles.searchBox).children(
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
                combobox.list(h.div.class(styles.list)).children(...rows.flatMap((row, index) => rowView(combobox, row, index))),
                rows.length === 0 &&
                  model.error === '' &&
                  h.p.class(styles.note).children(isTypedPath(model.query.trim()) ? 'Reading folders…' : 'No project matches.'),
                model.browse?.truncated === true &&
                  model.browsed === browseRequest(model.query.trim()) &&
                  h.p.class(styles.note).children('More folders match: type more of the name.'),
                model.error !== '' && h.p.class(styles.error).attr('role', 'alert').children(model.error),
              ),
          ),
        ),
    })
  },
})

export const ProjectPicker = ProjectPickerNoDeps.pipe(
  Component.provide([LoadProjects.layer, LoadThread.layer, BrowseFolders.layer, AddProject.layer], { local: true }),
)
