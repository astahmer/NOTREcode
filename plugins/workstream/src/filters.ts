import { Schema } from 'effect'

/**
 * What narrows the board, as operation input so every channel gets the same filters (owner 2026-12-08): the CLI's
 * generated flags, the TUI's typed `/` filter, the Work panel and an agent all set these fields, and the board answers
 * the same rows for the same values. `parse` reads the TUI's one-line spelling of them.
 */

/** The stages in pipeline order: an item is queued, then in progress, built, landed; an ask can also close. */
const stages = ['queued', 'in-progress', 'built', 'landed', 'closed'] as const
type Stage = (typeof stages)[number]

/** The stage words as a membership check, so reading a typed filter needs no assertion. */
const knownStages: ReadonlySet<string> = new Set(stages)

const Words = (description: string) => Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(200)).annotate({ description })

export const FilterFields = {
  stage: Schema.optionalKey(Schema.Array(Schema.Literals(stages)).annotate({ description: 'Only these stages; repeat the flag for several.' })),
  needsYou: Schema.optionalKey(Schema.Boolean.annotate({ description: 'Only the rows waiting for the person: a decision they owe.' })),
  kind: Schema.optionalKey(Schema.Literals(['item', 'ask']).annotate({ description: 'Only items, or only asks.' })),
  workstream: Schema.optionalKey(Words('Only a workstream, by id or title.')),
  plan: Schema.optionalKey(Words('Only a plan, by id or title.')),
  project: Schema.optionalKey(Words('Only a project, by root, repository name (`NOTREcode`, `owner/NOTREcode`), directory name or path suffix.')),
  query: Schema.optionalKey(Words('Only rows whose title, id, path, workstream or plan names this text.')),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)).annotate({ description: 'The most rows to answer, after the filters.' })),
}

export const BoardFilter = Schema.Struct(FilterFields)
export type BoardFilter = typeof BoardFilter.Type

/** The row fields a filter reads: every projection of the board (an item, an ask, a card row) is filterable as is. */
interface Filterable {
  readonly id: string
  readonly kind: 'item' | 'ask'
  readonly text: string
  readonly stage: Stage
  readonly project: string
  readonly path: string
  readonly workstream: { readonly id: string; readonly title: string } | null
  readonly plan: { readonly id: string; readonly title: string } | null
  readonly attention: { readonly action: string } | null
}

const lower = (value: string) => value.toLowerCase()

/** The last part of a path or of `owner/name`; undefined when it has none. */
const lastPart = (path: string) =>
  path
    .split(/[/\\]/u)
    .filter(part => part !== '')
    .at(-1)

/** A node filter matches the id exactly or the title as a case-insensitive substring. */
const namesNode = (node: Filterable['workstream'], wanted: string) => node !== null && (node.id === wanted || lower(node.title).includes(lower(wanted)))

/**
 * Whether a thread linked to `nodes` (`<project>:<id>`) works on the row: linked to the row itself, or to the plan or
 * workstream it is part of. The server's `threadId` and the panel's thread filter both ask this, so they keep the same rows.
 */
const worksOn = (nodes: ReadonlySet<string>, row: Pick<Filterable, 'id' | 'project' | 'plan' | 'workstream'>) =>
  [row.id, row.plan?.id, row.workstream?.id].some(id => id !== undefined && nodes.has(`${row.project}:${id}`))

/** A project filter matches the root exactly, its directory name, or any path suffix (`/dev/notrecode`). */
const namesProject = (root: string, wanted: string) => {
  if (root === wanted) return true
  return lower(lastPart(root) ?? '') === lower(wanted) || lower(root).endsWith(`/${lower(wanted.replace(/^[/\\]+/u, ''))}`)
}

interface NamedProject {
  readonly root: string
  readonly name: string
  readonly repository: string | null
}

/**
 * What each project is called: its repository's name, the way people know it, else its folder's. Two projects of one name
 * (a clone beside the original) add their folder, so a person can tell them apart.
 */
const nameProjects = (projects: ReadonlyArray<Pick<NamedProject, 'root' | 'repository'>>): ReadonlyArray<NamedProject> => {
  const folderOf = (root: string) => lastPart(root) ?? root
  const short = projects.map(({ root, repository }) => ({ root, repository, name: lastPart(repository ?? '') ?? folderOf(root) }))
  const twice = (name: string) => short.filter(each => each.name === name).length > 1
  return short.map(each => (twice(each.name) && each.name !== folderOf(each.root) ? { ...each, name: `${each.name} (${folderOf(each.root)})` } : each))
}

/** The filter with a project given by the name people read (`NOTREcode`, `owner/NOTREcode`) turned into its root. */
const byRoot = (filter: BoardFilter, projects: ReadonlyArray<NamedProject>): BoardFilter => {
  const wanted = filter.project
  if (wanted === undefined) return filter
  const named = projects.find(each => lower(each.name) === lower(wanted) || lower(each.repository ?? '') === lower(wanted))
  return named === undefined ? filter : { ...filter, project: named.root }
}

const namesText = (row: Filterable, wanted: string) => {
  const haystack = [row.text, row.id, row.path, row.workstream?.title ?? '', row.plan?.title ?? ''].join('\n').toLowerCase()
  return haystack.includes(wanted.toLowerCase())
}

const matches = (row: Filterable, filter: BoardFilter) => {
  if (filter.stage !== undefined && !filter.stage.includes(row.stage)) return false
  if (filter.needsYou === true && row.attention === null) return false
  if (filter.needsYou === false && row.attention !== null) return false
  if (filter.kind !== undefined && row.kind !== filter.kind) return false
  if (filter.workstream !== undefined && !namesNode(row.workstream, filter.workstream)) return false
  if (filter.plan !== undefined && !namesNode(row.plan, filter.plan)) return false
  if (filter.project !== undefined && !namesProject(row.project, filter.project)) return false
  if (filter.query !== undefined && !namesText(row, filter.query)) return false
  return true
}

/** The rows the filter keeps, in the order the board answered them, cut to the limit after filtering. */
const apply = <Row extends Filterable>(rows: ReadonlyArray<Row>, filter: BoardFilter): ReadonlyArray<Row> => {
  const kept = rows.filter(row => matches(row, filter))
  return filter.limit === undefined ? kept : kept.slice(0, filter.limit)
}

const tokens = /^(stage|kind|workstream|ws|plan|project|query|limit):(.*)$/u

/**
 * The TUI's typed filter, read into the same input: `stage:built,landed needs-you kind:ask the palette limit:20`, where
 * every bare word is the text query. A token this does not know is text too, so a stray word narrows rather than fails.
 */
const parse = (query: string): BoardFilter => {
  const text: Array<string> = []
  const filter: { -readonly [K in keyof BoardFilter]: BoardFilter[K] } = {}
  for (const word of query.split(/\s+/u).filter(each => each.length > 0)) {
    if (word === 'needs-you' || word === 'needsYou') {
      filter.needsYou = true
      continue
    }
    const match = tokens.exec(word)
    if (match === null) {
      text.push(word)
      continue
    }
    const key = match[1] ?? ''
    const value = match[2] ?? ''
    if (key === 'stage') {
      const picked = value.split(',').filter((each): each is Stage => knownStages.has(each))
      if (picked.length > 0) filter.stage = picked
      continue
    }
    if (key === 'limit') {
      const limit = Number(value)
      if (Number.isSafeInteger(limit) && limit >= 1) filter.limit = limit
      continue
    }
    if (value.length === 0) continue
    if (key === 'kind') {
      if (value === 'item' || value === 'ask') filter.kind = value
      continue
    }
    if (key === 'project') filter.project = value
    else if (key === 'plan') filter.plan = value
    else filter.workstream = value
  }
  if (text.length > 0) filter.query = text.join(' ')
  return filter
}

export const WorkstreamFilters = { stages, BoardFilter, apply, parse, worksOn, nameProjects, byRoot }
