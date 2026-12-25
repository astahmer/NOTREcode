import type { Proposal } from '@notrecode/outside-sync/contracts'
import { captureProcess, captureProcessTail } from '@notrecode/kernel/bounded-output'
import { Array, Effect, FileSystem, Path } from 'effect'
import { WorkstreamFailure } from './contracts.ts'
import type { WorkstreamSyncState } from './sync-state.ts'

/**
 * Tracker edits to a repository-owned field, written back into the work file as proposals (plans/work/workstream-backends.md
 * B6): one front-matter block per file, one value per proposal, never an overwrite of the field itself. Everything one
 * window brings lands in ONE `notre-sync` revision, so a busy tracker never commits a hundred times, and a repeat of the
 * same tracker version writes the same lines.
 */

/** What one intake window wrote, or that it wrote nothing. */
interface IntakeOutcome {
  readonly files: ReadonlyArray<string>
  readonly revision: string | null
  readonly amended: boolean
}

const nothingWritten: IntakeOutcome = { files: [], revision: null, amended: false }

/** Who wrote the intake revision: the sync bot, never a person's identity. */
const syncAuthor = { name: 'notre-sync', email: 'sync@notrecode.local' } as const

/** The default debounce window: one intake revision per ten minutes. */
const defaultIntakeWindowMillis = 10 * 60 * 1000

const blockStart = /^proposals:\s*$/u
const blockLine = /^\s{2,}\S/u

/** The proposal as one legible front-matter line: who proposed it, the field, and the value it would take. */
const proposalLine = (proposal: Proposal) =>
  `  ${proposal.remoteId} ${proposal.field} ${JSON.stringify(proposal.to)} (from ${JSON.stringify(proposal.from)}, ${proposal.remoteVersion})`

/** The whole block, sorted so the same set of proposals always writes the same text. */
const proposalsBlock = (proposals: ReadonlyArray<Proposal>) =>
  Array.isReadonlyArrayEmpty(proposals) ? '' : ['proposals:', ...proposals.map(proposalLine).toSorted()].join('\n')

/** `text` with its `proposals:` block replaced (or the block added), every other line untouched. */
const withProposals = (input: { readonly text: string; readonly proposals: ReadonlyArray<Proposal> }): string => {
  const lines = input.text.split('\n')
  if (lines[0]?.trim() !== '---') return input.text
  const end = lines.findIndex((line, index) => index > 0 && line.trim() === '---')
  if (end === -1) return input.text
  const kept: Array<string> = []
  for (let index = 0; index < lines.length; index += 1) {
    if (index > 0 && index < end && blockStart.test(lines[index] ?? '')) {
      for (let next = index + 1; next < end && blockLine.test(lines[next] ?? ''); next += 1) index = next
      continue
    }
    kept.push(lines[index] ?? '')
  }
  const block = proposalsBlock(input.proposals)
  if (block === '') return kept.join('\n')
  const insertAt = kept.findIndex((line, index) => index > 0 && line.trim() === '---')
  kept.splice(insertAt, 0, ...block.split('\n'))
  return kept.join('\n')
}

const maxOutputBytes = 4 * 1024 * 1024

const jj = (input: {
  readonly root: string
  readonly args: ReadonlyArray<string>
  /** Reads the end of a long answer instead of refusing it. */
  readonly capture?: typeof captureProcessTail
}) =>
  (input.capture ?? captureProcess)({
    command: 'jj',
    args: ['--no-pager', '--color=never', ...input.args],
    cwd: input.root,
    timeout: '2 minutes',
    maxBytes: maxOutputBytes,
    // A read saves the working copy first, so every call but one with `--ignore-working-copy` writes the repository.
    writes: !input.args.includes('--ignore-working-copy'),
  }).pipe(
    Effect.mapError(error =>
      error._tag === 'OutputCut'
        ? new WorkstreamFailure({ message: error.message, hint: 'Run the same jj command in a terminal to see what it prints, then run the intake again.' })
        : new WorkstreamFailure({ message: `jj could not run: ${error.message}`, hint: 'Install jj, or run the intake where the repository is checked out.' }),
    ),
    Effect.flatMap(ran => {
      if (ran.timedOut)
        return Effect.fail(
          new WorkstreamFailure({
            message: 'jj did not finish within 2 minutes',
            hint: 'Another command may hold the repository. Wait until it ends (`jj op log` shows it), then run the intake again.',
          }),
        )
      return ran.exitCode === 0
        ? Effect.succeed(ran.stdout)
        : Effect.fail(
            new WorkstreamFailure({
              message: `jj ${input.args[0] ?? ''} failed: ${ran.stderr.trim().split('\n')[0] ?? ''}`,
              hint: 'Check that the repository is a clean jj workspace and that nothing else is committing in it, then run the intake again.',
            }),
          )
    }),
  )

/** The direct parent as `notre-sync` wrote it: its email and when, as jj's own epoch seconds. */
const syncParentOf = (root: string) =>
  jj({
    root,
    args: ['log', '-n', '1', '--no-graph', '--ignore-working-copy', '-r', '@-', '-T', 'author.email() ++ " " ++ author.timestamp().format("%s")'],
  }).pipe(
    Effect.map(text => {
      const [email, at] = text.trim().split(' ')
      const seconds = Number(at)
      return Number.isFinite(seconds) ? { email: email ?? '', seconds } : undefined
    }),
    Effect.orElseSucceed(() => undefined),
  )

/** One changed file is enough, so a list too long to read in full counts too. */
const dirty = (root: string) => jj({ root, args: ['diff', '--name-only'], capture: captureProcessTail }).pipe(Effect.map(text => text.trim() !== ''))

const commitMessage = (proposals: ReadonlyArray<Proposal>) =>
  `docs(work): ${proposals.length} tracker proposal${proposals.length === 1 ? '' : 's'} for a person to review

The tracker edited a field the repository owns (a title, a checklist or a status). It is proposed here, never written
over the work file: accept the value by editing the file, or reject it with \`notre workstream proposals --reject\`.

Changelog: none`

/**
 * One intake window: every open proposal of every selected binding is written into its work file, in ONE `notre-sync`
 * revision. A window that is still open (the newest intake commit is younger than `windowMillis`) amends that commit
 * instead of adding a second one, and a repository with other uncommitted changes is refused rather than committed.
 */
const intakeProposals = (input: {
  readonly root: string
  readonly states: ReadonlyArray<{ readonly backend: string; readonly state: Pick<WorkstreamSyncState, 'proposals'> }>
  readonly now: number
  readonly windowMillis?: number | undefined
  readonly paths: (localId: string) => string | undefined
}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const waiting = yield* Effect.forEach(input.states, entry =>
      Effect.map(entry.state.proposals, proposals =>
        proposals.filter(proposal => proposal.state === 'open').map(proposal => ({ backend: entry.backend, proposal })),
      ),
    )
    const byFile = new Map<string, Array<Proposal>>()
    for (const entry of waiting.flat()) {
      const file = input.paths(entry.proposal.localId)
      if (file === undefined) continue
      byFile.set(file, [...(byFile.get(file) ?? []), entry.proposal])
    }
    if (byFile.size === 0) return nothingWritten
    if (yield* dirty(input.root))
      return yield* new WorkstreamFailure({
        message: 'the intake needs a clean workspace: the working copy has changes of its own',
        hint: `Commit or shelve them first (\`jj status\` lists them); the intake writes one \`${syncAuthor.name}\` revision of its own.`,
      })
    const changed: Array<string> = []
    for (const [file, proposals] of [...byFile].toSorted(([left], [right]) => (left < right ? -1 : 1))) {
      const absolute = path.join(input.root, file)
      const text = yield* fs.readFileString(absolute)
      const next = withProposals({ text, proposals })
      if (next === text) continue
      yield* fs.writeFileString(absolute, next)
      changed.push(file)
    }
    if (Array.isReadonlyArrayEmpty(changed)) return nothingWritten
    const windowMillis = input.windowMillis ?? defaultIntakeWindowMillis
    const parent = yield* syncParentOf(input.root)
    const insideWindow = parent !== undefined && parent.email === syncAuthor.email && input.now / 1000 - parent.seconds <= windowMillis / 1000
    const message = commitMessage(waiting.flat().map(entry => entry.proposal))
    const asSyncBot = ['--config', `user.name=${syncAuthor.name}`, '--config', `user.email=${syncAuthor.email}`]
    // The working copy's author was fixed when it was created: a commit created from it keeps that identity, so the
    // intake author is applied to the revision first. A squash into an open window leaves that revision's author alone.
    if (!insideWindow) yield* jj({ root: input.root, args: [...asSyncBot, 'metaedit', '--update-author', '-r', '@'] })
    yield* jj({ root: input.root, args: insideWindow ? ['squash', '--into', '@-', '-m', message] : [...asSyncBot, 'commit', '-m', message] })
    const tip = yield* jj({ root: input.root, args: ['log', '-n', '1', '--no-graph', '--ignore-working-copy', '-r', '@-', '-T', 'commit_id'] })

    return { files: changed, revision: tip.trim() === '' ? null : tip.trim(), amended: insideWindow }
  }).pipe(
    Effect.mapError(error => (error instanceof WorkstreamFailure ? error : new WorkstreamFailure({ message: String(error), hint: 'Run the intake again.' }))),
  )

/** The intake writer (B6): the block's text for a set of proposals, and the one revision a window writes. */
export const Intake = { intakeProposals, withProposals, proposalsBlock, proposalLine, defaultIntakeWindowMillis, syncAuthor }
