import { Caller, type CallerShape, CliSettings, defineCliCommand, failure, Output, projectPath, readInput, render } from '@notrecode/cli-plugin'
import { presentation } from '@notrecode/cli-plugin/presentation'
import { Clock, Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { messagesList, ModelChanges, ThreadExport, threadsCreate, threadsGet, threadsImport, threadsModel } from '../contracts.ts'
import { messageText } from './message-text.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'

/** The columns a human screen is drawn for when nothing reports a width: a pipe, a CI log. */
const fallback = 80

/**
 * A title as the heading of its own screen: wrapped to the width, never cut, because the name is what the reader came
 * for. `keyValues` wraps a value where it stands, so a heading is a row with no key (its one leading cell trimmed).
 */
const heading = (title: string, width: number) => presentation.keyValues([{ key: '', value: title }], { width }).map(line => line.slice(1))

/** `~/x` for a path under the user's home, so the block fits a narrow terminal and reads like the shell beside it. */
const tildify = (value: string | null, home: string | undefined) => {
  if (value === null) return null
  if (home === undefined || home === '') return value
  if (value === home) return '~'
  const prefix = home.endsWith('/') ? home : `${home}/`
  return value.startsWith(prefix) ? `~/${value.slice(prefix.length)}` : value
}

/**
 * `runtime.info` carries the server's own project, which a remote `threads new` files the thread under: this plugin cannot
 * depend on `@notrecode/runtime` (it depends on every built-in), so the call goes by id and this Schema reads the one field
 * it needs.
 */
const RuntimeProject = Schema.Struct({ project: Schema.NullOr(Schema.String) })

const serverProject = (caller: CallerShape) =>
  caller.invokeEncoded('runtime.info', {}).pipe(
    Effect.flatMap(output =>
      Schema.decodeUnknownEffect(RuntimeProject)(output).pipe(
        Effect.mapError(() =>
          failure('runtime.info answered a shape this command does not know', 'Update the CLI so its contracts match the runtime, then retry.'),
        ),
      ),
    ),
    Effect.map(found => found.project ?? undefined),
  )

/**
 * The project a new thread records. A remote call must not record the caller's directory as the server's project: the
 * server's own project is the default, and an explicit --project names a path on the server, checked there when the
 * thread is recorded.
 */
const chosenProject = Effect.fn('chosen project')(function* (options: {
  readonly caller: CallerShape
  readonly path: Path.Path
  readonly project: string | undefined
}) {
  if (options.project === undefined)
    return options.caller.remote
      ? yield* serverProject(options.caller)
      : yield* projectPath.pipe(Effect.mapError(() => failure('this folder cannot be resolved', 'Pass --project with the directory to record.')))
  if (!options.caller.remote) return options.path.resolve(options.project)
  if (options.path.isAbsolute(options.project)) return options.project
  return yield* failure(
    `--project ${options.project} is not an absolute path`,
    'Pass the absolute path of a directory on the server (the server checks it when it records the thread), or omit --project for the server’s own project.',
    'invalid_value',
  )
})

const create = Effect.fn('threads create')(function* (title: string, project: string | undefined) {
  const caller = yield* Caller
  const out = yield* Output
  const path = yield* Path.Path
  const chosen = yield* chosenProject({ caller, path, project })
  const thread = yield* caller.invoke(threadsCreate, chosen === undefined ? { title } : { title, project: chosen })
  // A remote thread's project is the server's own when --project is omitted: the caller's directory means nothing
  // there. Say which one it used, so nobody files days of work under a worktree the server happened to sit in.
  const defaulted = caller.remote && project === undefined
  yield* render(
    thread,
    Effect.gen(function* () {
      yield* out.line(thread.id)
      yield* out.line(thread.title)
      if (defaulted)
        yield* out.status(
          `project ${thread.project ?? '(none)'} (the server's own project: pass --project with a directory on that server to file it elsewhere)`,
        )
    }),
  )
})

/**
 * How many messages `threads show` previews. The summary is the end of the thread, so only the latest page is worth
 * reading here; the paging hint below names the command for the rest.
 */
const showMessages = 10

const show = Effect.fn('threads show')(function* (thread: string) {
  const caller = yield* Caller
  const out = yield* Output
  const settings = yield* CliSettings
  const width = settings.width === undefined || settings.width <= 0 ? fallback : settings.width
  const now = yield* Clock.currentTimeMillis
  const home = Option.getOrUndefined(yield* Config.option(Config.String('HOME')).pipe(Effect.orElseSucceed(() => Option.none<string>())))
  const found = yield* caller.invoke(threadsGet, { thread })
  // Only `order: desc` answers the newest page; it is printed oldest first, so the preview still reads as a
  // transcript. `next` is the seq to read the earlier page from, unchanged.
  const page = yield* caller.invoke(messagesList, { thread: found.id, limit: showMessages, order: 'desc' })
  const latest = page.messages.toReversed()
  // A server older than `threads.model` still shows the thread, without the model line.
  const model = yield* caller.invoke(threadsModel, { thread: found.id }).pipe(Effect.orElseSucceed(() => null))
  yield* render(
    { thread: found, messages: latest, next: page.next, model },
    Effect.gen(function* () {
      // The title is the screen: whole, wrapped, and above the facts about the thread.
      for (const line of heading(found.title, width)) yield* out.line(line)
      const current = model?.current ?? null
      const origin = model === null || model.parent === null ? '' : ` · ${model.origin} from ${model.parent.threadId}`
      const changed = model === null || model.changes.length <= 1 ? '' : ` · ${model.changes.length - 1} change(s): notre threads model ${found.id}`
      const rows = [
        { key: 'id', value: found.id },
        { key: 'created', value: TextKit.age({ now, at: found.createdAt, style: 'detail' }) },
        {
          key: 'updated',
          value: `${TextKit.age({ now, at: found.updatedAt, style: 'detail' })}${
            found.archivedAt === null ? '' : ` · archived ${TextKit.age({ now, at: found.archivedAt, style: 'detail' })}`
          }`,
        },
        { key: 'project', value: tildify(found.project, home) },
        { key: 'model', value: current === null ? null : `${ModelChanges.label(current)}${origin}${changed}` },
      ]
      // No `width`: a value is shown whole (an id, a path and a command are copied, not read as prose), so only the
      // title above is laid out for the terminal. The keys align on their own widest one, which is why `archived` rides
      // on `updated` instead of widening every row of the block.
      for (const line of presentation.keyValues(rows, { indent: '  ' })) yield* out.line(line)
      // What is missing, then the one command that fills it.
      if (latest.length === 0)
        return yield* Effect.forEach(
          presentation.emptyState({ subject: 'no messages yet.', next: { command: `\`notre chat ${found.id} "<text>"\`` } }),
          line => out.line(line),
          { discard: true },
        )
      const names = yield* messageText.authorNames(caller, latest)
      for (const message of latest) yield* out.line(messageText.line(message, names))
      if (page.next !== null)
        yield* out.status(`earlier messages: notre threads messages ${found.id} --limit ${showMessages} --order desc --cursor ${page.next}`)
    }),
  )
})

/**
 * Reads an export document from a file or stdin (`-`) and lets the contract decode it; the import is always a new thread.
 * The file (or the pipe) is this machine's; its CONTENT is what the call sends, so `--remote` imports on the server.
 */
const importThread = Effect.fn('import thread')(function* (source: string) {
  const caller = yield* Caller
  const out = yield* Output
  const fs = yield* FileSystem.FileSystem
  const text =
    source === '-'
      ? yield* readInput('-')
      : yield* fs
          .readFileString(source)
          .pipe(Effect.mapError(() => failure(`${source} cannot be read`, 'Pass the file `notre threads export` wrote, or - for stdin.', 'not_found')))
  const document = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(ThreadExport))(text).pipe(
    Effect.mapError(error =>
      failure(
        `${source} is not a thread export: ${error.message}`,
        'Pass the file `notre threads export` wrote (format notrecode.threads.export).',
        'invalid_value',
      ),
    ),
  )
  const input: typeof threadsImport.input.Type = { document, asNew: true }
  const thread = yield* caller.invoke(threadsImport, input)
  yield* render(
    thread,
    Effect.gen(function* () {
      yield* out.line(thread.id)
      yield* out.line(thread.title)
    }),
  )
})

const noFields = Schema.Struct({})

export const newThread = defineCliCommand({
  args: Schema.Struct({ title: Schema.String.annotate({ description: 'Thread title.' }) }),
  flags: Schema.Struct({
    project: Schema.optionalKey(
      Schema.String.annotate({
        description: "The project to record: a path on the server for a remote call; default this folder, or the server's own project.",
      }),
    ),
  }),
  run: ({ args, flags }) => create(args.title, flags.project),
})

export const showThread = defineCliCommand({
  args: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id, or its first 8 characters (default: $NOTRE_THREAD_ID).' }),
  }),
  flags: noFields,
  env: { thread: 'NOTRE_THREAD_ID' },
  run: ({ args }) => show(args.thread),
})

export const importExport = defineCliCommand({
  args: Schema.Struct({ file: Schema.String.annotate({ description: 'An export document, or - for stdin.' }) }),
  flags: noFields,
  run: ({ args }) => importThread(args.file),
})
