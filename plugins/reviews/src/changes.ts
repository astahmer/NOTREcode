import { Kernel } from '@notrecode/kernel/kernel-service'
import { type Message, messagesList } from '@notrecode/threads/contracts'
import { workspacesDiff } from '@notrecode/workspace/contracts'
import { Effect, Hash, Option, Schema } from 'effect'
import type { ChangeSet, CommandRun, DiffFile } from './contracts.ts'
import type { ThreadDiff } from './thread-diff.ts'
import { ReviewsFailure } from './contracts.ts'
import { parseGitPatch } from './diff.ts'
import { EnvelopeScopes } from './scope.ts'

const StepMeta = Schema.Struct({ runId: Schema.String })
const decodeStep = Schema.decodeUnknownOption(StepMeta)
const ShellResult = Schema.Struct({ _tag: Schema.Literal('Completed'), exitCode: Schema.Int })
const decodeShellResult = Schema.decodeUnknownOption(ShellResult)

const commandTools = new Set(['shell.run', 'processes.start'])
const readOnlyTools = new Set(['fs.read', 'fs.glob', 'fs.grep', 'workspace.root'])
const testCommand = /\b(vitest|jest|pytest|mocha|playwright|ava|tap)\b|\b(cargo|go|deno|bun|npm|pnpm|yarn|mix|dotnet|mvn|gradle)\b[^|;&]*\btest\b|\btest:/

/** The messages one run of the agent loop posted: each carries an `agent.step` part with its run id. */
const runMessages = Effect.fn('messages run')(function* (threadId: string, runId: string) {
  const kernel = yield* Kernel
  const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 500 })

  return page.messages
    .filter(message =>
      message.parts.some(
        part =>
          part._tag === 'Extension' && part.kind === 'agent.step' && Option.isSome(decodeStep(part.data).pipe(Option.filter(step => step.runId === runId))),
      ),
    )
    .toReversed()
})

/** Shell commands the run ran, with their exit codes, in order. */
const commandsOf = (messages: ReadonlyArray<Message>): ReadonlyArray<CommandRun> => {
  const results = new Map<string, unknown>()
  for (const message of messages) for (const part of message.parts) if (part._tag === 'ToolResult') results.set(part.callId, part.output)
  return messages.flatMap(message =>
    message.parts.flatMap(part => {
      if (part._tag !== 'ToolCall' || !commandTools.has(part.tool)) return []
      const command = EnvelopeScopes.fields(part.input).commands[0]
      if (command === undefined) return []
      const exit = decodeShellResult(results.get(part.callId))
      return [{ command, isTest: testCommand.test(command), exitCode: Option.isSome(exit) ? exit.value.exitCode : null }]
    }),
  )
}

/** The agent's last prose of the run: what it says it did. */
const summaryOf = (messages: ReadonlyArray<Message>) =>
  messages
    .flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])))
    .at(-1)
    ?.trim() ?? ''

/** Files the run's writing tool calls named, when no VCS diff is available. */
const touchedFiles = (messages: ReadonlyArray<Message>): ReadonlyArray<DiffFile> => {
  const paths = new Set<string>()
  for (const message of messages)
    for (const part of message.parts)
      if (part._tag === 'ToolCall' && !readOnlyTools.has(part.tool) && !commandTools.has(part.tool))
        for (const path of EnvelopeScopes.fields(part.input).paths) paths.add(path)
  return [...paths].map(path => ({ path, oldPath: null, status: 'modified', additions: 0, deletions: 0, binary: false, hunks: [] }))
}

/** The default `reviews.changes`: the JJ workspace diff when the thread has one, else the files the run's tool calls wrote. */
const defaultChanges = Effect.fn('default changes')(function* (input: { readonly threadId: string; readonly runId: string; readonly maxBytes: number }) {
  const kernel = yield* Kernel
  const hasJj = Option.isSome(yield* Effect.option(kernel.operation(workspacesDiff.id)))
  if (hasJj) {
    const diff = yield* kernel.invoke(workspacesDiff, { thread: input.threadId, maxBytes: input.maxBytes }).pipe(
      Effect.map(Option.some),
      Effect.catchTag('WorkspaceNotFound', () => Effect.succeedNone),
    )
    if (Option.isSome(diff)) {
      // A multi-repo workspace reports one patch per repository: its files are prefixed with the repository name, which
      // is also their path under the thread workspace root, so line comments and quote checks still resolve.
      const value = diff.value
      const files =
        value.repos.length > 0
          ? value.repos.flatMap(repo =>
              parseGitPatch(repo.patch).map(file => ({
                ...file,
                path: `${repo.name}/${file.path}`,
                oldPath: file.oldPath === null ? null : `${repo.name}/${file.oldPath}`,
              })),
            )
          : parseGitPatch(value.patch)
      return { source: 'jj', files, truncated: value.truncated } satisfies ChangeSet
    }
  }
  const files = touchedFiles(yield* runMessages(input.threadId, input.runId))

  return { source: files.length === 0 ? 'none' : 'tool-calls', files, truncated: false } satisfies ChangeSet
})

/** What a workspace says about a thread's change set, before the comments and Viewed marks are added to it. */
type ThreadChanges = Omit<ThreadDiff, 'threadId' | 'comments' | 'files'> & { readonly files: ReadonlyArray<DiffFile> }

const noFiles: ThreadDiff['stats'] = { files: 0, additions: 0, deletions: 0, binary: 0 }

/** Totals over a change set: file count, added and removed lines, and how many files are binary. */
const statsOf = (files: ReadonlyArray<DiffFile>): ThreadDiff['stats'] => ({
  files: files.length,
  additions: files.reduce((total, file) => total + file.additions, 0),
  deletions: files.reduce((total, file) => total + file.deletions, 0),
  binary: files.filter(file => file.binary).length,
})

/**
 * The whole change set of a thread's workspace against the base it branched from, with no run to narrow it: the files
 * grouped by path, their hunks, renames, binary markers and totals. `source: 'none'` carries what to do about it.
 */
const threadChanges = Effect.fn('thread changes')(function* (input: {
  readonly threadId: string
  readonly maxBytes: number
  readonly revision?: string | undefined
}) {
  const kernel = yield* Kernel
  const empty = { base: '', files: [], stats: noFiles, repos: [], truncated: false } as const
  if (Option.isNone(yield* Effect.option(kernel.operation(workspacesDiff.id))))
    return {
      ...empty,
      source: 'none',
      note: 'workspace is not loaded: a thread needs its own workspace, so its changes cannot be read.',
    } satisfies ThreadChanges
  const outcome = yield* Effect.result(
    kernel.invoke(workspacesDiff, {
      thread: input.threadId,
      maxBytes: input.maxBytes,
      ...(input.revision === undefined ? {} : { revision: input.revision }),
    }),
  )
  if (outcome._tag === 'Failure') {
    if (outcome.failure._tag === 'WorkspaceNotFound')
      return {
        ...empty,
        source: 'none',
        note: 'This thread has no workspace yet: create one with `notre workspaces create --thread <thread> --project <path>` (or let the agent create one) and its changes appear here.',
      } satisfies ThreadChanges
    return yield* Effect.fail(
      new ReviewsFailure({
        message: `reading the thread's changes failed: ${outcome.failure._tag}`,
        hint: 'Check the thread workspace (`notre workspaces status --thread <thread>`), then retry.',
      }),
    )
  }

  const value = outcome.success
  // A multi-repo workspace reports one patch per repository: its files are prefixed with the repository name, which is
  // also their path under the thread workspace root, so line comments and quote checks still resolve.
  const files =
    value.repos.length > 0
      ? value.repos.flatMap(repo =>
          parseGitPatch(repo.patch).map(file => ({
            ...file,
            path: `${repo.name}/${file.path}`,
            oldPath: file.oldPath === null ? null : `${repo.name}/${file.oldPath}`,
          })),
        )
      : parseGitPatch(value.patch)
  const repos: ThreadDiff['repos'] = value.repos.map(repo => ({ name: repo.name, base: repo.base }))
  return {
    base: value.base,
    source: 'jj',
    files,
    stats: statsOf(files),
    repos,
    truncated: value.truncated,
    ...(value.revision === undefined ? {} : { revision: value.revision }),
    note: null,
  } satisfies ThreadChanges
})

/**
 * The version of one file's change: its path, status and every hunk line, hashed with its length. A Viewed mark names it,
 * so the next edit of the file (a new fingerprint) reads as not viewed again. A binary file's patch carries no content,
 * so its fingerprint moves only with its status or path.
 */
const fingerprintOf = (file: DiffFile): string => {
  const text = [
    file.status,
    file.oldPath ?? '',
    file.path,
    ...file.hunks.flatMap(hunk => [hunk.header, ...hunk.lines.map(line => `${line.kind[0]}${line.text}`)]),
  ].join('\n')
  return `${(Hash.string(text) >>> 0).toString(16)}-${text.length.toString(16)}`
}

/** A unified rendering of the files, for a reviewer agent's prompt. Capped at `limit` characters. */
const renderChanges = (changes: ChangeSet, limit = 60_000) => {
  const out: Array<string> = []
  for (const file of changes.files) {
    out.push(`--- ${file.oldPath ?? file.path}`, `+++ ${file.path} (${file.status})`)
    for (const hunk of file.hunks) {
      out.push(hunk.header)
      for (const line of hunk.lines) {
        const marker = line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' '
        out.push(`${marker}${String(line.newLine ?? line.oldLine ?? '').padStart(5)} ${line.text}`)
      }
    }
  }
  const text = out.join('\n')
  return text.length <= limit ? text : `${text.slice(0, limit)}\n… (cut; read the files for the rest)`
}

/** What a run changed and did: its messages, commands, summary and diff (the default `reviews.changes`). */
export class RunChanges {
  static readonly messages = runMessages
  static readonly commands = commandsOf
  static readonly summary = summaryOf
  static readonly diff = defaultChanges
  static readonly thread = threadChanges
  static readonly stats = statsOf
  static readonly render = renderChanges
  static readonly fingerprint = fingerprintOf
}
