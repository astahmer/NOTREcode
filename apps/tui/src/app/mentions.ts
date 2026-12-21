import { type Mention, Mentions } from '@notrecode/runtime-contracts/mention-tokens'
import { rankByLabel } from './fuzzy.ts'
import type { Command, Field, Model } from './model.ts'

/** A row of the composer's `@` menu: a file in the thread's workspace, another thread, a backlog item or an agent. */
export interface MentionRow {
  readonly key: string
  readonly kind: Mention['kind']
  /** What the row draws: the path, the title, the agent id. */
  readonly label: string
  /** The row's second half: the file's directory, or what the thread or the agent is. */
  readonly detail: string
  /** What the inserted token points at. */
  readonly target: string
}

/** Rows per kind: a menu, not a listing. `fs.mentions` ranks the paths itself. */
const perKind = 6

/** The kinds the terminal lists; a typed token of any other kind still reaches its plugin. */
const kinds = ['file', 'thread', 'agent', 'backlog'] as const
type ListedKind = (typeof kinds)[number]

/** The kind a typed prefix names, so `@b:` or `@backlog:` lists backlog items and nothing else. */
const typedKind = (query: string): ListedKind | null => {
  const named = /^(file|thread|agent|backlog|b):/u.exec(query)?.[1]
  if (named === undefined) return null
  return kinds.find(kind => kind === (named === 'b' ? 'backlog' : named)) ?? null
}

/**
 * What follows the `@` of the word the caret is in, or null when the caret is in no mention: the menu belongs to the
 * word being typed wherever it stands, so a mention typed mid-draft completes and one the caret left closes (Codex reads
 * the token under the cursor the same way).
 */
const queryAt = (field: Field): string | null => Mentions.queryOf(field.text.slice(0, field.caret))

/** The rest of the mention word after the caret, which the picked token replaces with the part before it. */
const wordAfter = (text: string): string => /^[^\s)\]},;'"]*/u.exec(text)?.[0] ?? ''

/** The directory a path sits in, for the row's second line; the workspace root when it sits at the top. */
const directoryOf = (file: string) => (file.includes('/') ? file.slice(0, file.lastIndexOf('/')) : 'workspace root')

/**
 * The rows for what follows the `@`: a bare `@` offers files, then the other threads, then the agents, then backlog
 * items, and a typed `file:` (or `thread:`, `agent:`, `b:`) narrows the list to that kind. The loaded paths and items
 * count only for the query they were read for, so a slow read never answers for what the person is typing now. Every
 * kind's rows stay: the menu scrolls and never cuts the last kind.
 */
const rows = (model: Model): ReadonlyArray<MentionRow> => {
  const query = queryAt(model.composer)
  if (query === null) return []
  const kind = typedKind(query)
  const typed = Mentions.targetOf(query).trim()
  const fileRows: ReadonlyArray<MentionRow> =
    (kind === null || kind === 'file') && model.mentions.query === typed
      ? model.mentions.files.slice(0, perKind).map(file => ({
          key: `mention:file:${file}`,
          kind: 'file',
          label: file,
          detail: directoryOf(file),
          target: file,
        }))
      : []
  const threadRows: ReadonlyArray<MentionRow> =
    kind === null || kind === 'thread'
      ? rankByLabel(
          model.threads.filter(thread => thread.id !== model.selected),
          typed,
          thread => thread.title,
          thread => `${thread.title} ${thread.id}`,
        )
          .slice(0, perKind)
          .map(thread => ({ key: `mention:thread:${thread.id}`, kind: 'thread', label: thread.title, detail: 'thread', target: thread.id }))
      : []
  const agentRows: ReadonlyArray<MentionRow> =
    kind === null || kind === 'agent'
      ? rankByLabel(
          model.agents,
          typed,
          agent => agent.id,
          agent => `${agent.id} ${agent.description}`,
        )
          .slice(0, perKind)
          .map(agent => ({
            key: `mention:agent:${agent.id}`,
            kind: 'agent',
            label: agent.id,
            detail: agent.description === '' ? 'agent' : agent.description,
            target: agent.id,
          }))
      : []
  const backlogRows: ReadonlyArray<MentionRow> =
    (kind === null || kind === 'backlog') && model.mentions.query === typed
      ? model.mentions.backlog.slice(0, perKind).map(item => ({
          key: `mention:backlog:${item.id}`,
          kind: 'backlog',
          label: item.title,
          detail: `b:${item.id} · ${item.status}`,
          target: item.id,
        }))
      : []
  // A typed `@skill:` token still reaches its plugin; only the kinds the terminal lists draw rows here.
  const byKind = { file: fileRows, thread: threadRows, agent: agentRows, backlog: backlogRows } satisfies Readonly<
    Record<ListedKind, ReadonlyArray<MentionRow>>
  >
  return kind === null ? [...fileRows, ...threadRows, ...agentRows, ...backlogRows] : byKind[kind]
}

/** Whether the menu shows: the composer holds a mention being typed, it has focus, nothing covers it, Esc has not hidden it. */
const isOpen = (model: Model) => model.overlay._tag === 'None' && model.focus === 'composer' && !model.mentions.dismissed && queryAt(model.composer) !== null

/**
 * The composer with the mention at the caret replaced by the picked row's token: the text after the word stays, one space
 * separates them, and the caret lands after that space.
 */
const insert = (model: Model, row: MentionRow): Field => {
  const text = model.composer.text
  const caret = model.composer.caret
  const after = text.slice(caret + wordAfter(text.slice(caret)).length)
  const head = Mentions.replace({ text: text.slice(0, caret), mention: { kind: row.kind, target: row.target }, tail: ' ' })
  const rest = after.startsWith(' ') ? after.slice(1) : after
  return { text: `${head}${rest}`, caret: head.length }
}

/**
 * The read the rows need: the workspace paths and backlog items for what is being typed. Threads and agents are already
 * in the model, so a typed `@thread:` or `@agent:` asks for nothing, and no read runs twice for the same query.
 */
const ask = (model: Model): Command | undefined => {
  const query = queryAt(model.composer)
  if (query === null) return undefined
  const kind = typedKind(query)
  if (kind !== null && kind !== 'file' && kind !== 'backlog') return undefined
  const typed = Mentions.targetOf(query).trim()
  return typed === model.mentions.query ? undefined : { _tag: 'LoadMentions', thread: model.selected, query: typed }
}

/** The composer's `@` menu: its rows, whether it shows, what it inserts, and the read it asks for. */
export class MentionsMenu {
  static readonly rows = rows
  static readonly isOpen = isOpen
  static readonly insert = insert
  static readonly ask = ask
  static readonly queryAt = queryAt
}
