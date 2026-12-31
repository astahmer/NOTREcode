import { Clock, Duration, Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { CloneFailed, InvalidReferenceSource, NotADirectory, type Reference } from './contracts.ts'

/**
 * Ported from `@dshfiles/references` 0.1.0 `src/references.ts` (MIT): which sources are git URLs, the shallow clone
 * and the prompt text. Delta: the clone runs the configured git binary (absolute by default in tests) through Effect's
 * `ChildProcess`, the clones folder is the installation's, and `~/` comes from the `home` option instead of `os.homedir`.
 */

const gitSource = /^(?:https?:\/\/|ssh:\/\/|git:\/\/|file:\/\/|[\w.-]+@[\w.-]+:)/u
const maxStderrCharacters = 400

/** A git URL (scheme or scp-like `user@host:path`) is cloned; an absolute or `~/` path is read where it is. */
export const kindOf = (source: string): Reference['kind'] | undefined => {
  if (gitSource.test(source)) return 'git'
  if (source.startsWith('/') || source.startsWith('~/')) return 'directory'
  return undefined
}

/** The instruction text a thread with attached references gets. Empty when none is attached. */
export const promptText = (references: ReadonlyArray<Reference>): string => {
  if (references.length === 0) return ''
  return [
    'Attached references: read-only material outside the working folder. Read them through their absolute paths when the task needs them; never edit them.',
    ...references.map(reference => {
      const origin = reference.kind === 'git' ? ` (clone of ${reference.source}${reference.ref === null ? '' : ` at ${reference.ref}`})` : ''
      return `- ${reference.name}: ${reference.path}${origin}${reference.description === null ? '' : ` — ${reference.description}`}`
    }),
  ].join('\n')
}

export interface ReferenceDraft {
  readonly name: string
  readonly source: string
  readonly ref?: string | undefined
  readonly description?: string | undefined
}

export interface PrepareOptions {
  readonly clonesDirectory: string
  readonly home: string
  readonly git: string
  readonly cloneTimeout: Duration.Duration
}

const cloneFailed = (detail: string) =>
  new CloneFailed({ message: `git clone failed: ${detail}`, hint: 'Check the URL, the ref and your git credentials, then save the reference again.' })

const gitClone = (options: PrepareOptions, input: { readonly source: string; readonly ref: string | null; readonly path: string }) => {
  const args = ['clone', '--depth', '1', ...(input.ref === null ? [] : ['--branch', input.ref]), '--', input.source, input.path]
  return Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const handle = yield* spawner.spawn(
      ChildProcess.make(options.git, args, { stdin: 'ignore', env: { GIT_TERMINAL_PROMPT: '0' }, extendEnv: true, forceKillAfter: '1 second' }),
    )
    const [stderr, exitCode] = yield* Effect.all(
      [
        handle.stderr.pipe(
          Stream.decodeText(),
          Stream.runFold(
            () => '',
            (text, chunk) => (text + chunk).slice(-4_000),
          ),
        ),
        handle.exitCode,
        Stream.runDrain(handle.stdout),
      ],
      { concurrency: 'unbounded' },
    )
    yield* Effect.annotateCurrentSpan({ 'exit.code': Number(exitCode) })
    if (Number(exitCode) !== 0) return yield* cloneFailed(stderr.trim().slice(0, maxStderrCharacters) || `exit ${String(exitCode)}`)
  }).pipe(
    Effect.scoped,
    Effect.catchTag('PlatformError', () => Effect.fail(cloneFailed(`${options.git} could not be started; install git or set the plugin's \`git\` option`))),
    Effect.timeoutOption(options.cloneTimeout),
    Effect.flatMap(
      Option.match({ onNone: () => Effect.fail(cloneFailed(`it did not finish within ${Duration.format(options.cloneTimeout)}`)), onSome: Effect.succeed }),
    ),
    Effect.withSpan('references clone', { kind: 'client', attributes: { ref: input.ref ?? 'default' } }),
  )
}

/**
 * Clones into a staging sibling and swaps it in, so the checkout already at `path` survives a failed clone or a
 * failed promotion. The clones folder is the only directory this writes: a directory reference is never touched.
 */
const stagedClone = Effect.fn('staged clone')(function* (
  options: PrepareOptions,
  input: { readonly source: string; readonly ref: string | null; readonly path: string },
) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const discard = (target: string) => Effect.ignore(fs.remove(target, { recursive: true, force: true }))
  const staging = yield* Effect.mapError(fs.makeTempDirectory({ directory: options.clonesDirectory, prefix: `.${path.basename(input.path)}.staging-` }), () =>
    cloneFailed('a staging folder could not be created in the clones folder'),
  )
  const promote = Effect.gen(function* () {
    const occupied = yield* Effect.mapError(fs.exists(input.path), () => cloneFailed(`${input.path} could not be checked for an earlier clone`))
    if (!occupied) {
      yield* Effect.mapError(fs.rename(staging, input.path), () => cloneFailed(`the new clone could not be moved to ${input.path}`))
      return
    }
    // Only a checkout this plugin could have cloned is replaced: a directory the user put there is never moved.
    const checkout = yield* Effect.mapError(fs.exists(path.join(input.path, '.git')), () =>
      cloneFailed(`${input.path} could not be checked for an earlier clone`),
    )
    if (!checkout) return yield* cloneFailed(`${input.path} already exists and is not a git clone; move or rename it, then save again`)
    // The earlier clone is kept aside, never deleted, until the new one is in place.
    const kept = `${staging}.kept`
    yield* Effect.mapError(fs.rename(input.path, kept), () => cloneFailed(`the earlier clone could not be kept aside; ${input.path} is unchanged`))
    const swapped = yield* Effect.exit(fs.rename(staging, input.path))
    if (swapped._tag === 'Failure') {
      yield* Effect.ignore(fs.rename(kept, input.path))
      return yield* cloneFailed(`the new clone could not be moved to ${input.path}; the earlier one is still there`)
    }
    yield* discard(kept)
  })
  yield* Effect.ensuring(Effect.andThen(gitClone(options, { source: input.source, ref: input.ref, path: staging }), promote), discard(staging))
})

/** Validates a source and readies it: a directory must exist; a git URL is shallow-cloned into `<clones>/<name>`. */
export const prepare = Effect.fn('references prepare')(function* (options: PrepareOptions, draft: ReferenceDraft) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const kind = kindOf(draft.source)
  if (kind === undefined)
    return yield* new InvalidReferenceSource({
      message: `${draft.source} is neither an absolute folder nor a git URL`,
      hint: 'Pass an absolute folder path (or ~/…) or a git URL (https://, ssh://, git@host:…, file://).',
    })
  if (kind === 'directory' && draft.ref !== undefined)
    return yield* new InvalidReferenceSource({ message: 'only a git reference takes a ref', hint: 'Drop --ref, or give a git URL instead of a folder.' })
  const target =
    kind === 'git'
      ? path.join(options.clonesDirectory, draft.name)
      : draft.source.startsWith('~/')
        ? path.join(options.home, draft.source.slice(2))
        : draft.source
  if (kind === 'directory') {
    const missing = new NotADirectory({
      message: `${target} is not a folder on this machine`,
      hint: 'Check the path (it must be absolute or start with ~/) and that the folder exists here, not on another machine.',
    })
    const info = yield* Effect.mapError(fs.stat(target), () => missing)
    if (info.type !== 'Directory') return yield* missing
  } else {
    yield* Effect.mapError(fs.makeDirectory(options.clonesDirectory, { recursive: true }), () => cloneFailed('the clones folder could not be created'))
    yield* stagedClone(options, { source: draft.source, ref: draft.ref ?? null, path: target })
  }
  const reference: Reference = {
    name: draft.name,
    kind,
    source: draft.source,
    ref: draft.ref ?? null,
    path: target,
    description: draft.description ?? null,
    createdAt: yield* Clock.currentTimeMillis,
  }

  return reference
})
