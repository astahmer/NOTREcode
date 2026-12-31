import { Duration, Effect, Option, PlatformError, Record, Ref, Schema, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import type { AccountKind } from './contracts.ts'
import { drivers, profileEnvironment, type CliOutput, type ProfileEnvironment } from './drivers.ts'

/**
 * Signing one provider in on the target's own official CLI through the device-authorization grant it documents
 * (`plugins/ai-accounts/README.md`): `codex login --device-auth` under `CODEX_HOME`, `copilot login
 * --device-code` under `COPILOT_HOME`. No credential crosses a machine, no provider auth endpoint is polled from here and
 * no refresh or token material is read: the CLI writes its own login where it always does, and this adapter answers with a
 * typed challenge and a typed record of whether the login happened.
 *
 * The argv is the documentation's, never a caller's; the environment is the target profile's, with every ambient
 * credential that would outrank the grant removed. What the CLI prints is scanned line by line, bounded, and only a
 * challenge that matches the supported release's own shape ever leaves this module, as an in-process event.
 */

/**
 * Codex CLI 0.44+ and the Copilot CLI both print the code as two groups of uppercase alphanumerics, or one group of
 * eight: eight characters, one optional hyphen. Nothing longer is a device code, so nothing longer is accepted.
 */
const codeGrammar = /^(?:[A-Z0-9]{4}-[A-Z0-9]{4}|[A-Z0-9]{8})$/u
/**
 * The same grammar, found inside a line as a word of its own: a run glued to other word characters (`gho_SENTINELmust…`,
 * a token on another stream) is a fragment, not a code.
 */
const codeRun = /(?<![\w-])(?:[A-Z0-9]{4}-[A-Z0-9]{4}|[A-Z0-9]{8})(?![\w-])/gu
/** A URL in a line, without the punctuation a sentence puts after it. */
const urlRun = /https?:\/\/[^\s"'<>()\]]+/gu
/** The lines that announce a challenge, in the words the supported releases use. */
const challengeLine = /open (?:this )?(?:link|url)|in your browser|device (?:code|authorization|login)|one-time code|enter (?:this |the )?code/iu
/** The lifetime Codex prints beside the code. */
const lifetime = /expires in (\d+) ?minutes?/iu

/** Every provider kind this adapter signs in; the others have no device flow to run, and it says so. */
export type DeviceLoginProvider = 'codex' | 'copilot'

const providerOf = (kind: AccountKind): DeviceLoginProvider | null => (kind === 'codex' || kind === 'copilot' ? kind : null)

interface DeviceLoginShape {
  /** The one argument the documented device flow adds to the CLI's own `login` command. */
  readonly flag: string
  /** The one page that flow prints, exactly: no redirect, no credentials, no query and no fragment. */
  readonly verificationUri: string
  /** The line that announces the code, in the supported release's words. */
  readonly prompt: RegExp
  /** The code grammar: bounded uppercase alphanumerics, one optional hyphen. */
  readonly code: RegExp
}

/**
 * The device flow of each supported official CLI, as its own help prints it. Two releases are covered: Codex CLI 0.44
 * (`codex login --device-auth`, whose code lives fifteen minutes) and the Copilot CLI (`copilot login --device-code`,
 * GitHub's `login/device` page). A release that prints something else is not read as if it printed this.
 */
export const deviceLoginShapes = {
  codex: {
    flag: '--device-auth',
    verificationUri: 'https://auth.openai.com/codex/device',
    prompt: /enter this one-time code[:：]?/iu,
    code: codeGrammar,
  },
  copilot: {
    flag: '--device-code',
    verificationUri: 'https://github.com/login/device',
    prompt: /one-time code[:：]?/iu,
    code: codeGrammar,
  },
} as const satisfies Record.ReadonlyRecord<DeviceLoginProvider, DeviceLoginShape>

/** Credentials that authenticate the CLI another way than the grant this login is about to make. */
const scrubbedCredentials = {
  codex: ['OPENAI_API_KEY', 'CODEX_API_KEY'],
  copilot: ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
} as const

/**
 * The environment one provider's login runs with: the target's profile variable, so the login lands in that account's
 * home and nowhere else, and every inherited credential removed rather than merely overridden.
 */
export const deviceLoginEnvironment = (provider: DeviceLoginProvider, profileDir: string): ProfileEnvironment => ({
  ...profileEnvironment(provider, profileDir),
  ...Object.fromEntries(scrubbedCredentials[provider].map(name => [name, null] as const)),
})

/** The bound of one login: the owner reads a code off a screen and approves it in a browser. */
const loginDeadline = Duration.minutes(15)
/** Confirming the login is one short command: a CLI that waits longer is waiting for a person. */
const statusDeadline = Duration.seconds(30)

/** 4 KiB per line and 64 KiB per stream: a challenge is a screenful, and a device code is eight characters. */
const maxLineBytes = 4 * 1024
const maxStreamBytes = 64 * 1024
/** Stderr lines kept to tell an expired code from a refused one. */
const keptLines = 20

/** Why one login established nothing. A message names the step; no line of CLI output is ever part of one. */
class DeviceLoginFailed extends Schema.TaggedError<DeviceLoginFailed>()('DeviceLoginFailed', {
  reason: Schema.Literals([
    'unsupported',
    'unavailable',
    'malformed-url',
    'no-challenge',
    'declined',
    'expired',
    'nonzero',
    'unconfirmed',
    'oversized',
    'timed-out',
  ]),
  message: Schema.String,
  hint: Schema.String,
}) {}

export type { DeviceLoginFailed }

const failed = (reason: (typeof DeviceLoginFailed.Type)['reason'], message: string, hint: string) => new DeviceLoginFailed({ reason, message, hint })

/** The device challenge one owner acts on: the page to open and the code to enter. Never a token, never a CLI line. */
export interface DeviceChallenge {
  readonly provider: DeviceLoginProvider
  readonly verificationUri: string
  readonly userCode: string
  /** Minutes the CLI said the code lives, when it said: null means it did not. */
  readonly expiresInMinutes: number | null
}

/**
 * What this adapter reports while a login runs, in process. A challenge is a typed value, so no generic worker stream, log
 * or transcript can ever be parsed into usable auth state.
 */
export type DeviceLoginEvent =
  | { readonly _tag: 'Awaiting'; readonly provider: DeviceLoginProvider }
  | { readonly _tag: 'Challenge'; readonly challenge: DeviceChallenge }

/** What proves the login: the CLI's own status command, or its recorded exit where it has none. */
export interface DeviceLoginResult {
  readonly provider: DeviceLoginProvider
  readonly challenge: DeviceChallenge
  readonly confirmed: 'status' | 'recorded'
  readonly method: string | null
  readonly detail: string
}

export interface DeviceLoginOptions {
  /** The account kind whose CLI signs in; kinds without a device flow are refused, never guessed at. */
  readonly provider: AccountKind
  /** The trusted official CLI this installation configured, by absolute path: never a name resolved from the shell. */
  readonly binary: string
  /**
   * The arguments the installation configured before the CLI's own (`cli.<kind>.args`, a wrapper's script): the plugin's
   * settings, never a caller's, so the argv after them is still only the documented device flow.
   */
  readonly prefix?: ReadonlyArray<string>
  /** The enrolled target's profile home: the only place this login may write. */
  readonly profileDir: string
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  /** The bound of this attempt; the fixed fifteen minutes unless a test drives a shorter one. */
  readonly deadline?: Duration.Input
  /** The typed in-process sink: a challenge reaches whoever can show it to the owner, and nothing else does. */
  readonly onEvent: (event: DeviceLoginEvent) => Effect.Effect<void>
}

const urlOf = (candidate: string) => (URL.canParse(candidate) ? new URL(candidate) : null)

/** The page a challenge may point at: the documented one, over HTTPS, with no credentials, query or fragment. */
const approvedPage = (shape: DeviceLoginShape, candidate: string): boolean => {
  const url = urlOf(candidate)
  if (url === null) return false
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') return false
  return `${url.origin}${url.pathname.replace(/\/+$/u, '')}` === shape.verificationUri
}

/** The first run on a line the grammar accepts as a device code, or null. */
const codeOf = (shape: DeviceLoginShape, line: string): string | null => line.match(codeRun)?.find(run => shape.code.test(run)) ?? null

/** What the codec learned so far about one challenge. */
interface CodecState {
  /** A challenge line was seen: a page on this line or a later one belongs to this flow, not to a stray link. */
  readonly announced: boolean
  readonly url: string | null
  readonly code: string | null
  readonly expiresInMinutes: number | null
}

const emptyCodec = (): CodecState => ({ announced: false, url: null, code: null, expiresInMinutes: null })

type CodecStep =
  | { readonly _tag: 'Continue'; readonly state: CodecState; readonly challenge: DeviceChallenge | null }
  | { readonly _tag: 'Refused'; readonly host: string }

/**
 * The provider codec: one line in, one bounded reading out. A page the flow does not document is refused instead of
 * handed over (a URL a CLI prints is a claim, not an instruction), and a code is only read in the grammar its release
 * prints and only beside the words that announce it.
 */
const decodeChallenge = (provider: DeviceLoginProvider, shape: DeviceLoginShape, state: CodecState, line: string): CodecStep => {
  const announced = state.announced || challengeLine.test(line)
  let next: CodecState = { ...state, announced }
  for (const raw of line.match(urlRun) ?? []) {
    const candidate = raw.replace(/[.,;:!?]+$/u, '')
    if (approvedPage(shape, candidate)) {
      next = { ...next, url: shape.verificationUri }
      continue
    }
    if (announced) return { _tag: 'Refused', host: urlOf(candidate)?.host ?? 'a page notrecode does not recognise' }
  }
  if (next.code === null && (announced || shape.prompt.test(line))) {
    const code = codeOf(shape, line)
    if (code !== null) {
      const minutes = lifetime.exec(line)?.[1]
      next = { ...next, code, expiresInMinutes: minutes === undefined ? null : Number(minutes) }
    }
  }
  if (next.url === null || next.code === null) return { _tag: 'Continue', state: next, challenge: null }
  if (state.url !== null && state.code !== null) return { _tag: 'Continue', state: next, challenge: null }
  return {
    _tag: 'Continue',
    state: next,
    challenge: { provider, verificationUri: next.url, userCode: next.code, expiresInMinutes: next.expiresInMinutes },
  }
}

const concat = (left: Uint8Array, right: Uint8Array) => {
  const merged = new Uint8Array(left.length + right.length)
  merged.set(left)
  merged.set(right, left.length)
  return merged
}

/** The line a stream has not finished, the bytes it emitted, and the lines kept to explain a failure. */
interface ReaderState {
  readonly pending: Uint8Array
  readonly total: number
  readonly kept: ReadonlyArray<string>
}

/**
 * Feeds one stream to `onLine` as its lines complete, incrementally and bounded: a line past `maxLineBytes` or a stream
 * past `maxStreamBytes` is refused instead of kept, so a CLI that prints a report instead of a challenge costs neither
 * this process's memory nor a caller's trust. A stream that breaks is the CLI going away mid-login, not an error to
 * report as raw platform noise.
 */
const readLines = Effect.fn('provider device login read')(function* (
  stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>,
  options: DeviceLoginOptions,
  which: 'stdout' | 'stderr',
  onLine: (line: string) => Effect.Effect<void, DeviceLoginFailed>,
) {
  const state = yield* Ref.make<ReaderState>({ pending: new Uint8Array(0), total: 0, kept: [] })
  const decoder = new TextDecoder()
  const emit = (line: string) =>
    Effect.gen(function* () {
      yield* Ref.update(state, current => ({ ...current, kept: [...current.kept, line].slice(-keptLines) }))
      yield* onLine(line)
    })
  yield* stream.pipe(
    Stream.runForEach(chunk =>
      Effect.gen(function* () {
        const current = yield* Ref.get(state)
        const total = current.total + chunk.length
        if (total > maxStreamBytes)
          return yield* failed(
            'oversized',
            `${options.binary} wrote more than ${maxStreamBytes} bytes on ${which} while signing in, so its output is not a device challenge`,
            terminalStep(options, 'If the CLI started a non-interactive report instead, this adapter needs that release’s device-flow shape.'),
          )
        const bytes = concat(current.pending, chunk)
        const lines: string[] = []
        let start = 0
        let newline = bytes.indexOf(10, start)
        while (newline >= 0) {
          if (newline - start > maxLineBytes)
            return yield* failed(
              'oversized',
              `${options.binary} wrote a line past ${maxLineBytes} bytes on ${which} while signing in`,
              terminalStep(options, 'A device challenge is a screenful; a CLI that prints more is not printing one.'),
            )
          lines.push(decoder.decode(bytes.subarray(start, newline)).replace(/\r$/u, ''))
          start = newline + 1
          newline = bytes.indexOf(10, start)
        }
        const pending = bytes.subarray(start)
        if (pending.length > maxLineBytes)
          return yield* failed(
            'oversized',
            `${options.binary} wrote a line past ${maxLineBytes} bytes on ${which} while signing in`,
            terminalStep(options, 'A device challenge is a screenful; a CLI that prints more is not printing one.'),
          )
        yield* Ref.set(state, { pending, total, kept: current.kept })
        yield* Effect.forEach(lines, emit, { discard: true })
      }),
    ),
    Effect.catchIf(PlatformError.isPlatformError, () => Effect.void),
  )
  const leftover = yield* Ref.get(state)
  if (leftover.pending.length > 0) yield* emit(decoder.decode(leftover.pending).replace(/\r$/u, ''))

  return (yield* Ref.get(state)).kept
})

/** One bounded exchange with the CLI: what it printed, on both streams, and how it ended. */
interface Exchange {
  readonly stdout: ReadonlyArray<string>
  readonly stderr: ReadonlyArray<string>
  readonly exitCode: number | null
}

/**
 * Runs one command in the target profile and hands every complete line to `onLine`. The child is killed when this scope
 * closes, however the login ended, and a failing line stops it at once instead of letting it print a whole report.
 */
const exchange = (
  options: DeviceLoginOptions,
  provider: DeviceLoginProvider,
  args: ReadonlyArray<string>,
  onLine: (line: string) => Effect.Effect<void, DeviceLoginFailed>,
): Effect.Effect<Exchange, DeviceLoginFailed> =>
  Effect.scoped(
    Effect.gen(function* () {
      const environment = Record.map(deviceLoginEnvironment(provider, options.profileDir), value => value ?? undefined)
      const handle = yield* options.spawner
        .spawn(
          ChildProcess.make(options.binary, [...(options.prefix ?? []), ...args], {
            // The target's profile home and nothing of the caller's: no argv, no extra variable, no inherited credential.
            env: environment,
            extendEnv: true,
            // Nothing this process cannot answer: the CLI's challenge is read from its output, not typed at its prompt.
            stdin: 'ignore',
            stdout: 'pipe',
            stderr: 'pipe',
            forceKillAfter: '1 second',
          }),
        )
        .pipe(
          Effect.mapError(() =>
            failed(
              'unavailable',
              `could not start ${options.binary}`,
              `Install the official CLI and point the plugin’s binary option for this provider at its absolute path, then sign in again.`,
            ),
          ),
        )
      const [stdout, stderr, code] = yield* Effect.all(
        [
          readLines(handle.stdout, options, 'stdout', onLine),
          readLines(handle.stderr, options, 'stderr', onLine),
          // A child that exits while its streams are read is a normal exit, never a failure to report as platform noise.
          handle.exitCode.pipe(Effect.catchIf(PlatformError.isPlatformError, () => Effect.succeed(null))),
        ],
        { concurrency: 'unbounded' },
      )

      return { stdout, stderr, exitCode: code === null ? null : Number(code) }
    }),
  )

/** The recovery path for a login that established nothing: the command a person runs, in the profile it belongs to. */
const terminalStep = (options: DeviceLoginOptions, why: string) =>
  `${why} Run \`${options.binary} login\` by hand in ${options.profileDir} to see what it asks for, then sign in again.`

/** Why a provider kind cannot sign in this way: the adapter states it and stops rather than inventing a request. */
const unsupported = (kind: AccountKind) =>
  failed(
    'unsupported',
    `${kind} has no device-code sign-in in its official CLI, so notrecode does not synthesize one`,
    'Run `notre accounts sign-in <id>` in that account’s profile on the target, or provision the account to the machine (`notre accounts provision plan`): the device flow exists only for codex and copilot.',
  )

const runLogin = Effect.fn('provider device login run')(function* (options: DeviceLoginOptions) {
  const provider = providerOf(options.provider)
  if (provider === null) return yield* unsupported(options.provider)
  const shape = deviceLoginShapes[provider]
  const codec = yield* Ref.make(emptyCodec())
  const found = yield* Ref.make<Option.Option<DeviceChallenge>>(Option.none())
  const handleLine = (line: string) =>
    Effect.gen(function* () {
      if (line.trim() === '') return
      const step = decodeChallenge(provider, shape, yield* Ref.get(codec), line)
      if (step._tag === 'Refused')
        return yield* failed(
          'malformed-url',
          `the CLI pointed at a sign-in page its device flow does not document (${step.host})`,
          `Nothing was opened and nothing was handed over. ${terminalStep(options, 'A page outside the documented flow is not a sign-in.')}`,
        )
      yield* Ref.set(codec, step.state)
      if (step.challenge === null) return
      if (Option.isSome(yield* Ref.get(found))) return
      yield* Ref.set(found, Option.some(step.challenge))
      yield* options.onEvent({ _tag: 'Challenge', challenge: step.challenge })
    })
  yield* options.onEvent({ _tag: 'Awaiting', provider })
  const signedIn = yield* exchange(options, provider, [...drivers[provider].login, shape.flag], handleLine)
  const tried = `\`${options.binary} login ${shape.flag}\``
  if (signedIn.exitCode !== 0) {
    const text = signedIn.stderr.join('\n')
    const reason = /denied|declined|cancel/iu.test(text) ? 'declined' : /expired/iu.test(text) ? 'expired' : 'nonzero'
    return yield* failed(
      reason,
      reason === 'declined'
        ? `the account owner refused the device code, so ${tried} signed nothing in`
        : reason === 'expired'
          ? `the device code expired before it was approved, so ${tried} signed nothing in`
          : `${tried} exited ${signedIn.exitCode} without signing the account in`,
      terminalStep(options, 'The CLI’s own reason stays with it.') + ` Sign in again to get a fresh code.`,
    )
  }
  const challenge = yield* Ref.get(found)
  if (Option.isNone(challenge))
    return yield* failed(
      'no-challenge',
      `${tried} exited 0 without printing a device challenge, so nothing proves the account is signed in`,
      `Run \`${drivers[provider].binary} login ${shape.flag}\` yourself in ${options.profileDir}: if the installed version prints no device code, it has no device-flow sign-in this adapter can read, and notrecode needs that release’s shape rather than a guess.`,
    )
  const driver = drivers[provider]
  if (driver.statusFromRecorded === true)
    return {
      provider,
      challenge: challenge.value,
      confirmed: 'recorded' as const,
      method: null,
      detail: `${driver.binary} exited 0 after the device code was accepted; it has no non-interactive status command, so its recorded exit is the confirmation.`,
    }
  if (driver.status === null)
    return yield* failed(
      'unconfirmed',
      `${driver.binary} cannot report whether this login happened`,
      terminalStep(options, 'A CLI with no status command needs its exit as the record.'),
    )
  const confirmed = yield* exchange(options, provider, driver.status.args, () => Effect.void).pipe(
    Effect.timeoutOrElse({
      duration: statusDeadline,
      orElse: () =>
        Effect.fail(
          failed(
            'unconfirmed',
            `${driver.binary} did not answer its own status command within 30 seconds`,
            terminalStep(options, 'A status read that waits this long is a CLI waiting for a person.'),
          ),
        ),
    }),
  )
  const reading = driver.status.parse({ exitCode: confirmed.exitCode, stdout: confirmed.stdout, stderr: confirmed.stderr } satisfies CliOutput)
  if (reading.state !== 'authenticated')
    return yield* failed(
      'unconfirmed',
      `${driver.binary} does not report a signed-in ${provider} account after the device code was accepted (${reading.state})`,
      terminalStep(options, 'The device grant says the owner approved it; the CLI’s own status read is what this adapter trusts.'),
    )

  return { provider, challenge: challenge.value, confirmed: 'status' as const, method: reading.method, detail: reading.detail }
})

/**
 * Signs one provider in on the target's own official CLI, in that account's profile home, and answers a typed challenge
 * and a typed record of the login. A deadline, an interrupt or a scope close kills the child's process group rather than
 * leaving it waiting for an approval nobody will give; nothing the CLI printed is returned to the caller.
 */
export const deviceLogin = (options: DeviceLoginOptions) =>
  runLogin(options).pipe(
    Effect.timeoutOrElse({
      duration: options.deadline ?? loginDeadline,
      orElse: () =>
        Effect.fail(
          failed(
            'timed-out',
            `the login did not finish within ${Duration.format(Duration.fromInputUnsafe(options.deadline ?? loginDeadline))}`,
            `A device code waits for a person to approve it. ${terminalStep(options, '')}`.trim(),
          ),
        ),
    }),
    Effect.withSpan('provider device login', { attributes: { provider: String(options.provider) } }),
  )
