import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { threadsGet, threadsList } from '@notrecode/threads/contracts'
import { IslandEvents, type IslandModule, IslandParams, PluginUrl } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { KernelClient } from '@notrecode/web-plugin/client'
import { srOnly } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { SelectField } from '@notrecode/web-plugin/select-field'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Effect, Schema, Stream } from 'effect'
import { toolkitDescribe, ToolkitReport, type ToolkitTool, type ToolSource } from '../contracts.ts'
import { ToolkitFilter, type ToolkitOffer, type ToolkitTab } from '../filter.ts'

/**
 * The Agent toolkit panel, ported from `@dshfiles/agent-toolkit` 0.1.0 (MIT, `src/toolkit-panel.tsx`): a thread picker
 * and a filter, the tabs All / Native / Plugins / MCP / Memory / Skills, then the tools the thread's agent is offered
 * (name, source and owner, description), the plugins behind them, the MCP servers, the skills, the memory and the
 * instruction files the next turn loads. Everything drawn is one `toolkit.describe` answer; the tab and the text narrow
 * it here (`filter.ts`) without a second read, so a keystroke never re-reads the registry.
 *
 * The thread is the panel's own: the one it was opened on (`IslandParams.threadId`, also `p.agent-toolkit.threadId` in
 * a link), else the most recently updated thread, as DSH did. Two panels keep their own thread, tab and text.
 */

const Thread = Schema.Struct({ id: Schema.String, title: Schema.String })

const Tab = Schema.Literals(ToolkitFilter.tabs)
const Offer = Schema.Literals(ToolkitFilter.offers)

/** This panel's shareable state: its tab, its search and its offer (`p.agent-toolkit.<panel>.tab`, `.q`, `.offer`). */
export const toolkitUrl = PanelUrl.make({
  plugin: 'agent-toolkit',
  fields: { tab: Tab, q: Schema.String, offer: Offer },
  defaults: { tab: 'all', q: '', offer: 'all' },
})

export const ToolkitMessage = UiSchema.TaggedEnum({
  /** This panel's URL state, as it opened or as Back and Forward left it. */
  ReadUrl: { tab: Tab, q: Schema.String, offer: Offer },
  LoadedThreads: { threads: Schema.Array(Thread), pick: Schema.String },
  /** The list a Refresh read again: the picker keeps the thread it is on. */
  RelistedThreads: { threads: Schema.Array(Thread) },
  Loaded: { threadId: Schema.String, report: ToolkitReport },
  Failed: { message: Schema.String },
  PickedThread: { threadId: Schema.String },
  PickedTab: { tab: Tab },
  /** Always visible, On search, or both: which tools by how the model reaches them. */
  PickedOffer: { offer: Offer },
  TypedQuery: { value: Schema.String },
  ClickedRefresh: {},
  /** A section's or a Tools group's header was pressed: it folds, or opens again. */
  ToggledSection: { id: Schema.String },
  /** A plugin's name was pressed: its page in Discover opens. */
  OpenedPlugin: { plugin: Schema.String },
  /** A gear, or the MCP servers link, was pressed: that Settings section opens. */
  OpenedSettings: { section: Schema.String },
  /** A skill was pressed: its SKILL.md opens in Files. */
  OpenedSkill: { file: Schema.String },
})
type ToolkitMsg = typeof ToolkitMessage.Type

const threadLimit = 50

/**
 * The entry the picker opens on: the thread the panel was opened on, else Defaults (`''`), what a new thread's default
 * agent would get. A panel opened from nowhere describes no thread rather than guessing the newest one.
 */
const pickOf = (options: { readonly threads: ReadonlyArray<{ readonly id: string }>; readonly asked: string }): string =>
  options.threads.some(thread => thread.id === options.asked) ? options.asked : ''

/** The threads the picker offers, newest first, with `kept` always among them (`''`: none to keep). */
const offered = Effect.fn('offered threads read')(function* (client: KernelClient['Service'], kept: string) {
  const page = yield* client.invoke(threadsList, { limit: threadLimit })
  const listed = page.threads.map(thread => ({ id: thread.id, title: thread.title }))
  if (kept === '' || listed.some(thread => thread.id === kept)) return listed
  // A thread older than the first page is still the one the panel is on: read it and offer it first.
  const older = yield* client.invoke(threadsGet, { thread: kept }).pipe(
    Effect.map(thread => [{ id: thread.id, title: thread.title }]),
    Effect.orElseSucceed(() => []),
  )

  return [...older, ...listed]
})

/** The threads the picker offers and the one to open on: the panel's own, else Defaults. */
export class LoadThreads extends Command.Service<LoadThreads>()('agent-toolkit/LoadThreads', { args: {}, success: ToolkitMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const asked = (yield* IslandParams).threadId ?? ''

      return () =>
        offered(client, asked).pipe(
          Effect.map(threads => ToolkitMessage.LoadedThreads({ threads, pick: pickOf({ threads, asked }) })),
          Effect.catch(error => Effect.succeed(ToolkitMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** The picker's threads read again by a Refresh, the one it is on kept: this panel stays open while threads come and go. */
export class RelistThreads extends Command.Service<RelistThreads>()('agent-toolkit/RelistThreads', {
  args: { threadId: Schema.String },
  success: ToolkitMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        offered(client, threadId).pipe(
          Effect.map(threads => ToolkitMessage.RelistedThreads({ threads })),
          Effect.catch(error => Effect.succeed(ToolkitMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/** What the thread's agent can use (`toolkit.describe`); no thread reads the agent's tools outside any thread. */
export class Describe extends Command.Service<Describe>()('agent-toolkit/Describe', {
  args: { threadId: Schema.String },
  success: ToolkitMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ threadId }: { readonly threadId: string }) =>
        client.invoke(toolkitDescribe, threadId === '' ? {} : { threadId }).pipe(
          Effect.match({
            onSuccess: report => ToolkitMessage.Loaded({ threadId, report }),
            onFailure: error => ToolkitMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const ToolkitModel = Schema.Struct({
  threads: Schema.Array(Thread),
  threadsLoaded: Schema.Boolean,
  threadId: Schema.String,
  /** The last answer, kept while a refresh runs so the rows do not blink; `null` before the first one. */
  report: Schema.NullOr(ToolkitReport),
  tab: Tab,
  query: Schema.String,
  offer: Offer,
  busy: Schema.Boolean,
  error: Schema.String,
  /** The sections and Tools groups this panel folded (`tools`, `group:<owner>`): each panel keeps its own. */
  collapsed: Schema.Array(Schema.String),
})
type ToolkitModel = typeof ToolkitModel.Type

const tabLabel = { all: 'All', native: 'Native', plugin: 'Plugins', mcp: 'MCP', memory: 'Memory', skills: 'Skills' } satisfies Record<ToolkitTab, string>
const sourceTip = {
  native: 'The harness’s own tools: files, shell and the agent loop',
  plugin: 'A plugin’s operation, offered as a tool',
  mcp: 'A tool of a connected MCP server',
  memory: 'The memory plugin’s notes',
} satisfies Record<ToolSource, string>
const readOnlyTip = 'Changes nothing: a query, or a mutation its plugin declares read-only'
const writesTip = 'May change something: it runs only when the person asked, behind the thread’s approvals'

const outlineChip = {
  display: 'inline-flex',
  alignItems: 'center',
  boxSizing: 'border-box',
  height: '20px',
  paddingInline: 0.75,
  borderWidth: '1px',
  borderStyle: 'solid',
  borderRadius: 'sm',
  fontSize: 'xs',
  fontWeight: 'medium',
  lineHeight: 'none',
  whiteSpace: 'nowrap',
} as const

/** Two lines of a description, the rest behind its tooltip (DSH `line-clamp-2`). */
const clampTwo = {
  display: '-webkit-box',
  WebkitBoxOrient: 'vertical',
  WebkitLineClamp: '2',
  overflow: 'hidden',
  color: 'fg-muted',
  fontSize: 'sm',
  lineHeight: 'snug',
  overflowWrap: 'anywhere',
} as const

const styles = {
  filters: css.class({ position: 'sticky', top: 0, zIndex: 1, display: 'flex', flexDirection: 'column', gap: 2.5, paddingBlock: 1, backgroundColor: 'bg' }),
  /** The thread picker's lane: DSH's 288 px, the whole row in a narrow pane. */
  threadPick: css.class({ flex: '0 1 288px', minWidth: 0, paneNarrow: { flexBasis: '100%' } }),
  /** The filter fills what the picker leaves, as DSH's does. */
  searchBox: css.class({ flex: '1 1 240px', display: 'flex', minWidth: 0 }),
  search: css.class({ maxWidth: 'none', width: '100%' }),
  /** The table's box: a hairline frame around its header row and its rows. */
  table: css.class({
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    overflow: 'hidden',
    fontSize: 'sm',
  }),
  /**
   * Name 2/5, Source 1/4, Description the rest. A narrow pane (a sidebar, a stacked half, a phone) stacks the three and
   * drops the header row: three columns there squeezed the chips against the description.
   */
  toolRow: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 8fr) minmax(0, 5fr) minmax(0, 7fr)',
    columnGap: 2,
    rowGap: 0.75,
    alignItems: 'start',
    paddingBlock: 1.25,
    paddingInline: 2,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    paneCompact: { gridTemplateColumns: 'minmax(0, 1fr)', paddingInline: 1.5 },
  }),
  headRow: css.class({ paneCompact: { display: 'none' } }),
  headCell: css.class({ fontWeight: 'medium', color: 'fg' }),
  pluginRow: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 10fr) minmax(0, 3fr) minmax(0, 3fr) minmax(0, 3fr)',
    columnGap: 2,
    rowGap: 0.5,
    alignItems: 'center',
    paddingBlock: 1.25,
    paddingInline: 2,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    '&[data-off="true"]': { opacity: 0.6 },
    paneCompact: { gridTemplateColumns: 'minmax(0, 1fr) auto', paddingInline: 1.5 },
  }),
  skillRow: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 8fr) minmax(0, 12fr)',
    columnGap: 2,
    rowGap: 0.5,
    alignItems: 'start',
    paddingBlock: 1.25,
    paddingInline: 2,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    paneCompact: { gridTemplateColumns: 'minmax(0, 1fr)', paddingInline: 1.5 },
  }),
  name: css.class({ fontFamily: 'mono', fontSize: 'sm', color: 'fg', overflowWrap: 'anywhere' }),
  stack: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  owner: css.class({ color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  description: css.class(clampTwo),
  chipOutline: css.class(outlineChip, { borderColor: 'border-strong', color: 'fg' }),
  chipDangerOutline: css.class(outlineChip, { borderColor: 'danger', color: 'danger-ink' }),
  files: css.class({ margin: 0, paddingLeft: 2.5, display: 'flex', flexDirection: 'column', gap: 0.5 }),
  /** A press that leads elsewhere: the text it labels, in the accent ink, a 44 px target on a phone. */
  link: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    minHeight: '28px',
    maxWidth: '100%',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    cursor: 'pointer',
    textAlign: 'start',
    overflowWrap: 'anywhere',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    '& + &': { marginInlineStart: '6px' },
    phone: { minHeight: 'tap' },
  }),
  /** The gear beside an owner: its Settings section, a 28 px icon button. */
  gear: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    marginInlineStart: '4px',
    padding: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    verticalAlign: 'middle',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { width: 'tap', height: 'tap' },
  }),
  /** A header that folds its rows: the heading's own type, a chevron, a 44 px target on a phone. */
  fold: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '28px',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'inherit',
    font: 'inherit',
    cursor: 'pointer',
    borderRadius: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px' },
    '&[aria-expanded="false"] > span': { transform: 'rotate(-45deg)' },
    phone: { minHeight: 'tap' },
  }),
  /** Down when open, right when folded: two borders of a square, turned. */
  chevron: css.class({
    flex: 'none',
    width: '6px',
    height: '6px',
    borderRightWidth: '1.5px',
    borderBottomWidth: '1.5px',
    borderRightStyle: 'solid',
    borderBottomStyle: 'solid',
    borderRightColor: 'fg-muted',
    borderBottomColor: 'fg-muted',
    transform: 'rotate(45deg)',
  }),
  /** One Tools group's header row: its owner and how many of its tools are listed. */
  groupRow: css.class({
    display: 'flex',
    alignItems: 'center',
    paddingBlock: 0.75,
    paddingInline: 2,
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
    '& + &, * + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
    paneCompact: { paddingInline: 1.5 },
  }),
  file: css.class({ fontFamily: 'mono', fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
}

const ToolkitDef = Html.component({ name: 'AgentToolkit', model: ToolkitModel, message: ToolkitMessage, events: IslandEvents })

/** Whether this panel shows a section's or a Tools group's rows: a press on its header folds them (VS Code's views). */
const isOpen = (model: ToolkitModel, id: string) => !model.collapsed.includes(id)

/** A header that folds what follows it: the words and their count, a chevron that turns, and `aria-expanded`. */
const foldButton = ToolkitDef.fragment((h, model: ToolkitModel, options: { readonly id: string; readonly title: string }) =>
  h.button
    .attr('type', 'button')
    .attr('data-toolkit-fold', options.id)
    .attr('aria-expanded', String(isOpen(model, options.id)))
    .class(styles.fold)
    .on('click', ToolkitMessage.ToggledSection({ id: options.id }))
    .children(h.span.attr('aria-hidden', 'true').class(styles.chevron), options.title),
)

const sectionHead = ToolkitDef.fragment((h, model: ToolkitModel, options: { readonly id: string; readonly title: string; readonly note?: string }) =>
  h.div.class(styles.stack).children(
    h.h2
      .attr('data-toolkit-heading', options.id)
      .class(panelClasses.sectionTitle)
      .children(foldButton(h, model, options)),
    options.note === undefined || !isOpen(model, options.id)
      ? []
      : h.p.attr('data-toolkit-note', options.id).class(panelClasses.sectionNote).children(options.note),
  ),
)

const gapNote = ToolkitDef.fragment((h, model: ToolkitModel, part: string) => {
  const gap = model.report?.gaps.find(candidate => candidate.part === part)
  return gap === undefined ? [] : h.p.attr('data-toolkit-gap', part).class(panelClasses.note).children(`${gap.message} ${gap.hint}`)
})

const nothing = ToolkitDef.fragment(h =>
  h.div
    .attr('data-toolkit-empty', '')
    .children(PanelParts.empty(h, { icon: panelIcons.search, title: 'Nothing matches', text: 'Clear the filter or pick another tab.' })),
)

const countLabel = (count: number, one: string, many: string): string => (count === 1 ? `1 ${one}` : `${count} ${many}`)

/** The MCP servers section of Settings, where a server is added, signed in or removed. */
const mcpSettings = 'plugin:mcp-servers'

/** A press that leads somewhere, drawn as a quiet link: the owner's Discover page, a Settings gear. */
const linkButton = ToolkitDef.fragment(
  (
    h,
    _model: ToolkitModel,
    options: { readonly marker: string; readonly value: string; readonly label: string; readonly tip: string; readonly onPress: ToolkitMsg },
  ) =>
    h.button
      .attr('type', 'button')
      .attr(options.marker, options.value)
      .attr('data-tip', options.tip)
      .class(styles.link)
      .on('click', options.onPress)
      .children(options.label),
)

/**
 * Where a tool comes from: its plugin's name opens that plugin in Discover and the gear its Settings section; an MCP
 * server's tool opens the MCP servers settings, where the server is managed.
 */
const ownerLinks = ToolkitDef.fragment((h, model: ToolkitModel, tool: ToolkitTool) => {
  const owner = tool.owner
  const name = tool.ownerName ?? owner ?? ''
  const links = () => {
    if (tool.source === 'mcp')
      return linkButton(h, model, {
        marker: 'data-toolkit-mcp-settings',
        value: name,
        label: name,
        tip: 'Manage it in Settings › MCP servers',
        onPress: ToolkitMessage.OpenedSettings({ section: mcpSettings }),
      })
    // Nothing implements it for this caller: there is no plugin page to open.
    if (owner === null) return name
    return [
      linkButton(h, model, {
        marker: 'data-toolkit-discover',
        value: owner,
        label: name,
        tip: 'Open this plugin in Discover',
        onPress: ToolkitMessage.OpenedPlugin({ plugin: owner }),
      }),
      h.button
        .attr('type', 'button')
        .attr('data-toolkit-settings', owner)
        .attr('aria-label', `${name} settings`)
        .attr('data-tip', 'Open its settings')
        .class(styles.gear)
        .on('click', ToolkitMessage.OpenedSettings({ section: `plugin:${owner}` }))
        .children(h.span.attr('aria-hidden', 'true').class(iconMasks.settings)),
    ]
  }
  return h.span
    .attr('data-toolkit-owner', owner ?? '')
    .class(styles.owner)
    .children(links())
})

const toolRow = ToolkitDef.fragment((h, _model: ToolkitModel, tool: ToolkitTool) =>
  h.div
    .key(tool.operation)
    .attr('role', 'row')
    .attr('data-toolkit-tool', tool.name)
    .attr('data-source', tool.source)
    .class(styles.toolRow)
    .children(
      h.div.attr('role', 'cell').children(h.span.class(styles.name).attr('data-tip', tool.operation).children(tool.name)),
      h.div
        .attr('role', 'cell')
        .class(styles.stack)
        .children(
          h.div.class(panelClasses.chips).children(
            h.span.attr('data-toolkit-source', tool.source).attr('data-tip', sourceTip[tool.source]).class(panelClasses.chip).children(tool.source),
            h.span
              .attr('data-toolkit-access', tool.readOnly ? 'read-only' : 'may-write')
              .attr('data-tip', tool.readOnly ? readOnlyTip : writesTip)
              .class(styles.chipOutline)
              .children(tool.readOnly ? 'read-only' : 'may write'),
            tool.destructive
              ? h.span
                  .attr('data-toolkit-destructive', '')
                  .attr('data-tip', 'Destroys or overwrites state')
                  .class(styles.chipDangerOutline)
                  .children('destructive')
              : [],
            tool.offer === 'deferred'
              ? h.span
                  .attr('data-toolkit-offer', 'deferred')
                  .attr('data-tip', 'Not in every call: the agent finds it with tools_search first')
                  .class(styles.chipOutline)
                  .children('on search')
              : [],
          ),
          tool.ownerName === null ? [] : ownerLinks(h, _model, tool),
        ),
      h.div.attr('role', 'cell').children(
        h.span
          .class(styles.description)
          .attr('data-tip', tool.description === '' ? undefined : tool.description)
          .children(tool.description),
      ),
    ),
)

/** The tools by the plugin (or MCP server) that answers them, groups A to Z, each keeping the read's order. */
const groupsOf = (tools: ReadonlyArray<ToolkitTool>): ReadonlyArray<{ readonly key: string; readonly tools: ReadonlyArray<ToolkitTool> }> => {
  const groups = new Map<string, Array<ToolkitTool>>()
  for (const tool of tools) {
    const key = tool.ownerName ?? tool.source
    groups.set(key, [...(groups.get(key) ?? []), tool])
  }
  return [...groups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([key, grouped]) => ({ key, tools: grouped }))
}

const toolsSection = ToolkitDef.fragment((h, model: ToolkitModel, report: ToolkitReport) => {
  const tools = ToolkitFilter.narrow({ report, tab: model.tab, query: model.query, offer: model.offer }).tools
  const open = isOpen(model, 'tools')
  return h.section
    .attr('data-toolkit-section', 'tools')
    .class(panelClasses.section)
    .children(
      sectionHead(h, model, {
        id: 'tools',
        title: `Tools (${tools.length})`,
        note: report.threadId === null ? 'Defaults: what a new thread’s default agent gets.' : 'As the agent of this thread sees them.',
      }),
      !open
        ? []
        : tools.length === 0
          ? nothing(h)
          : h.div
              .attr('role', 'table')
              .attr('aria-label', 'Tools')
              .attr('data-toolkit-tools', '')
              .class(styles.table)
              .children(
                h.div
                  .attr('role', 'row')
                  .class(`${styles.toolRow} ${styles.headRow}`)
                  .children(
                    h.span.attr('role', 'columnheader').class(styles.headCell).children('Name'),
                    h.span.attr('role', 'columnheader').class(styles.headCell).children('Source'),
                    h.span.attr('role', 'columnheader').class(styles.headCell).children('Description'),
                  ),
                ...groupsOf(tools).flatMap(group => [
                  h.div
                    .key(`group:${group.key}`)
                    .attr('role', 'row')
                    .attr('data-toolkit-group', group.key)
                    .class(styles.groupRow)
                    .children(
                      h.span
                        .attr('role', 'rowheader')
                        .children(foldButton(h, model, { id: `group:${group.key}`, title: `${group.key} (${group.tools.length})` })),
                    ),
                  ...(isOpen(model, `group:${group.key}`) ? group.tools.map(tool => toolRow(h, model, tool)) : []),
                ]),
              ),
    )
})

const pluginsSection = ToolkitDef.fragment((h, model: ToolkitModel, report: ToolkitReport) => {
  const plugins = ToolkitFilter.narrow({ report, tab: model.tab, query: model.query }).plugins
  const rows =
    plugins === null || plugins.length === 0
      ? []
      : h.div
          .attr('role', 'table')
          .attr('aria-label', 'Plugins')
          .class(styles.table)
          .children(
            h.div
              .attr('role', 'row')
              .class(`${styles.pluginRow} ${styles.headRow}`)
              .children(
                h.span.attr('role', 'columnheader').class(styles.headCell).children('Name'),
                h.span.attr('role', 'columnheader').class(styles.headCell).children('Version'),
                h.span.attr('role', 'columnheader').class(styles.headCell).children('State'),
                h.span.attr('role', 'columnheader').class(styles.headCell).children('Tools'),
              ),
            ...plugins.map(plugin =>
              h.div
                .key(plugin.id)
                .attr('role', 'row')
                .attr('data-toolkit-plugin', plugin.id)
                .attr('data-off', String(plugin.status !== 'enabled'))
                .class(styles.pluginRow)
                .children(
                  h.div
                    .attr('role', 'cell')
                    .class(styles.stack)
                    .children(
                      linkButton(h, model, {
                        marker: 'data-toolkit-discover',
                        value: plugin.id,
                        label: plugin.id,
                        tip: 'Open this plugin in Discover',
                        onPress: ToolkitMessage.OpenedPlugin({ plugin: plugin.id }),
                      }),
                      h.span.class(styles.owner).children(plugin.name),
                    ),
                  h.span
                    .attr('role', 'cell')
                    .class(panelClasses.mono)
                    .children(plugin.version ?? '—'),
                  h.span
                    .attr('role', 'cell')
                    .children(h.span.class(plugin.status === 'failed' ? panelClasses.chipDanger : panelClasses.chip).children(plugin.status)),
                  h.span
                    .attr('role', 'cell')
                    .class(panelClasses.mono)
                    .children(countLabel(plugin.tools, 'tool', 'tools')),
                ),
            ),
          )
  return h.section
    .attr('data-toolkit-section', 'plugins')
    .class(panelClasses.section)
    .children(
      sectionHead(h, model, { id: 'plugins', title: plugins === null ? 'Plugins' : `Plugins (${plugins.length})` }),
      gapNote(h, model, 'plugins'),
      !isOpen(model, 'plugins') ? [] : plugins !== null && plugins.length === 0 ? nothing(h) : rows,
    )
})

const mcpCards = ToolkitDef.fragment((h, model: ToolkitModel, servers: NonNullable<ToolkitReport['mcp']>) => {
  if (model.report?.mcp?.length === 0)
    return h.div.attr('data-toolkit-empty', '').children(
      PanelParts.empty(h, {
        icon: panelIcons.box,
        title: 'No MCP server is configured',
        text: 'Add one in Settings › MCP servers, or from a terminal with notre mcp add.',
      }),
    )
  if (servers.length === 0) return nothing(h)
  return h.ul.class(panelClasses.cards).children(
    ...servers.map(server =>
      h.li
        .key(server.name)
        .attr('data-toolkit-mcp', server.name)
        .class(panelClasses.card)
        .children(
          h.div
            .class(panelClasses.rowHead)
            .children(
              h.span.class(panelClasses.rowTitle).children(server.name),
              h.span.class(server.state === 'failed' ? panelClasses.chipDanger : panelClasses.chip).children(server.state),
            ),
          h.p.class(panelClasses.rowMeta).children(
            `${server.transport} · ${countLabel(server.tools.length, 'tool', 'tools')} · `,
            linkButton(h, model, {
              marker: 'data-toolkit-mcp-settings',
              value: server.name,
              label: 'Settings',
              tip: 'Manage it in Settings › MCP servers',
              onPress: ToolkitMessage.OpenedSettings({ section: mcpSettings }),
            }),
          ),
          server.error === null ? [] : PanelParts.error(h, { message: server.error }),
          server.tools.length === 0 ? [] : h.p.class(styles.file).children(server.tools.join(', ')),
        ),
    ),
  )
})

const mcpSection = ToolkitDef.fragment((h, model: ToolkitModel, report: ToolkitReport) => {
  const servers = ToolkitFilter.narrow({ report, tab: model.tab, query: model.query }).mcp
  return h.section
    .attr('data-toolkit-section', 'mcp')
    .class(panelClasses.section)
    .children(
      sectionHead(h, model, { id: 'mcp', title: servers === null ? 'MCP servers' : `MCP servers (${servers.length})` }),
      gapNote(h, model, 'mcp'),
      servers === null || !isOpen(model, 'mcp') ? [] : mcpCards(h, model, servers),
    )
})

const skillRows = ToolkitDef.fragment((h, _model: ToolkitModel, skills: NonNullable<ToolkitReport['skills']>) =>
  skills.length === 0
    ? nothing(h)
    : h.div
        .attr('role', 'table')
        .attr('aria-label', 'Skills')
        .class(styles.table)
        .children(
          ...skills.map(skill =>
            h.div
              .key(skill.name)
              .attr('role', 'row')
              .attr('data-toolkit-skill', skill.name)
              .class(styles.skillRow)
              .children(
                h.div
                  .attr('role', 'cell')
                  .class(styles.stack)
                  .children(
                    linkButton(h, _model, {
                      marker: 'data-toolkit-skill-file',
                      value: skill.name,
                      label: `/${skill.name}`,
                      tip: `Open ${skill.file} in Files`,
                      onPress: ToolkitMessage.OpenedSkill({ file: skill.file }),
                    }),
                    h.div
                      .class(panelClasses.chips)
                      .children(
                        h.span.class(panelClasses.chip).children(skill.origin),
                        skill.pack === null ? [] : h.span.class(styles.chipOutline).children(skill.pack),
                      ),
                  ),
                h.div.attr('role', 'cell').children(
                  h.span
                    .class(styles.description)
                    .attr('data-tip', skill.description === '' ? undefined : skill.description)
                    .children(skill.description),
                ),
              ),
          ),
        ),
)

const skillsSection = ToolkitDef.fragment((h, model: ToolkitModel, report: ToolkitReport) => {
  const skills = ToolkitFilter.narrow({ report, tab: model.tab, query: model.query }).skills
  return h.section
    .attr('data-toolkit-section', 'skills')
    .class(panelClasses.section)
    .children(
      sectionHead(h, model, { id: 'skills', title: skills === null ? 'Skills' : `Skills (${skills.length})` }),
      gapNote(h, model, 'skills'),
      skills === null || !isOpen(model, 'skills') ? [] : skillRows(h, model, skills),
    )
})

/** What the next turn's memory digest adds, in the panel's words (tokens at four bytes each). */
const digestLine = (report: ToolkitReport): string => {
  const digest = report.memory?.digest ?? null
  if (digest !== null)
    return `The next turn loads ${countLabel(digest.notes, 'note', 'notes')} (${ToolkitFilter.formatTokens(Math.ceil(digest.bytes / 4))} tokens)${digest.truncated ? ', cut to the memory bound' : ''}.`
  return report.threadId === null
    ? 'Memory is filed by thread and project: pick a thread to see what its next turn loads.'
    : 'Memory adds nothing to this thread’s next turn yet.'
}

const memorySection = ToolkitDef.fragment((h, model: ToolkitModel, report: ToolkitReport) => {
  const memory = report.memory
  return h.section
    .attr('data-toolkit-section', 'memory')
    .class(panelClasses.section)
    .children(
      sectionHead(h, model, {
        id: 'memory',
        title: memory === null ? 'Memory' : `Memory (${memory.byKind.reduce((total, entry) => total + entry.count, 0)})`,
      }),
      gapNote(h, model, 'memory'),
      memory === null || !isOpen(model, 'memory')
        ? []
        : h.div
            .class(panelClasses.card)
            .children(
              h.div
                .class(panelClasses.chips)
                .children(
                  h.span.class(panelClasses.note).children('Notes by kind'),
                  ...memory.byKind.map(entry =>
                    h.span.attr('data-toolkit-note-kind', entry.kind).class(panelClasses.chip).children(`${entry.kind} · ${entry.count}`),
                  ),
                  memory.byKind.length === 0 ? h.span.class(panelClasses.note).children('none this thread can see yet') : [],
                ),
              h.p.attr('data-toolkit-digest', '').class(panelClasses.note).children(digestLine(report)),
            ),
    )
})

const contextSection = ToolkitDef.fragment((h, model: ToolkitModel, report: ToolkitReport) => {
  const context = report.context
  const body =
    context === null
      ? report.threadId === null
        ? h.p.class(panelClasses.note).children('Pick a thread to see the instruction files and prompt its next turn loads.')
        : []
      : h.div.class(panelClasses.card).children(
          h.p
            .attr('data-toolkit-context', '')
            .class(panelClasses.note)
            .children(
              `${context.agent} on ${context.model}: about ${ToolkitFilter.formatTokens(context.estimatedTokens)} of ${ToolkitFilter.formatTokens(context.window)} tokens. ` +
                context.sections.map(entry => `${entry.section} ${ToolkitFilter.formatTokens(entry.tokens)}`).join(' · '),
            ),
          context.instructions.length === 0
            ? h.p.class(panelClasses.note).children('No instruction file applies to this thread.')
            : h.ol
                .attr('data-toolkit-instructions', '')
                .attr('aria-label', 'Instruction files')
                .class(styles.files)
                .children(...context.instructions.map(file => h.li.key(file).class(styles.file).children(file))),
        )
  return h.section
    .attr('data-toolkit-section', 'context')
    .class(panelClasses.section)
    .children(
      sectionHead(h, model, { id: 'context', title: 'Next turn', note: 'The instruction files and prompt its next turn loads.' }),
      gapNote(h, model, 'context'),
      isOpen(model, 'context') ? body : [],
    )
})

/** The picker's entries: Defaults first (what a new thread's default agent gets), then the threads, newest first. */
/** The picker's value for Defaults: the kit's select reads an empty value as nothing picked and would draw a blank box. */
const defaultsValue = 'defaults:'

const threadOptions = (model: Pick<ToolkitModel, 'threads' | 'threadsLoaded'>) =>
  model.threadsLoaded
    ? [
        { value: defaultsValue, label: 'Defaults' },
        ...model.threads.map(thread => ({ value: thread.id, label: thread.title === '' ? thread.id : thread.title })),
      ]
    : [{ value: defaultsValue, label: 'Loading threads…' }]

const threadPicker = ToolkitDef.fragment((h, model: ToolkitModel) =>
  h.div.class(styles.threadPick).children(
    SelectField(h, {
      key: 'thread',
      props: {
        id: 'agent-toolkit-thread',
        label: 'Thread',
        value: model.threadId === '' ? defaultsValue : model.threadId,
        disabled: !model.threadsLoaded,
        wide: true,
        options: threadOptions(model),
      },
      onEmit: ({ value }) => ToolkitMessage.PickedThread({ threadId: value === defaultsValue ? '' : value }),
    }),
  ),
)

/** How the picker opens and what it offers: the thread a panel was opened on, else Defaults first. */
export class ToolkitThreads {
  static readonly pick = pickOf
  static readonly options = threadOptions
}

const offerLabel = { all: 'All', always: 'Always visible', search: 'On search' } satisfies Record<ToolkitOffer, string>

/**
 * Which tools the agent sees up front and which it finds through `tools_search`, with how many of each: counted over
 * what the tab and the filter keep, so the numbers match the rows the pick shows.
 */
const offerControl = ToolkitDef.fragment((h, model: ToolkitModel) => {
  const report = model.report
  if (report === null || report.mode !== 'deferred') return []
  const counts = ToolkitFilter.offerCounts(ToolkitFilter.narrow({ report, tab: model.tab, query: model.query }).tools)
  return PanelParts.segmented(h, {
    label: 'Offered',
    value: model.offer,
    options: ToolkitFilter.offers.map(offer => ({ value: offer, label: `${offerLabel[offer]} ${counts[offer]}` })),
    onPick: value => ToolkitMessage.PickedOffer({ offer: ToolkitFilter.offers.find(offer => offer === value) ?? 'all' }),
    marker: 'data-toolkit-offer-filter',
  })
})

const body = ToolkitDef.fragment((h, model: ToolkitModel) => {
  const report = model.report
  if (report === null) return model.error === '' && PanelParts.loading(h, { label: 'Reading what the agent can use…', rows: 6, marker: 'data-toolkit-loading' })
  return [
    ToolkitFilter.shows(model.tab, 'tools') ? toolsSection(h, model, report) : null,
    ToolkitFilter.shows(model.tab, 'plugins') ? pluginsSection(h, model, report) : null,
    ToolkitFilter.shows(model.tab, 'mcp') ? mcpSection(h, model, report) : null,
    ToolkitFilter.shows(model.tab, 'skills') ? skillsSection(h, model, report) : null,
    ToolkitFilter.shows(model.tab, 'memory') ? memorySection(h, model, report) : null,
    ToolkitFilter.shows(model.tab, 'context') ? contextSection(h, model, report) : null,
  ]
})

export const ToolkitNoDeps = ToolkitDef.make({
  init: $ =>
    $.set({ threads: [], threadsLoaded: false, threadId: '', report: null, tab: 'all', query: '', offer: 'all', busy: true, error: '', collapsed: [] }).run(
      toolkitUrl.load(values => ToolkitMessage.ReadUrl(values)),
      LoadThreads.make({}),
    ),
  update: {
    LoadedThreads: ($, { threads, pick }) =>
      $.evolve({ threads: [...threads], threadsLoaded: true, threadId: pick, busy: true }).run(Describe.make({ threadId: pick })),
    RelistedThreads: ($, { threads }) => $.evolve({ threads: [...threads], threadsLoaded: true }),
    // An answer for a thread the picker has left is dropped: the newer pick's read is on its way.
    Loaded: ($, { threadId, report }) => (threadId === $.model.threadId ? $.evolve({ report, busy: false, error: '' }) : $),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message, threadsLoaded: true }),
    PickedThread: ($, { threadId }) =>
      threadId === $.model.threadId ? $ : $.evolve({ threadId, report: null, busy: true, error: '' }).run(Describe.make({ threadId })),
    ReadUrl: ($, { tab, q, offer }) => $.evolve({ tab, query: q, offer }),
    PickedOffer: ($, { offer }) => $.evolve({ offer }).run(toolkitUrl.save({ offer }, 'push')),
    PickedTab: ($, { tab }) => $.evolve({ tab }).run(toolkitUrl.save({ tab }, 'push')),
    TypedQuery: ($, { value }) => $.evolve({ query: value }).run(toolkitUrl.save({ q: value })),
    ClickedRefresh: $ =>
      $.evolve({ busy: true, error: '' }).run(Describe.make({ threadId: $.model.threadId }), RelistThreads.make({ threadId: $.model.threadId })),
    OpenedPlugin: ($, { plugin }) => $.emit(IslandEvents.OpenPanel({ kind: 'discover', params: { plugin } })),
    OpenedSettings: ($, { section }) => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section } })),
    OpenedSkill: ($, { file }) => $.emit(IslandEvents.OpenPanel({ kind: 'files', params: { path: file } })),
    ToggledSection: ($, { id }) =>
      $.evolve({ collapsed: $.model.collapsed.includes(id) ? $.model.collapsed.filter(each => each !== id) : [...$.model.collapsed, id] }),
  },
  subscriptions: () => [Subscription.make('toolkitUrl', toolkitUrl.changes.pipe(Stream.map(values => ToolkitMessage.ReadUrl(values))))],
  view: (h, model) =>
    h.section
      .attr('id', 'agent-toolkit')
      .attr('data-agent-toolkit', '')
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.busy))
      .class(panelClasses.page)
      .children(
        PanelParts.header(h, {
          title: 'Agent toolkit',
          subtitle: 'Everything the agent can use in this thread: tools, plugins, MCP servers, skills and memory.',
          actions: [
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: ToolkitMessage.ClickedRefresh() })
              .attr('data-toolkit-refresh', '')
              .class(buttonClasses.secondarySm)
              .children('Refresh'),
          ],
        }),
        // The filters stay at the top of the panel while the long tool list scrolls under them (owner round 12, item 12).
        h.div
          .class(styles.filters)
          .attr('data-toolkit-filters', '')
          .children(
            h.div.class(panelClasses.toolbar).children(
              threadPicker(h, model),
              h.label.class(styles.searchBox).children(
                h.span.class(srOnly).children('Filter the agent toolkit'),
                h.input
                  .attr('data-toolkit-search', '')
                  .attr('type', 'search')
                  .attr('autocomplete', 'off')
                  .attr('placeholder', 'Filter by name, owner or description')
                  .class(`${panelClasses.search} ${styles.search}`)
                  .value(model.query)
                  .on('input', ({ value }) => ToolkitMessage.TypedQuery({ value })),
              ),
            ),
            h.div.class(panelClasses.toolbar).children(
              PanelParts.segmented(h, {
                label: 'Source',
                value: model.tab,
                options: ToolkitFilter.tabs.map(tab => ({ value: tab, label: tabLabel[tab] })),
                onPick: value => ToolkitMessage.PickedTab({ tab: ToolkitFilter.tabs.find(tab => tab === value) ?? 'all' }),
                marker: 'data-toolkit-tab',
              }),
              offerControl(h, model),
            ),
          ),
        model.error !== '' &&
          h.div
            .attr('data-toolkit-error', '')
            .class(panelClasses.section)
            .children(
              PanelParts.error(h, { message: model.error }),
              h.div.children(
                Button(h, { props: { type: 'button' }, onPress: ToolkitMessage.ClickedRefresh() })
                  .attr('data-toolkit-retry', '')
                  .class(buttonClasses.secondarySm)
                  .children('Retry'),
              ),
            ),
        body(h, model),
      ),
})

/** The Agent toolkit on Effect UI: its two reads go through the page's own connection. */
export const Toolkit = ToolkitNoDeps.pipe(Component.provide([LoadThreads.layer, RelistThreads.layer, Describe.layer], { local: true }))

export default {
  component: Toolkit,
  events: IslandEvents,
  // The thread as this plugin's URL parameter (`p.agent-toolkit.threadId`): a link opens on that thread's toolkit.
  urlParams: PluginUrl.declare({ threadId: Schema.String }),
} satisfies IslandModule
