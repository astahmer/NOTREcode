import { type ComputeAdapter, notConfigured, registerAdapter } from '@notrecode/compute/adapter'
import { ComputeFailure, type Isolation, type ProviderInfo } from '@notrecode/compute/contracts'
import { Shell } from '@notrecode/compute/shell'
import { definePlugin } from '@notrecode/kernel/plugin'
import { reportHealth } from '@notrecode/health/contracts'
import { Duration, Effect, FileSystem, Option, Path, Redacted, Schema, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import type { MicrovmCloudOptions } from './options.ts'

/** Resolves `secret:ALIAS` server-side; the runtime passes its Secrets service. */
type ResolveSecret = (ref: string) => Effect.Effect<Redacted.Redacted<string>, { readonly message: string }>

export interface MicrovmCloudPluginOptions extends MicrovmCloudOptions {
  readonly resolveSecret?: ResolveSecret | undefined
}

/** The provider id `compute.providers` lists and `compute.onDemand.provider` names. */
const microvmCloudProvider = 'microvm-cloud'

/** A sandbox carries this label with its machine id, so a replay can tell its own sandbox from a stranger of that name. */
const handleLabel = 'notrecode.compute'

/** A sandbox name: the prefix, the machine id, and nothing a CLI or an API could read as an option. */
const nameShape = /^[a-z0-9][a-z0-9-]{0,127}$/
/** The enrollment token shape the fleet plugin issues; anything else is refused before it reaches a pipe. */
const tokenShape = /^[A-Za-z0-9_-]{16,512}$/
/** An image pinned by digest: a tag can move under the machine between two provisions. */
const digestShape = /^[^\s@]+@sha256:[0-9a-f]{64}$/
const secretRefShape = /^secret:[A-Za-z0-9_]+$/
/** The release this adapter is written against: `msb` 0.8.x, whose remote lifecycle the README records. */
const pinnedVersionShape = /(?:^|\s)0\.8\.\d+/u
/** A `stop`/`rm` answer that means the sandbox is already gone, which `destroy` must succeed on. */
const absentShape = /not found|no such|does not exist|already (?:stopped|removed|absent|gone)|unknown sandbox/iu
/** An answer that says nothing about the sandbox: the API refused, hung or was unreachable, so the receipt stays open. */
const ambiguousShape =
  /unauthori[sz]ed|forbidden|invalid (?:api )?key|\b401\b|\b403\b|timed? ?out|time-?out|connection|network|unreachable|unavailable|overloaded/iu

const Handle = Schema.fromJsonString(Schema.Struct({ name: Schema.String, image: Schema.String }))
type Handle = typeof Handle.Type
const encodeHandle = Schema.encodeSync(Handle)
const decodeHandle = Schema.decodeUnknownOption(Handle)

/** The isolation the managed backend gives: a libkrun microVM on a host this installation does not own. */
export const cloudIsolation: Isolation = { kind: 'microvm', via: 'microsandbox-cloud (libkrun)', warning: null }

/**
 * The `msb` conversations this adapter has, in one place so a test pins them without reaching into the plugin.
 * `--remote` sits on every command: the CLI has a local backend that needs no key, and a machine that quietly booted
 * here instead of on the managed cloud would prove nothing. The lifecycle also stays inside what the managed backend
 * supports — no `--replace`, no published ports, no detached exec.
 */
export class MicrovmCloudCli {
  /** Where the worker lives inside the pinned image: the one executable named by absolute path. */
  static readonly worker = '/usr/local/bin/notre'

  /** `<prefix><machineId>`, lower-cased and stripped to what a sandbox name may hold. UUID-safe, so it is stable. */
  static sandboxName(machineId: string) {
    return `notrecode-${machineId.toLowerCase().replaceAll(/[^a-z0-9-]/gu, '-')}`
  }

  /**
   * What runs inside the sandbox: one shell reads one line from its stdin (the only channel the token takes), exports it
   * under the name the worker reads, and execs `$@` — the argv the adapter passed, parsed by no other shell and never
   * written to a file.
   */
  static readonly launchWrapper = ['IFS= read -r token || exit 1', 'NOTRECODE_ENROLLMENT_TOKEN=$token', 'export NOTRECODE_ENROLLMENT_TOKEN', 'exec "$@"'].join(
    '\n',
  )

  /** The pinned release is verified before every provision: 0.8.x carries the remote flags and restrictions used here. */
  static version() {
    return ['--version']
  }

  /** The remote lookup `start` reuses and `destroy` verifies absence with. */
  static inspect(name: string) {
    return ['inspect', '--remote', name, '--format', 'json']
  }

  /** Create the named sandbox from the pinned digest, labelled with its machine id. No `--replace`: a stranger stays. */
  static create(input: {
    readonly name: string
    readonly machineId: string
    readonly image: string
    readonly cpu: number | undefined
    readonly memoryMb: number | undefined
  }) {
    return [
      'create',
      '--remote',
      '--name',
      input.name,
      '--label',
      `${handleLabel}=${input.machineId}`,
      ...(input.cpu === undefined ? [] : ['--cpus', String(input.cpu)]),
      ...(input.memoryMb === undefined ? [] : ['--memory', `${input.memoryMb}M`]),
      input.image,
    ]
  }

  /** Run the launch wrapper in the named sandbox, streaming, over pipes: the token arrives on this command's stdin. */
  static exec(input: { readonly name: string; readonly command: ReadonlyArray<string> }) {
    return ['exec', '--remote', '--stream', '--no-tty', input.name, '--', '/bin/sh', '-c', MicrovmCloudCli.launchWrapper, 'sh', ...input.command]
  }

  /** A graceful stop, bounded: the managed backend has no `--force`, and an unbounded one could hold a release forever. */
  static stop(input: { readonly name: string; readonly timeoutSeconds: number }) {
    return ['stop', '--remote', '--timeout', String(input.timeoutSeconds), input.name]
  }

  /** Remove exactly this sandbox, by name. A label-wide delete would take other machines down with it. */
  static remove(name: string) {
    return ['rm', '--remote', name]
  }
}

interface CliOutcome {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** The environment every `msb` child gets: its own home, the resolved key when the call needs one, nothing inherited. */
const childEnv = (input: { readonly home: string; readonly apiKey: Redacted.Redacted<string> | undefined }) => {
  const base = { PATH: '/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin', HOME: input.home, MSB_HOME: input.home }
  return input.apiKey === undefined ? base : { ...base, MSB_API_KEY: input.apiKey }
}

/**
 * One `msb` invocation, waited on. `extendEnv: false`: a maintainer's `MSB_PROFILE`, `MSB_BACKEND` or `MSB_API_URL`
 * never decides where a machine of this installation boots, and a key sitting in this process's environment is not
 * silently reused. The key is `Redacted`, so it is neither an argv element nor a log line.
 */
const cli = (input: {
  readonly msb: string
  readonly args: ReadonlyArray<string>
  readonly env: ReturnType<typeof childEnv>
  readonly stdin?: Redacted.Redacted<string> | undefined
  readonly timeoutMs: number
  readonly what: string
  readonly hint: string
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* ChildProcess.make(input.msb, [...input.args], {
        env: input.env,
        extendEnv: false,
        stdin: input.stdin === undefined ? 'ignore' : Stream.encodeText(Stream.make(`${Redacted.value(input.stdin)}\n`)),
        stdout: 'pipe',
        stderr: 'pipe',
      })
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
        { concurrency: 'unbounded' },
      )

      const outcome: CliOutcome = { exitCode: Number(exitCode), stdout, stderr }
      return outcome
    }),
  ).pipe(
    Effect.timeoutOrElse({
      duration: Duration.millis(input.timeoutMs),
      orElse: () => Effect.fail(new ComputeFailure({ message: `${input.what} timed out after ${input.timeoutMs} ms`, hint: input.hint })),
    }),
    Effect.mapError(error => (error instanceof ComputeFailure ? error : new ComputeFailure({ message: `${input.what}: ${String(error)}`, hint: input.hint }))),
    Effect.withSpan('microvm cloud cli', { attributes: { what: input.what } }),
  )

/** The last lines the CLI said, so a failure names the backend's own words instead of a status code. */
const exitLine = (outcome: CliOutcome) =>
  outcome.stderr.trim().split('\n').slice(-3).join(' | ') || outcome.stdout.trim().split('\n').slice(-3).join(' | ') || 'no output'

/** Every value `msb inspect` prints for one label, so `start` can require an exact match before it reuses a sandbox. */
const labelValues = (stdout: string, key: string) =>
  [...stdout.matchAll(new RegExp(`"?${key.replaceAll('.', '\\.')}"?\\s*[:=]\\s*"?([^",}\\s]+)`, 'gu'))].map(match => match[1] ?? '')

/** A sandbox is this machine's only when every value its details carry for the handle label is this machine id. */
const exactlyLabeled = (stdout: string, machineId: string) => {
  const values = labelValues(stdout, handleLabel)
  return values.length > 0 && values.every(value => value === machineId)
}

const configHint =
  'Set compute-microvm.cloud to { "msb": "/abs/path/to/msb", "image": "<repo>@sha256:<digest>", "apiKey": "secret:MSB_API_KEY", "coordinatorUrl": "wss://<host>/fleet" } (notre plugins configure compute-microvm), then retry.'

const describeInfo = (options: MicrovmCloudOptions, configured: boolean, hint: string | null): ProviderInfo => ({
  provider: microvmCloudProvider,
  description:
    'A libkrun microVM on Microsandbox’s managed cloud, one per machine, booted from a pinned OCI digest through the `msb` CLI and removed when released. The image must carry the worker at /usr/local/bin/notre.',
  configured,
  hint,
  costMicrosPerHour: options.costMicrosPerHour ?? 0,
  // No `image`: the digest is pinned, so a spec cannot point a machine at a mutable tag.
  supports: ['cpu', 'memoryMb', 'labels', 'idleTtlMs'],
})

/**
 * Provider `microvm-cloud`: one libkrun microVM on Microsandbox's managed cloud per machine, driven through the pinned
 * `msb` CLI with `--remote` on every call, so nothing boots locally. `create` records the sandbox name and the isolation
 * before any provider call; `start` reuses only an exactly labelled sandbox of that name, else creates it from the pinned
 * digest, then runs the fixed launch wrapper through `exec --stream --no-tty` with the one-time token on that child's
 * stdin and the API key in its environment alone; `destroy` stops and removes that exact sandbox and verifies with a
 * remote lookup that it is gone, failing on a refusal or an ambiguous answer so the machine stays retryable.
 *
 * Unproved live: nothing in this repository has run it against the hosted API (see the README's proof gate).
 */
export const microvmCloudPlugin = (options: MicrovmCloudPluginOptions = {}) =>
  definePlugin({
    id: 'compute-microvm-cloud',
    version: '0.1.0',
    setup: Effect.gen(function* () {
      const resolveSecret = options.resolveSecret
      const msb = options.msb
      const image = options.image
      const coordinatorUrl = options.coordinatorUrl
      const apiKeyRef = options.apiKey ?? 'secret:MSB_API_KEY'
      const stopTimeoutSeconds = options.stopTimeoutSeconds ?? 30
      const callTimeoutMs = options.callTimeoutMs ?? 300_000
      const workerHome = options.workerHome ?? '/tmp/notrecode-worker'
      const tools = options.tools ?? ['node']

      const refuse = (why: string) => registerAdapter(notConfigured(describeInfo(options, false, `${why} ${configHint}`)))
      /*
       * Every refusal happens at load time, before a child exists: an installation with a wrong value learns which one to
       * fix from `compute.providers`, and cannot spend money by provisioning with it.
       */
      if (resolveSecret === undefined)
        return refuse(`no secret resolver: compute-microvm's managed backend runs inside \`notre serve\`, which resolves ${apiKeyRef}.`)
      if (!secretRefShape.test(apiKeyRef))
        return refuse(`compute-microvm.cloud.apiKey must be a secret reference such as "secret:MSB_API_KEY" (got ${apiKeyRef}).`)
      if (msb === undefined || !msb.startsWith('/'))
        return refuse(
          `compute-microvm.cloud.msb must be the absolute path of the pinned msb 0.8.x binary (got ${msb ?? 'nothing'}); this adapter never looks one up on PATH and never installs one.`,
        )
      if (image === undefined || !digestShape.test(image))
        return refuse(
          `compute-microvm.cloud.image must be an OCI image pinned by digest, \`repository@sha256:<64 hex>\`, carrying the worker at /usr/local/bin/notre (got ${image ?? 'nothing'}); a tag can move between two provisions.`,
        )
      if (coordinatorUrl === undefined)
        return refuse(
          'compute-microvm.cloud.coordinatorUrl is required: the worker inside the sandbox dials it, and the enrollment URL is the coordinator’s own view (often loopback), so the guest would dial itself.',
        )
      const parsed = yield* Effect.try(() => new URL(coordinatorUrl)).pipe(Effect.option)
      if (
        Option.isNone(parsed) ||
        !['ws:', 'wss:', 'http:', 'https:'].includes(parsed.value.protocol) ||
        parsed.value.hostname === '' ||
        parsed.value.hostname === '0.0.0.0' ||
        parsed.value.hostname === '::'
      )
        return refuse(
          `compute-microvm.cloud.coordinatorUrl must be an absolute ws://, wss://, http:// or https:// URL a remote sandbox can reach, not a wildcard address (got ${coordinatorUrl}); a hosted setup uses wss:// or https://.`,
        )

      const services = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path>()
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const pluginScope = yield* Effect.scope
      const home = path.resolve(options.homeRoot ?? '.notrecode-microvm/cloud')
      const env = (apiKey: Redacted.Redacted<string> | undefined) => childEnv({ home, apiKey })
      /** Sandboxes this installation is tearing down: their `exec` exiting is expected, so it raises no health entry. */
      const stopping = new Set<string>()
      const key = resolveSecret(apiKeyRef).pipe(
        Effect.mapError(
          error =>
            new ComputeFailure({
              message: `${apiKeyRef} does not resolve: ${error.message}`,
              hint: `Store the cloud API token where the server can read it (a secret named ${apiKeyRef.slice('secret:'.length)}), then retry.`,
            }),
        ),
      )
      const hint = `The sandbox is on Microsandbox’s cloud: \`notre compute get <machineId>\` shows its handle, and \`msb inspect --remote <name>\` its state. ${configHint}`

      /** The binary must be the pinned release: 0.8.x is what these flags and their remote restrictions were read from. */
      const verifyVersion = (outcome: CliOutcome) =>
        pinnedVersionShape.test(outcome.stdout) && outcome.exitCode === 0
          ? Effect.void
          : Effect.fail(
              new ComputeFailure({
                message: `the msb at ${msb} is not the pinned 0.8.x release (${exitLine(outcome)})`,
                hint: `Point compute-microvm.cloud.msb at an msb 0.8.x binary; this adapter never installs or updates one.`,
              }),
            )
      const version = cli({ msb, args: MicrovmCloudCli.version(), env: env(undefined), timeoutMs: 30_000, what: 'read the msb version', hint }).pipe(
        Effect.flatMap(verifyVersion),
      )
      const handleOf = (handle: string) =>
        Option.match(decodeHandle(handle), {
          onNone: () =>
            Effect.fail(new ComputeFailure({ message: `unreadable managed microVM handle ${handle}`, hint: 'Release the machine and provision a new one.' })),
          onSome: Effect.succeed,
        })

      /**
       * The worker runs as a long-lived child of this plugin: `exec --stream` holds the sandbox's console open, so it
       * lives in the setup scope and dies with the plugin. Its exit is observed — a launch that fails before the worker
       * enrolls is reported to `health.list` instead of only turning into a silent enrollment timeout.
       */
      const launch = (input: {
        readonly name: string
        readonly apiKey: Redacted.Redacted<string>
        readonly token: Redacted.Redacted<string>
        readonly command: ReadonlyArray<string>
      }) =>
        Effect.gen(function* () {
          const child = yield* ChildProcess.make(msb, [...MicrovmCloudCli.exec({ name: input.name, command: input.command })], {
            env: env(input.apiKey),
            extendEnv: false,
            stdin: Stream.encodeText(Stream.make(`${Redacted.value(input.token)}\n`)),
            stdout: 'inherit',
            stderr: 'pipe',
          })
          const [stderr, exitCode] = yield* Effect.all([Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode], {
            concurrency: 'unbounded',
          })
          const code = Number(exitCode)
          if (code === 0 || stopping.has(input.name)) return
          yield* reportHealth({
            source: 'compute-microvm.cloud',
            problem: `the worker of ${input.name} left the managed sandbox (exec exited ${code})`,
            hint: `Release the machine (\`notre compute release <machineId> --confirm\`) and provision again, then look at the sandbox with \`msb inspect --remote ${input.name}\`.`,
            error: `msb exec ${input.name} exited ${code}: ${stderr.trim().split('\n').slice(-3).join(' | ') || 'no output'}`,
          })
        }).pipe(Effect.scoped, Effect.withSpan('microvm cloud worker', { attributes: { sandbox: input.name } }))

      const adapter: ComputeAdapter = {
        info: describeInfo(options, true, null),
        create: input =>
          Effect.gen(function* () {
            const name = MicrovmCloudCli.sandboxName(input.machineId)
            if (!nameShape.test(name))
              return yield* new ComputeFailure({
                message: `machine id ${input.machineId} does not make a sandbox name`,
                hint: 'Machine ids are lower-case letters, digits and dashes; provision again with one.',
              })
            // The handle and its isolation are decided here, before any provider call, so a crash mid-create still names
            // the sandbox a later destroy must remove.
            yield* key
            yield* version

            const handle: Handle = { name, image }
            return { handle: encodeHandle(handle), isolation: cloudIsolation }
          }).pipe(Effect.provideContext(services), Effect.withSpan('microvm cloud create', { attributes: { machineId: input.machineId } })),
        start: input =>
          Effect.gen(function* () {
            const handle = yield* handleOf(input.handle)
            if (!tokenShape.test(Redacted.value(input.token)))
              return yield* new ComputeFailure({
                message: 'the enrollment token has an unexpected shape',
                hint: 'Check that the fleet plugin issues hex tokens (fleet.enroll), then provision again.',
              })
            const apiKey = yield* key
            yield* version
            yield* fs.makeDirectory(home, { recursive: true }).pipe(
              Effect.mapError(
                error =>
                  new ComputeFailure({
                    message: `cannot create this adapter's msb home at ${home}: ${error.message}`,
                    hint: `Point compute-microvm.cloud.homeRoot at a folder the server can write, then retry.`,
                  }),
              ),
            )
            const existing = yield* cli({
              msb,
              args: MicrovmCloudCli.inspect(handle.name),
              env: env(apiKey),
              timeoutMs: callTimeoutMs,
              what: `look for ${handle.name}`,
              hint,
            })
            if (existing.exitCode === 0 && !exactlyLabeled(existing.stdout, input.machineId))
              return yield* new ComputeFailure({
                message: `a sandbox named ${handle.name} already exists on the managed backend and is not machine ${input.machineId}`,
                hint: `Remove it by hand (\`msb rm --remote ${handle.name}\`) if it is outdated, or provision a machine with another id; this adapter never replaces a sandbox it cannot prove it owns.`,
              })
            // Only an exactly labelled match is reused: a replay of this provisioning finds its own sandbox, and never
            // adopts a stranger's. No `--replace`, so a name collision is refused above instead of overwritten.
            if (existing.exitCode !== 0) {
              const created = yield* cli({
                msb,
                args: MicrovmCloudCli.create({
                  name: handle.name,
                  machineId: input.machineId,
                  image: handle.image,
                  cpu: input.spec.cpu,
                  memoryMb: input.spec.memoryMb,
                }),
                env: env(apiKey),
                timeoutMs: callTimeoutMs,
                what: `create the sandbox ${handle.name}`,
                hint,
              })
              if (created.exitCode !== 0)
                return yield* new ComputeFailure({
                  message: `could not create ${handle.name} on the managed backend: ${exitLine(created)}`,
                  hint: `Check the image digest and the API key (\`msb inspect --remote ${handle.name}\`), then provision again. ${configHint}`,
                })
            }
            const command = [
              ...Shell.withUrl([MicrovmCloudCli.worker, 'worker', 'join', '{url}'], coordinatorUrl),
              ...Shell.workerFlags({ machineId: input.machineId, home: workerHome, slots: input.spec.cpu ?? 1, tools, labels: input.spec.labels }),
            ]
            // The worker outlives this step: it runs in the plugin's scope, so the plugin's shutdown ends it.
            yield* launch({ name: handle.name, apiKey, token: input.token, command }).pipe(Effect.forkIn(pluginScope))
          }).pipe(Effect.provideContext(services), Effect.withSpan('microvm cloud start', { attributes: { machineId: input.machineId } })),
        destroy: input =>
          Effect.gen(function* () {
            if (input.handle === null) return
            const handle = yield* handleOf(input.handle)
            const apiKey = yield* key
            stopping.add(handle.name)
            const stop = yield* cli({
              msb,
              args: MicrovmCloudCli.stop({ name: handle.name, timeoutSeconds: stopTimeoutSeconds }),
              env: env(apiKey),
              timeoutMs: callTimeoutMs,
              what: `stop the sandbox ${handle.name}`,
              hint,
            })
            // A sandbox that is already stopped or gone is not a failure; a refusal or a time-out is, so the machine
            // keeps its receipt and the next release retries instead of writing off a VM that may still be running.
            if (stop.exitCode !== 0 && !absentShape.test(stop.stderr))
              return yield* new ComputeFailure({
                message: `could not stop ${handle.name}: ${exitLine(stop)}`,
                hint: `Run \`msb stop --remote ${handle.name}\` by hand to see the backend's answer, then release the machine again.`,
              })
            const removed = yield* cli({
              msb,
              args: MicrovmCloudCli.remove(handle.name),
              env: env(apiKey),
              timeoutMs: callTimeoutMs,
              what: `remove the sandbox ${handle.name}`,
              hint,
            })
            if (removed.exitCode !== 0 && !absentShape.test(removed.stderr))
              return yield* new ComputeFailure({
                message: `could not remove ${handle.name}: ${exitLine(removed)}`,
                hint: `Run \`msb rm --remote ${handle.name}\` by hand to see the backend's answer, then release the machine again.`,
              })
            // Removal is only proven by the backend: a lookup that still finds it, or an answer that says nothing about
            // it, keeps the teardown open.
            const after = yield* cli({
              msb,
              args: MicrovmCloudCli.inspect(handle.name),
              env: env(apiKey),
              timeoutMs: callTimeoutMs,
              what: `verify ${handle.name} is gone`,
              hint,
            })
            if (after.exitCode === 0)
              return yield* new ComputeFailure({
                message: `${handle.name} is still on the managed backend after a stop and a remove`,
                hint: `Look at it (\`msb inspect --remote ${handle.name}\`) and remove it by hand if it is outdated, then release the machine again.`,
              })
            if (ambiguousShape.test(after.stderr))
              return yield* new ComputeFailure({
                message: `could not prove ${handle.name} is gone: ${exitLine(after)}`,
                hint: 'The managed API did not answer. Release the machine again once it does; until then it stays draining.',
              })
          }).pipe(Effect.provideContext(services), Effect.withSpan('microvm cloud destroy', { attributes: { machineId: input.machineId } })),
      }
      return registerAdapter(adapter)
    }),
  })
