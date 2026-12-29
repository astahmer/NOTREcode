import type { SearchPin } from '@notrecode/runtime-contracts/search-pin'
import type { PaletteFallback, PaletteScope, RowKind } from '@notrecode/runtime-contracts/ui'
import { Record, type Schema } from 'effect'
import { fuzzyRank } from '@notrecode/web-plugin/fuzzy'
import type { PaletteEntry, PaletteQuery, ShellAction } from '../shell-actions.ts'
import type { PaletteContext, PaletteRow, PaletteRowAction } from './palette.ts'
import { QuickActionBinding } from './quick-action-binding.ts'
import { MentionTemplating } from '@notrecode/threads/web/mention-templates'
import type { ScopeRow } from './palette-scopes.ts'
import { ToolCatalog } from './palette-tool-catalog.ts'
import type { PaletteTool } from './palette-tools.ts'
import type { RowObject } from './row-object.ts'
import { rowActions } from './row-actions.ts'

/**
 * What the palette lists and in which keyboard order, in the palette's own chunk: the page's entry carries none of it.
 */

/**
 * The headings of the palette's own rows: at rest, the scopes' recent rows under Recent and every verb under Commands
 * (council 2026-12-14); a typed query is one flat ranked list with no headings at all, so a group only breaks the tie.
 */
const groups = { pinned: 'Pinned', context: 'This thread', actions: 'Actions', tools: 'Operations', recent: 'Recent', commandKind: 'Command' } as const

/** Rows per scope in Everything: a glance; the scope's own tab lists all it read. */
const everythingPerScope = 4

const wordsStart = (query: string, text: string) => {
  const words = text.toLowerCase().split(/[^a-z0-9]+/u)
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(part => part !== '')
    .every(part => words.some(word => word.startsWith(part)))
}

/** One word of a row's text, and where it starts: an earlier word reads as a better match. */
interface RowWord {
  readonly word: string
  readonly at: number
}

const wordsIn = (text: string): ReadonlyArray<RowWord> => [...text.toLowerCase().matchAll(/[a-z0-9]+/gu)].map(match => ({ word: match[0], at: match.index }))

/** Where the place a row's label starts with ends (`PaletteEntry.inPlace`): 9 in `Settings: You`, 0 in `Open settings`. */
const placeEnd = (row: PaletteRow) => (row.inPlace === true ? row.label.indexOf(': ') + 1 : 0)

/** How well one query word names one word of a row: the word itself, then one it starts, then one that holds it. */
const wordMatch = (part: string, words: ReadonlyArray<RowWord>): { readonly tier: number; readonly at: number } | null => {
  const exact = words.find(entry => entry.word === part)
  if (exact !== undefined) return { tier: 3, at: exact.at }
  const prefix = words.find(entry => entry.word.startsWith(part))
  if (prefix !== undefined) return { tier: 2, at: prefix.at }
  const inside = words.find(entry => entry.word.includes(part))
  return inside === undefined ? null : { tier: 1, at: inside.at }
}

/**
 * One row's quality for a query (owner 2026-12-08: "work" led with commands whose keywords said "workspace", above
 * "Open Work"). Raycast and Linear rank by match quality across groups: a word the label names exactly beats one it
 * starts, which beats a keyword's or a description's, and the earliest match in the shortest label wins a tie. A
 * row that names the place it opens in (`inPlace`) counts a whole word of that place as a started one: "settings" leads
 * with Open settings, not with `Settings: You`. A query word no label, keyword or description names leaves the row
 * out.
 */
const qualityOf = (row: PaletteRow, query: string): { readonly tier: number; readonly at: number } | null => {
  const parts = query
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter(part => part !== '')
  if (parts.length === 0) return null
  const label = wordsIn(row.label)
  const place = placeEnd(row)
  const keywords = wordsIn(row.keywords ?? '')
  const description = wordsIn(row.description)
  let tier = Number.POSITIVE_INFINITY
  let at = 0
  for (const part of parts) {
    const own = wordMatch(part, label)
    // A label match outranks every keyword one (4× the tiers), and a description is the last fallback.
    let best = own === null ? null : { tier: Math.min(own.tier, own.at < place ? 2 : 3) * 4, at: own.at }
    if (best === null) {
      const keyword = wordMatch(part, keywords)
      if (keyword !== null) best = { tier: keyword.tier, at: keyword.at }
    }
    if (best === null) {
      const described = wordMatch(part, description)
      if (described !== null) best = { tier: described.tier - 4, at: described.at }
    }
    if (best === null) return null
    tier = Math.min(tier, best.tier)
    at += best.at
  }
  return { tier, at }
}

/**
 * One row and how well the query names it, or `null` for a row no word of the query names. A scope's row that matched
 * inside the plugin's own index (a message whose text holds the query, a thread body) has no visible match: it keeps its
 * place after every row the query names in its face, under the lowest tier (`unseen`).
 */
interface RankedRow {
  readonly row: PaletteRow
  readonly quality: { readonly tier: number; readonly at: number } | null
  readonly index: number
}

/** The quality a row the query names only inside the plugin's index gets: under every word its face shows. */
const unseen = { tier: 0, at: 0 } as const

/** The rows of one list with their quality, dropping the ones a query does not name at all. */
const ranked = (rows: ReadonlyArray<PaletteRow>, query: string, keep: ReadonlyArray<PaletteRow> = []): ReadonlyArray<RankedRow> =>
  rows.flatMap((row, index) => {
    const quality = qualityOf(row, query)
    if (quality === null && !keep.includes(row)) return []
    return [{ row, index, quality: quality ?? unseen }]
  })

/**
 * The rows a query names, best match first, as Raycast's and Linear's command menus order them: the group never puts a
 * worse match above a better one, and this palette's own group (what the focused thread can do now) leads a tie. A
 * query is one flat list (council 2026-12-14), so a thread whose title starts the typed word leads the commands that
 * merely hold it somewhere.
 */
const orderRanked = (entries: ReadonlyArray<RankedRow>): ReadonlyArray<PaletteRow> => {
  const contextual = (row: PaletteRow) => (row.group === groups.context ? 0 : 1)
  return [...entries]
    .sort(
      (left, right) =>
        (right.quality?.tier ?? 0) - (left.quality?.tier ?? 0) ||
        left.row.label.length - right.row.label.length ||
        (left.quality?.at ?? 0) - (right.quality?.at ?? 0) ||
        contextual(left.row) - contextual(right.row) ||
        left.index - right.index,
    )
    .map(entry => entry.row)
}

const rankRows = (rows: ReadonlyArray<PaletteRow>, query: string): ReadonlyArray<PaletteRow> => {
  const needle = query.trim()
  if (needle === '') return rows
  return orderRanked(ranked(rows, needle))
}

/**
 * The shell actions' rows for this context. A row marked `onQuery` (the theme switch, the profile picker) is listed
 * only for a query whose every word starts one of its own ("dark", "theme", "profile"): a subsequence would offer
 * "Theme: follow the system" for most queries, and the resting list stays short.
 */
const actionRows = (input: {
  readonly actions: ReadonlyArray<ShellAction>
  readonly query: PaletteQuery
  readonly queried: Record.ReadonlyRecord<string, Schema.Json>
  /** The nested page open (`page:<action>`): its action's rows alone, every one of them. */
  readonly page?: string | undefined
  /** Every row, the ones a query must name included: what a pin is looked up in. */
  readonly every?: boolean
}): ReadonlyArray<PaletteRow> =>
  input.actions.flatMap(action => {
    const listedEntries = [...action.palette(input.query), ...(action.rows?.listed(input.query, input.queried[action.name]) ?? [])]
    // Two rows of one action with no key of their own would share one, and the list cannot draw two siblings alike.
    const entries = listedEntries.map((entry, index) => (entry.key !== undefined || listedEntries.length === 1 ? entry : { ...entry, key: String(index) }))
    // A position is no identity: a pin of such a row is kept by its label, so a shifted list never runs another command.
    const own = new Set(listedEntries)
    const identityOf = (entry: PaletteEntry<Schema.Json>) => (own.has(entry) ? entry.key : `=${entry.label}`)
    const bindable = QuickActionBinding.actionOf(action)
    const row = (entry: PaletteEntry<Schema.Json>, group: string): PaletteRow => {
      const built: PaletteRow = {
        key: `action:${action.name}${entry.key === undefined ? '' : `:${entry.key}`}`,
        label: entry.label,
        description: entry.description ?? '',
        keywords: entry.keywords,
        action: { _tag: 'Page', name: action.name, input: entry.input },
        pin: `action:${action.name}${identityOf(entry) === undefined ? '' : `:${identityOf(entry)}`}`,
        group,
        // A command has no identity of its own unless its contributor names one: the plate stays neutral, and the right
        // column names the verb's noun.
        kind: entry.kind ?? groups.commandKind,
        icon: entry.icon ?? 'command',
        tone: entry.tone ?? '',
        // A command that runs with nothing asked is a phone quick action: its row's actions page offers to bind it.
        ...(bindable && entry.pageParent !== true ? { actions: [QuickActionBinding.addToQuickActions(action.name, input.query.boundQuickActions)] } : {}),
      }
      return { ...built, ...(entry.previews === true ? { previews: true } : {}), ...(entry.inPlace === true ? { inPlace: true } : {}) }
    }
    // The page's own rows: its choices, never the ways in that lead to it.
    if (input.page !== undefined)
      return input.page === pageOf(action.name) ? entries.filter(entry => entry.pageParent !== true).map(entry => row(entry, entry.page ?? action.title)) : []
    const typed = input.query.query.trim()
    const listed = entries
      .filter(entry => entry.pageParent !== true)
      .filter(entry => input.every === true || entry.onQuery !== true || (typed !== '' && wordsStart(typed, `${entry.label} ${entry.keywords}`)))
      .map(entry => row(entry, entry.contextual === true ? groups.context : groups.actions))
    // The ways into a page: the ones an action declares (`Change theme…`, `Appearance`), or its first row's page under the
    // page's own name. At rest, or for a query whose words start the page's own: a letter-by-letter match lists every page.
    const pages = entries.filter(entry => entry.page !== undefined)
    const aliases = pages.filter(entry => entry.pageParent === true)
    const ways = aliases.length > 0 ? aliases : pages.slice(0, 1)
    const named = ways.filter(entry => typed === '' || wordsStart(typed, `${entry.label} ${entry.keywords}`))
    const parents: ReadonlyArray<PaletteRow> = named.map((entry, index) => {
      const { actions: _actions, ...listed } = row(entry, groups.actions)
      return {
        ...listed,
        // One way in keeps the page's own key; several name themselves (`Change theme…`, `Appearance`).
        key: `action:${action.name}:page${aliases.length > 1 ? `:${entry.key ?? String(index)}` : ''}`,
        pin: `action:${action.name}:page${aliases.length > 1 ? `:${identityOf(entry) ?? String(index)}` : ''}`,
        label: entry.pageParent === true ? entry.label : (entry.page ?? entry.label),
        description: '',
        opens: pageOf(action.name),
      }
    })
    return [...parents, ...listed]
  })

/** The nested page of one action's rows. */
const pageOf = (action: string) => `page:${action}`

/** The nested page of one command row's own actions (`PaletteRow.actions`). */
export const rowActionsPage = 'page:row-actions'

/** A command row's own actions as the rows of its actions page. */
const rowActionRows = (actions: ReadonlyArray<PaletteRowAction>): ReadonlyArray<PaletteRow> =>
  actions.map(action => ({
    key: `row-action:${action.key}`,
    label: action.label,
    description: '',
    keywords: '',
    action: { _tag: 'Page', name: action.command.id.replace(/^page\./u, ''), input: action.command.input },
    group: '',
    kind: 'Command',
    icon: action.icon ?? 'command',
    tone: '',
    ...(action.hint === undefined ? {} : { hint: action.hint }),
    bareIcon: true,
  }))

const readableWords = (id: string) => id.replace(/([a-z0-9])([A-Z])/gu, '$1 $2').replace(/[._-]+/gu, ' ')

const toolDescription = (tool: PaletteTool): string => {
  if (tool.description === tool.operation) return ''
  const first = tool.description.split(/(?<=\.)\s+|\bRuns only when\b/iu)[0]?.trim() ?? ''
  return first.length <= 120 ? first : `${first.slice(0, 117).replace(/\s+\S*$/u, '')}…`
}

/**
 * The operation rows of one `tools.list` answer, by its identity: a row's description and keywords take three regular
 * expressions, and rebuilding every operation's row on each keystroke was the palette's top cost (`verification/bench/web-frame`).
 */
const toolRowsOf = new WeakMap<ReadonlyArray<PaletteTool>, ReadonlyArray<PaletteRow>>()

const toolRows = (tools: ReadonlyArray<PaletteTool>): ReadonlyArray<PaletteRow> => {
  const known = toolRowsOf.get(tools)
  if (known !== undefined) return known
  const rows = buildToolRows(tools)
  toolRowsOf.set(tools, rows)
  return rows
}

const buildToolRows = (tools: ReadonlyArray<PaletteTool>): ReadonlyArray<PaletteRow> =>
  tools.map(tool => ({
    key: `tool:${tool.operation}`,
    label: ToolCatalog.title(tool),
    description: toolDescription(tool),
    keywords: readableWords(tool.operation),
    action: { _tag: 'OpenTool', operation: tool.operation },
    pin: `tool:${tool.operation}`,
    group: groups.tools,
    kind: 'Operation',
    icon: 'terminal',
    tone: '',
  }))

/**
 * The tools a query names: a word of the query starts a word of the row's label or of its operation id, the id it
 * matches exactly first. A description is a fallback for a word no label starts, not a way in for every row: the
 * subsequence match that fills the mention surfaces lists every operation that spells a query out letter by letter.
 */
const rankTools = (rows: ReadonlyArray<PaletteRow>, query: string, inThread: boolean): ReadonlyArray<PaletteRow> => {
  const normalized = readableWords(query).toLowerCase()
  // A query with no letter or digit (`/`, `@`) has no word to start one: `wordsStart` would pass every row.
  if (!/[a-z0-9]/u.test(normalized)) return []
  const rank = (row: PaletteRow) => {
    if (row.keywords.toLowerCase() === normalized) return 3
    if (!wordsStart(normalized, `${row.label} ${row.keywords}`)) return 0
    return inThread && row.key.startsWith('tool:threads.') ? 2 : 1
  }
  const named = rows.filter(row => wordsStart(normalized, `${row.label} ${row.keywords}`))
  if (named.length > 0) return [...named].sort((left, right) => rank(right) - rank(left))
  return rows.filter(row => wordsStart(normalized, row.description))
}

/** A JSON object: the targets a command's nested input (a panel's params) fills. */
const isJsonObject = (value: Schema.Json): value is { readonly [key: string]: Schema.Json } =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** A target in a command's input: a string that holds `{target}` yields it, and an object's values fill the same way. */
const openValue = (value: Schema.Json, target: string): Schema.Json =>
  typeof value === 'string' ? value.replaceAll('{target}', target) : isJsonObject(value) ? Record.map(value, nested => openValue(nested, target)) : value

/** A scope's `open` input with `{target}` filled in its strings: the page command a pick runs. */
const openInput = (input: Record.ReadonlyRecord<string, Schema.Json>, target: string) => Record.map(input, value => openValue(value, target))

const scopeRows = (scope: PaletteScope, rows: ReadonlyArray<ScopeRow>, group: string): ReadonlyArray<PaletteRow> =>
  rows.map(row => ({
    key: `scope:${scope.id}:${row.target}`,
    label: row.label,
    description: row.detail,
    keywords: '',
    action: { _tag: 'Page', name: scope.open.command.replace(/^page\./u, ''), input: { ...openInput(scope.open.input, row.target), ...row.open } },
    pin: `scope:${scope.id}:${row.target}`,
    group,
    // The plugin that produced the row owns its identity: its noun, its glyph, its plate's tone.
    kind: scope.kind ?? scope.title,
    icon: scope.icon ?? '',
    tone: scope.tone ?? '',
    state: row.state,
    // The row stands for an object when its scope names the kind (council 2026-12-14): ⌘K lists that kind's actions, and
    // the archived state its scope declares narrows them to the ones that apply.
    ...(scope.rowKind === undefined
      ? {}
      : {
          object: {
            kind: scope.rowKind,
            id: row.target,
            label: row.label,
            ...(row.archived === undefined ? {} : { archived: row.archived }),
          },
        }),
  }))

/** Everything's way to the operations a query names: a pick types `>` before the query, the commands tab. */
/** Council r3: the operations count was a selectable row that ran nothing; the `>` prefix is still one key away. */
const operationsRow = (_query: string, _count: number): ReadonlyArray<PaletteRow> => []

/** The nested page of one row's actions (Mod+.): a page, so the tabs, Backspace and Esc treat it as one. */
export const objectPage = 'page:object'

/** The quick-add page of one scope's `capture` (`PaletteScope.capture`): its columns, and the title typed so far. */
export const capturePage = (scope: string) => `capture:${scope}`

/** A letter or a digit: a query with none (`/`, `@`) names no word to create from. */
const namesWords = (query: string) => /[\p{L}\p{N}]/u.test(query)

/** Nothing the query names exactly: the words of a row that would be a create's duplicate are the same text. */
const exactMatch = (rows: ReadonlyArray<{ readonly label: string }>, query: string) => {
  const needle = query.trim().toLowerCase()
  return rows.some(row => row.label.trim().toLowerCase() === needle)
}

/** What one `capture.input` holds for a typed text: `text` always, `status` from a column's row. */
const captureInput = (
  input: Record.ReadonlyRecord<string, Schema.Json>,
  text: string,
  status: string | undefined,
): Record.ReadonlyRecord<string, Schema.Json> => ({ ...input, text, ...(status === undefined ? {} : { status }) })

/**
 * The row that turns the typed text into an item (`PaletteScope.capture`), or none: the scope declares no create, the
 * field is empty, the query names no word, or a row already answers it exactly (typing a title that exists opens it).
 */
const createRows = (input: {
  readonly scope: PaletteScope
  readonly query: string
  readonly group: string
  /** The rows the query already lists: a create appears only when none names the text exactly. */
  readonly listed: ReadonlyArray<{ readonly label: string }>
}): ReadonlyArray<PaletteRow> => {
  const capture = input.scope.capture
  const query = input.query.trim()
  if (capture === undefined || query === '' || !namesWords(query) || exactMatch(input.listed, query)) return []
  const label = MentionTemplating.filled(capture.label, { row: { query: clampedQuery(query) }, now: 0 })[0]
  if (label === undefined) return []
  return [
    {
      key: `capture:${input.scope.id}`,
      label,
      description: '',
      keywords: '',
      // The create row is a command, tinted by what it makes (council r3: Add to backlog 2nd, backlog plate, `Command`).
      kind: 'Command',
      icon: input.scope.icon ?? '',
      tone: input.scope.tone ?? '',
      action: {
        _tag: 'Capture',
        scope: input.scope.id,
        operation: capture.operation,
        input: captureInput(capture.input, query, undefined),
        ...(capture.list === undefined ? {} : { list: capture.list }),
      },
      group: input.group,
    },
  ]
}

/** A typed text in a create label or in the no-match heading: past 40 characters the middle goes, so both ends read. */
const clampedQuery = (query: string) => (query.length <= 40 ? query : `${query.slice(0, 18)}…${query.slice(-18)}`)

/** The quick add's columns, one row each (`New backlog item`): the title typed is in the field above them. */
const columnRows = (scope: PaletteScope, query: string): ReadonlyArray<PaletteRow> => {
  const capture = scope.capture
  const title = query.trim()
  if (capture === undefined || title === '') return []
  return capture.statuses.map(status => ({
    key: `${capturePage(scope.id)}:${status.value}`,
    label: status.label,
    description: '',
    keywords: '',
    kind: 'Command',
    icon: scope.icon ?? '',
    tone: scope.tone ?? '',
    action: {
      _tag: 'Capture' as const,
      scope: scope.id,
      operation: capture.operation,
      input: captureInput(capture.input, title, status.value),
      ...(capture.list === undefined ? {} : { list: capture.list }),
    },
    group: capture.title,
  }))
}

/** The row that announces one made item, opening it: the scope's `open` on the item's `search.target` field. */
const madeRows = (scope: PaletteScope, items: ReadonlyArray<Schema.Json>): ReadonlyArray<PaletteRow> => {
  const capture = scope.capture
  if (capture === undefined) return []
  const targetPath = scope.search.target ?? 'id'
  return items.flatMap(item => {
    const label = MentionTemplating.filled(capture.made.label, { row: item, now: 0 })[0]
    const target = MentionTemplating.textOf(MentionTemplating.fieldOf(item, targetPath))
    if (label === undefined || target === '') return []
    return [
      {
        key: `capture:${scope.id}:made:${target}`,
        kind: 'Command',
        icon: scope.icon ?? '',
        tone: scope.tone ?? '',
        label,
        description: MentionTemplating.filled(capture.made.detail, { row: item, now: 0 }).join(' · '),
        keywords: '',
        action: { _tag: 'Page' as const, name: scope.open.command.replace(/^page\./u, ''), input: openInput(scope.open.input, target) },
        group: scope.title,
        state: 'done',
      },
    ]
  })
}

/** The row under Actions that opens a capture's quick add, for a query whose words start its title. */
const captureActions = (scopes: ReadonlyArray<PaletteScope>, query: string): ReadonlyArray<PaletteRow> =>
  scopes.flatMap(scope => {
    const capture = scope.capture
    if (capture === undefined) return []
    if (query !== '' && !wordsStart(query, `${capture.title} ${scope.title}`)) return []
    return [
      {
        key: `capture:${scope.id}:page`,
        label: capture.title,
        description: '',
        kind: 'Command',
        icon: scope.icon ?? '',
        tone: scope.tone ?? '',
        keywords: `${scope.title} add create capture new`,
        action: { _tag: 'Page' as const, name: 'palette.open', input: { query: '' } },
        pin: `capture:${scope.id}:page`,
        group: groups.actions,
        opens: capturePage(scope.id),
      },
    ]
  })

/** The row a pin remembers, while the page has not read the live one; nothing for a row that is not on offer now. */
const rememberedRow = (
  pin: SearchPin,
  input: { readonly actions: ReadonlyArray<ShellAction>; readonly scopes: ReadonlyArray<PaletteScope> },
): ReadonlyArray<PaletteRow> => {
  // A command's rows are all known at once, except the ones a query's answer adds (a contributed theme, a saved layout).
  const known = pin.key.startsWith('scope:')
    ? input.scopes.some(scope => pin.key.startsWith(`scope:${scope.id}:`))
    : input.actions.some(
        action => action.rows !== undefined && pin.key.startsWith(`action:${action.name}:`) && !pin.key.startsWith(`action:${action.name}:page`),
      )
  if (!known) return []
  return [
    {
      key: pin.key,
      label: pin.label,
      description: '',
      keywords: '',
      action: { _tag: 'Page', name: pin.command.id.replace(/^page\./u, ''), input: pin.command.input },
      pin: pin.key,
      group: groups.pinned,
      kind: pin.kind ?? groups.commandKind,
      icon: pin.icon ?? '',
      tone: pin.tone ?? '',
      ...(pin.object === undefined ? {} : { object: pin.object }),
    },
  ]
}

/**
 * The pinned results in the order they were pinned (Raycast's Favorites lead its root search). The live row wins, so a
 * renamed thread or a command's current wording reads right; one that is not on offer now (its plugin is off, it does not
 * apply to this thread) is left out and comes back with it.
 */
const pinnedRows = (input: {
  readonly context: PaletteContext
  readonly tools: ReadonlyArray<PaletteTool>
  readonly actions: ReadonlyArray<ShellAction>
  readonly queried: Record.ReadonlyRecord<string, Schema.Json>
  readonly scoped: ScopedRows
}): ReadonlyArray<PaletteRow> => {
  const pins = input.context.searchPins ?? []
  if (pins.length === 0) return []
  const scopes = input.scoped.scopes
  const pinnedActions = input.actions.filter(action => pins.some(pin => `${pin.key}:`.startsWith(`action:${action.name}:`)))
  const live = new Map(
    [
      ...actionRows({ actions: pinnedActions, query: { ...input.context, query: '' }, queried: input.queried, every: true }),
      ...captureActions(scopes, ''),
      ...toolRows(input.tools),
      ...scopes.flatMap(scope => scopeRows(scope, input.scoped.rows[scope.id] ?? [], '')),
    ].map(row => [row.pin, row]),
  )
  return pins.flatMap(pin => {
    const row = live.get(pin.key)
    return row === undefined ? rememberedRow(pin, { actions: input.actions, scopes }) : [{ ...row, group: groups.pinned }]
  })
}

/** One row's heading: its kind and its first line (`Thread: Fix the login`). */
const objectHeading = (kind: RowKind, object: RowObject) => (object.label === '' ? `${kind.title} ${object.id}` : `${kind.title}: ${object.label}`)

/** Under the row's heading (`Thread: Fix login`) an action reads as its verb: `threads.setProject` → Set Project. */
const verbOf = (tool: PaletteTool) => ToolCatalog.verb(tool.operation)

/**
 * One glyph per action, read off the operation's own verb (`threads.archive` → archive): an actions page of six rows
 * drew the same command glyph six times (council r3). An operation this table does not know keeps the command glyph.
 */
const actionGlyphs: Readonly<Record<string, string>> = {
  archive: 'archive',
  unarchive: 'refresh',
  fork: 'fork',
  rename: 'pencil',
  export: 'download',
  import: 'download',
  setproject: 'folder',
  setfolder: 'folder',
  delete: 'trash',
  purge: 'trash',
  restore: 'refresh',
  pin: 'pin',
  unpin: 'pin',
  snooze: 'clock',
  wake: 'clock',
  duplicate: 'copy',
  link: 'link',
  run: 'play',
  start: 'play',
  stop: 'stop',
  interrupt: 'stop',
  approve: 'check',
  reject: 'close',
  diff: 'diff',
  land: 'merge',
  rebase: 'graph',
  commit: 'check',
  push: 'arrowRight',
  preview: 'eye',
  review: 'review',
}

/**
 * The verbs whose action takes something away, so the actions page lists them last and never opens on one (council r3:
 * Archive). The operation's own exposure may also say `destructive`; this table is the shell's reading of the verb when
 * the exposure does not (threads.archive is a reversible hide, so its exposure keeps that fact out).
 */
const destructiveVerbs: ReadonlySet<string> = new Set(['archive', 'delete', 'purge', 'remove', 'destroy', 'discard', 'reset', 'drop'])

/**
 * The verbs that apply only in one archived state (`unarchive` restores an archived object, `archive` sets one aside): the
 * actions page lists the one the object is in, as Linear offers Archive or Unarchive, never both (council 2026-12-14).
 */
const archivedVerbs: Readonly<Record<string, boolean>> = { archive: false, unarchive: true, generatetitle: false }

/** The glyph an action's own verb names, or the command glyph the plate falls back to. */
const actionGlyph = (operation: string): string => actionGlyphs[(operation.split('.').pop() ?? '').toLowerCase()] ?? ''

/**
 * A focused row's actions as palette rows (`row-actions.ts`): each opens its operation's form, where the shell's reseed
 * keeps the row so the form fills its id. The first two carry the keys that run them from the list.
 */
const objectRows = (input: { readonly kind: RowKind; readonly object: RowObject; readonly tools: ReadonlyArray<PaletteTool> }): ReadonlyArray<PaletteRow> => {
  const byOperation = new Map(input.tools.map(tool => [tool.operation, tool]))
  const verbOfOperation = (operation: string) => (operation.split('.').pop() ?? '').toLowerCase()
  const destructive = (operation: string) => byOperation.get(operation)?.destructive === true || destructiveVerbs.has(verbOfOperation(operation))
  // Only what applies to this object: a row that sets aside what is already set aside, or restores what never was, is gone.
  // A scope that does not say leaves the archive verb on, since an open object is the common case.
  const applies = (operation: string) => {
    const archived = archivedVerbs[verbOfOperation(operation)]
    if (archived === undefined) return true
    return (input.object.archived ?? false) === archived
  }
  const ordered = [...rowActions({ kind: input.kind, tools: input.tools })]
    .filter(action => applies(action.operation))
    .sort((left, right) => Number(destructive(left.operation)) - Number(destructive(right.operation)))
  return ordered.flatMap((action, index) => {
    const tool = byOperation.get(action.operation)
    if (tool === undefined) return []
    const danger = destructive(action.operation)
    return [
      {
        key: `object:${action.operation}`,
        label: verbOf(tool),
        // Council r3: the page is a list of verbs, one line each: the operation's own documentation belongs in its form.
        description: '',
        keywords: readableWords(action.operation),
        action: { _tag: 'OpenTool', operation: action.operation },
        group: objectHeading(input.kind, input.object),
        // The actions page is homogeneous: its header names the object's kind, so no row repeats it.
        kind: '',
        icon: actionGlyph(action.operation),
        tone: '',
        // The verb that takes something away reads in the danger ink and sits under a hairline (council 2026-12-14).
        ...(danger ? { danger: true, ...(index > 0 ? { divided: true } : {}) } : {}),
        // No positional ⌘↵ on the page: the keys belong to the shell's bindings, not to a row's position.
        keys: [],
      } satisfies PaletteRow,
    ]
  })
}

/** What the scopes' last read answered: the scopes on offer, their rows by scope id, and the no-match fallbacks. */
export interface ScopedRows {
  readonly scopes: ReadonlyArray<PaletteScope>
  readonly rows: Record.ReadonlyRecord<string, ReadonlyArray<ScopeRow>>
  /** The rows a plugin contributes for a query nothing matched (`palette-scopes.ts`), by `rank`. */
  readonly fallbacks?: ReadonlyArray<PaletteFallback>
  /** The scopes whose read failed, by title (`ScopesRead.failures`): they offer no fallback or create row. */
  readonly failures?: Record.ReadonlyRecord<string, string>
}

const noScopes: ScopedRows = { scopes: [], rows: {} }

/** The heading one dead query carries, under which every `PaletteFallback` row sits (Raycast's `Use "…" with…`). */
/** The heading one dead query carries: past 40 characters a pasted text would wrap the list off the panel, so its middle
 * goes and both of its ends stay readable (council 2026-12-14). */
const fallbackHeading = (query: string) => `Use "${clampedQuery(query)}" with…`

/**
 * What the block is called when a scope could not be read: the query was never searched there, so the palette must not
 * promise what it could be "used with" (council r4: the `Use "q" with…` heading over a failed read read as a result).
 */
const unreadHeading = 'Not searched'

/** A fallback row's line: the first of its templates that fills with the query. */
const fallbackLabel = (fallback: PaletteFallback, query: string): string =>
  fallback.label.map(template => template.replaceAll('{query}', query)).find(line => line.trim() !== '') ?? `${fallback.plugin}:${fallback.id}`

/** A fallback's input with `{query}` filled in its strings: the page command a pick runs. */
const fallbackInput = (input: Record.ReadonlyRecord<string, Schema.Json>, query: string): Record.ReadonlyRecord<string, Schema.Json> =>
  Record.map(input, value => (typeof value === 'string' ? value.replaceAll('{query}', query) : value))

/** What a path looks like without a declared pattern: a separator, a home marker, or a dotted extension. */
const pathLike = (query: string) => /[\\/~]/u.test(query) || /\.[A-Za-z0-9]+$/u.test(query)

/** Whether a fallback names this query: every `noMatches` one does, and a `path` one only when it looks like a path. */
const fallbackNames = (fallback: PaletteFallback, query: string): boolean => {
  if (fallback.when === 'noMatches') return true
  const pattern = fallback.pattern
  if (pattern === undefined) return pathLike(query)
  try {
    return new RegExp(pattern, 'u').test(query)
  } catch {
    return false
  }
}

/**
 * The rows a dead query offers instead of nothing (council 2026-12-14, Raycast's `Use "…" with…`): what the page's plugins
 * contribute for a query nothing matched, each one a page command with the query filled in. The first row is the one Enter
 * runs.
 */
const fallbackRow = (fallback: PaletteFallback, query: string, heading: string): PaletteRow => ({
  key: `fallback:${fallback.plugin}:${fallback.id}`,
  label: fallbackLabel(fallback, query),
  description: '',
  keywords: fallback.keywords ?? '',
  action: { _tag: 'Page', name: fallback.command.replace(/^page\./u, ''), input: fallbackInput(fallback.input, query) },
  group: heading,
  // A fallback is a command: the plate takes the tint of what it acts on, and the word stays the noun every command has.
  kind: 'Command',
  icon: fallback.icon ?? '',
  tone: fallback.tone ?? '',
  fallback: true,
})

/** Everything's tab, and the commands-only one a typed `>` opens; any other tab is a scope's id. */
export const everything = ''
export const commandsOnly = '>'

/**
 * The palette's rows and keyboard order, as Linear's command menu orders them: the commands about the focused thread
 * first, then (at rest) each scope's recent rows (Recent threads, DSH's ⌘K) and the other actions; for a query the
 * actions fuzzy-ranked, every exposed operation it names, then the first rows each scope found. A scope's tab lists that
 * scope's rows alone; `>` lists the commands alone.
 */
export class PaletteRows {
  static readonly rows = (input: {
    readonly query: string
    readonly context: PaletteContext
    readonly tools?: ReadonlyArray<PaletteTool>
    /** The shell actions (`shell-actions.ts`), once their chunk is here. */
    readonly actions?: ReadonlyArray<ShellAction>
    /** The answers of the commands' row queries read at this open, by action name. */
    readonly queried?: Record.ReadonlyRecord<string, Schema.Json>
    /** The scopes' rows for this query (`palette-scopes.ts`). */
    readonly scoped?: ScopedRows
    /** The tab: `everything`, `commandsOnly` or a scope's id. */
    readonly scope?: string
    /** The focused row's actions (`objectRows`), when the palette opened on one. */
    readonly object?: ReadonlyArray<PaletteRow>
    /** The command row's own actions (`PaletteRow.actions`), when its actions page is open. */
    readonly rowActions?: ReadonlyArray<PaletteRowAction>
    /** The pin the open actions page offers for the row it was opened from (`pinAction`). */
    readonly pinAction?: PaletteRowAction
    /** A read is in flight: no fallback block yet (its rows are drawn after the read settles). */
    readonly loading?: boolean
    /** What a scope's create made at this open (`PaletteAction.Capture`): its rows confirm and open each item. */
    readonly captured?: { readonly scope: string; readonly items: ReadonlyArray<Schema.Json> }
  }): ReadonlyArray<PaletteRow> => {
    const query = input.query.trim()
    const tab = input.scope ?? everything
    const scoped = input.scoped ?? noScopes
    const listed = (scope: PaletteScope, few: number) => {
      const rows = (scoped.rows[scope.id] ?? []).slice(0, few)
      // At rest every scope's rows share one Recent section; a typed query is one flat list, and the group only breaks ties.
      return scopeRows(scope, rows, query === '' ? groups.recent : scope.title)
    }
    // A way to create waits for every answer: until then a row still on its way may be the one that was typed.
    const createsOf = (scope: PaletteScope, listed: Parameters<typeof createRows>[0]['listed']) =>
      input.loading === true ? [] : createRows({ scope, query, group: scope.title, listed })
    const chosen = scoped.scopes.find(scope => scope.id === tab)
    // A scope's tab lists its rows, then the row that creates from what is typed when no row answers it exactly.
    if (chosen !== undefined) return [...listed(chosen, Number.POSITIVE_INFINITY), ...createsOf(chosen, scoped.rows[chosen.id] ?? [])]
    if (tab.startsWith('capture:')) {
      const scope = scoped.scopes.find(scope => capturePage(scope.id) === tab)
      return scope === undefined ? [] : columnRows(scope, query)
    }
    const actionsOf = (page?: string) =>
      rankRows(actionRows({ actions: input.actions ?? [], query: { ...input.context, query: input.query }, queried: input.queried ?? {}, page }), query)
    const object = input.object ?? []
    const pinRow = rowActionRows(input.pinAction === undefined ? [] : [input.pinAction])
    if (tab === objectPage) {
      // Under the reversible verbs, above the one that takes something away.
      const reversible = object.filter(row => row.danger !== true)
      return fuzzyRank([...reversible, ...pinRow, ...object.filter(row => row.danger === true)], query, row => `${row.label} ${row.keywords}`)
    }
    if (tab === rowActionsPage) return fuzzyRank([...rowActionRows(input.rowActions ?? []), ...pinRow], query, row => `${row.label} ${row.keywords}`)
    if (tab.startsWith('page:')) return actionsOf(tab)
    // ⌘K on a row: its curated actions (eight at most) lead Everything, as This thread leads, the query ranking them too.
    const leading = query === '' ? object : fuzzyRank(object, query, row => `${row.label} ${row.keywords}`)
    // A query earns a contextual row by its words, not by letters scattered over its label (owner round 28: "settings"
    // spelled across "this thread into its … integrate … ship" put Land first), and `rankRows` leads it only on a tie.
    const actions = actionsOf().filter(row => row.group !== groups.context || query === '' || wordsStart(query, `${row.label} ${row.keywords}`))
    // Operation forms live under `>` alone (owner round 28 #14): most operations ask for fields no picker fills, so
    // Everything, like Raycast's root search and Linear's menu, lists only commands that run with what is on screen, and
    // one row that opens the operations a query names, as VS Code's Quick Open keeps commands behind `>`.
    const tools = query === '' ? [] : rankTools(toolRows(input.tools ?? []), query, input.context.threadId !== '')
    if (tab === commandsOnly) return [...actions, ...tools]
    // A pasted id, or a link that carries one, names a row: it leads, once, as Linear's ⌘K jumps to a pasted issue; the
    // other tabs' rows that open the same target (the Messages hit of that thread) step aside.
    const linked = new Set([query, ...(URL.parse(query)?.searchParams.values() ?? [])])
    const namer = query === '' ? undefined : scoped.scopes.find(scope => (scoped.rows[scope.id] ?? []).some(row => linked.has(row.target)))
    const named = namer === undefined ? undefined : (scoped.rows[namer.id] ?? []).find(row => linked.has(row.target))
    if (namer !== undefined && named !== undefined) {
      const rest = scoped.scopes.flatMap(scope =>
        scopeRows(scope, (scoped.rows[scope.id] ?? []).filter(row => row.target !== named.target).slice(0, everythingPerScope), scope.title),
      )
      return [...scopeRows(namer, [named], namer.title), ...leading, ...actions, ...tools, ...rest]
    }
    // One object, one row (a thread whose title and messages both match): the first scope that lists it keeps it, and the
    // later one's own tab still holds its hit.
    const taken = new Set<string>()
    const scopes = scoped.scopes
      .flatMap(scope => listed(scope, everythingPerScope))
      .filter(row => {
        if (row.object === undefined) return true
        const key = `${row.object.kind}:${row.object.id}`
        if (taken.has(key)) return false
        taken.add(key)
        return true
      })
    const capturedScope = input.captured === undefined ? undefined : scoped.scopes.find(scope => scope.id === input.captured?.scope)
    const capturedRows = capturedScope === undefined || input.captured === undefined ? [] : madeRows(capturedScope, input.captured.items)
    if (query !== '') {
      // Every scope that can create from the typed text, when nothing already answers it: one generic way out of a query
      // no row names, declared by the owning plugin (a backlog item from a title).
      const known = [...actions, ...tools, ...scoped.scopes.flatMap(scope => scoped.rows[scope.id] ?? [])]
      const creates = scoped.scopes.flatMap(scope => createsOf(scope, known))
      const matched = [...leading, ...actions, ...scopes, ...operationsRow(query, tools.length)]
      // A dead query offers what could be made or looked for instead (`PaletteFallback`), never a bare sentence; the
      // scopes' own ways in and create rows join that block, under its one heading, as the plugins that declare them.
      // Nothing is offered for a query whose scopes are still being read: the palette shows its skeletons, never a
      // fallback that may be about to be replaced by a real hit (council r3: one deterministic set of rows).
      if (matched.length === 0 && input.loading === true) return []
      if (matched.length === 0) {
        // A scope whose read failed is left out: its rows are unknown, so the palette offers neither its create nor a
        // scope's way in, and the block's heading stops promising what the typed text could be used with (council r4).
        const failed = new Set(Object.keys(scoped.failures ?? {}))
        const offered = scoped.scopes.filter(scope => !failed.has(scope.title))
        const heading = failed.size === 0 ? fallbackHeading(query) : unreadHeading
        const ways = [
          ...captureActions(offered, query),
          ...creates.filter(row => {
            const action = row.action
            return action._tag === 'Capture' && offered.some(scope => scope.id === action.scope)
          }),
        ].map(row => ({ ...row, group: heading, fallback: true }))
        const ranked = [
          ...(scoped.fallbacks ?? [])
            // A row that acts inside a thread waits for one, as its scope does: no fallback to a surface not on offer.
            .filter(fallback => fallbackNames(fallback, query) && (fallback.needsThread !== true || input.context.threadId !== ''))
            .map(fallback => ({ rank: fallback.rank, row: fallbackRow(fallback, query, heading) })),
          ...ways.map(row => ({ rank: 20, row })),
        ].sort((left, right) => left.rank - right.rank)
        return ranked.map(entry => entry.row)
      }
      // One flat ranked list across the commands and the scopes' rows (council 2026-12-14): a thread title that starts the
      // typed word outranks a command that only holds it inside another one. A scope row the plugin matched in its own
      // index (a message body) keeps a place under every row the query names in its face, and the create rows stay last.
      const rankedRows = orderRanked([...ranked([...leading, ...actions, ...operationsRow(query, tools.length)], query), ...ranked(scopes, query, scopes)])
      return [...rankedRows, ...captureActions(scoped.scopes, query), ...creates]
    }
    const context = actions.filter(row => row.group === groups.context)
    const pinned = pinnedRows({ context: input.context, tools: input.tools ?? [], actions: input.actions ?? [], queried: input.queried ?? {}, scoped })
    // A pinned row is listed once, in the Pinned section.
    const pinnedKeys = new Set(pinned.map(row => row.pin))
    const others = [...scopes, ...context, ...actions.filter(row => row.group !== groups.context), ...captureActions(scoped.scopes, query)]
    // A row's curated actions lead Everything (⌘K on a focused row), then the pins, the scopes' recent rows and every verb.
    return [...capturedRows, ...leading, ...pinned, ...others.filter(row => row.pin === undefined || !pinnedKeys.has(row.pin))]
  }

  static readonly objectRows = objectRows

  /** The key of the actions page's pin row. */
  static readonly pinActionKey = 'row-action:palette.pin'

  /** A row's Pin or Unpin on its actions page: the same command its pin button stands for. */
  static readonly pinAction = (pin: SearchPin, pinned: boolean): PaletteRowAction => ({
    key: 'palette.pin',
    label: pinned ? 'Unpin' : 'Pin to the top',
    icon: 'pin',
    command: { id: 'page.palette.pin', input: { ...pin, pinned: !pinned } },
  })

  static readonly objectHeading = objectHeading

  /** The key the next arrow press lands on, wrapping; empty when nothing is listed. */
  static readonly nextKey = (rows: ReadonlyArray<PaletteRow>, active: string, delta: number): string => {
    if (rows.length === 0) return ''
    const current = rows.findIndex(row => row.key === active)
    const index = current === -1 ? (delta > 0 ? 0 : rows.length - 1) : (current + delta + rows.length) % rows.length
    return rows[index]?.key ?? ''
  }
}
