import { type WorkFile, type WorkId, WorkstreamMarkdown } from './markdown.ts'
import { WorkstreamTrailers } from './trailers.ts'

/**
 * The rules every work file and every revision naming items must pass (owner follow-up 2026-12-07): one pure function,
 * so `node --run plans:check`, the `workstream.check` operation and the lander report the same issues in the same order.
 */

type CheckRule =
  | 'malformed'
  | 'ids-without-header'
  | 'duplicate-id'
  | 'dangling-workstream'
  | 'dangling-phase'
  | 'phase-in-another-workstream'
  | 'bad-link'
  | 'unknown-id'
  | 'missing-changelog'
  | 'landed-not-on-trunk'

interface CheckIssue {
  readonly rule: CheckRule
  /** `warning` is reported without failing: a revision with no `Changelog:` line (WH29, warn first). */
  readonly severity: 'error' | 'warning'
  /** The file, or `revision <commit>` for a description. */
  readonly path: string
  readonly line: number
  readonly message: string
}

const compare = (left: CheckIssue, right: CheckIssue) => {
  if (left.path !== right.path) return left.path < right.path ? -1 : 1
  if (left.line !== right.line) return left.line - right.line
  if (left.rule !== right.rule) return left.rule < right.rule ? -1 : 1
  return left.message < right.message ? -1 : left.message > right.message ? 1 : 0
}

/**
 * A link is worth keeping only when it names the tracker's immutable id: a number and a title move, an id does not
 * (owner, 2026-12-12). A plan is an issue whose body carries the task list, and one issue belongs to one plan; a phase's
 * number names a milestone, so a phase and a plan may share a number without colliding.
 */
const linkIssues = (files: ReadonlyArray<WorkFile>): ReadonlyArray<CheckIssue> => {
  const issues: Array<CheckIssue> = []
  const linkedBy = new Map<string, Array<{ readonly path: string }>>()
  const shared = (tracker: string, name: string, path: string) => {
    const key = `${tracker} ${name}`
    linkedBy.set(key, [...(linkedBy.get(key) ?? []), { path }])
  }
  const noId = (tracker: string, name: string, path: string) =>
    issues.push({
      rule: 'bad-link',
      severity: 'error',
      path,
      line: 1,
      message: `the ${tracker} link ${name} has no id: add the tracker's immutable id, so the link follows the work through a rename or a move`,
    })
  for (const file of files) {
    const links = file.links
    if (links === null) continue
    if (links.github !== undefined) {
      const name = `${links.github.repo}#${String(links.github.number)}`
      if (links.github.id === null) noId('github', name, file.path)
      if (file.kind === 'plan') shared('github', name, file.path)
    }
    if (links.linear !== undefined) {
      const name = `${links.linear.team}/${links.linear.issue}`
      if (links.linear.id === null) noId('linear', name, file.path)
      if (file.kind === 'plan') shared('linear', name, file.path)
    }
  }
  for (const [key, places] of linkedBy)
    if (places.length > 1)
      for (const place of places)
        issues.push({
          rule: 'bad-link',
          severity: 'error',
          path: place.path,
          line: 1,
          message: `${key} is linked by ${String(places.length)} plans: one issue belongs to one plan, so remove the others`,
        })
  return issues
}

const run = (input: {
  readonly files: ReadonlyArray<{ readonly path: string; readonly text: string }>
  readonly revisions?: ReadonlyArray<{ readonly commit: string; readonly description: string }>
  /** The revs jj proved ancestors of trunk; absent when the caller cannot read the change graph (a git checkout). */
  readonly proven?: ReadonlySet<string>
}): ReadonlyArray<CheckIssue> => {
  const issues: Array<CheckIssue> = []
  const files: Array<WorkFile> = []
  for (const each of input.files) {
    const read = WorkstreamMarkdown.read(each)
    const [unread, ...more] = WorkstreamMarkdown.unreadIds(each)
    if (unread !== undefined)
      issues.push({
        rule: 'ids-without-header',
        severity: 'error',
        path: each.path,
        line: unread.line,
        message: `^${unread.id}${more.length === 0 ? '' : ` and ${String(more.length)} more`} cannot be linked: open the file with the front matter of a work file (\`work:\`, \`id:\`, \`workstream:\`)`,
      })
    if (read._tag === 'Work') files.push(read.file)
    if (read._tag === 'Malformed')
      for (const issue of read.issues) issues.push({ rule: 'malformed', severity: 'error', path: read.path, line: issue.line, message: issue.message })
  }
  const byId = new Map<WorkId, WorkFile>()
  const seen = new Map<WorkId, Array<{ readonly path: string; readonly line: number }>>()
  const note = (id: WorkId, at: { readonly path: string; readonly line: number }) => seen.set(id, [...(seen.get(id) ?? []), at])
  for (const file of files) {
    byId.set(file.id, file)
    note(file.id, { path: file.path, line: 1 })
    for (const item of file.items) if (item.id !== null) note(item.id, { path: file.path, line: item.line })
    for (const ask of file.asks) note(ask.id, { path: file.path, line: ask.line })
  }
  for (const [id, places] of seen)
    if (places.length > 1)
      for (const place of places)
        issues.push({
          rule: 'duplicate-id',
          severity: 'error',
          ...place,
          message: `${id} is used ${String(places.length)} times; give each node and item its own id`,
        })
  for (const file of files) {
    if (file.kind !== 'workstream' && byId.get(file.workstream)?.kind !== 'workstream')
      issues.push({
        rule: 'dangling-workstream',
        severity: 'error',
        path: file.path,
        line: 1,
        message: `workstream ${file.workstream} names no workstream file`,
      })
    for (const phase of file.phases) {
      const target = byId.get(phase)
      if (target?.kind !== 'phase')
        issues.push({ rule: 'dangling-phase', severity: 'error', path: file.path, line: 1, message: `phase ${phase} names no phase file` })
      else if (target.workstream !== file.workstream)
        issues.push({
          rule: 'phase-in-another-workstream',
          severity: 'error',
          path: file.path,
          line: 1,
          message: `phase ${phase} belongs to workstream ${target.workstream}, not ${file.workstream}`,
        })
    }
  }
  issues.push(...linkIssues(files))
  if (input.proven !== undefined)
    for (const file of files)
      for (const ask of file.asks) {
        if (ask.state !== 'landed') continue
        if (ask.revs.length === 0) {
          issues.push({
            rule: 'landed-not-on-trunk',
            severity: 'error',
            path: file.path,
            line: ask.line,
            message: `landed ask ^${ask.id} names no rev:; a landed ask proves the commit that landed it`,
          })
          continue
        }
        for (const rev of ask.revs.filter(each => !input.proven?.has(each)))
          issues.push({
            rule: 'landed-not-on-trunk',
            severity: 'error',
            path: file.path,
            line: ask.line,
            message: `landed ask ^${ask.id} names ${rev}, which is not an ancestor of trunk`,
          })
      }
  for (const revision of input.revisions ?? []) {
    const links = WorkstreamTrailers.parse(revision.description)
    // An empty description is the working copy or a revision still being written, not a landing.
    if (links.changelog._tag === 'Missing' && revision.description.trim().length > 0)
      issues.push({
        rule: 'missing-changelog',
        severity: 'warning',
        path: `revision ${revision.commit}`,
        line: 1,
        message: 'no Changelog: line; add `Changelog: <what a person can now do>` or `Changelog: none` to the description',
      })
    for (const id of [...new Set([...links.items, ...links.done, ...links.reverts])].sort())
      if (!seen.has(id))
        issues.push({
          rule: 'unknown-id',
          severity: 'error',
          path: `revision ${revision.commit}`,
          line: 1,
          message: `${id} is named by a trailer but no work file holds it`,
        })
  }
  return issues.sort(compare)
}

/** The commits a check must prove on trunk: the `rev:` of every landed ask, sorted and deduplicated. */
const landedRevs = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>): ReadonlyArray<string> =>
  [
    ...new Set(
      files.flatMap(source => {
        const read = WorkstreamMarkdown.read(source)
        return read._tag === 'Work' ? read.file.asks.filter(ask => ask.state === 'landed').flatMap(ask => ask.revs) : []
      }),
    ),
  ].sort()

export const WorkstreamCheck = { run, landedRevs }
