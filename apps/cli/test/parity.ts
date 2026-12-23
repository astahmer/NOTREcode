import { Config, Effect, FileSystem, Option, Path, Schema } from 'effect'
import { type CliResult, type CliRunOptions, runCliIn, startCli } from '@notrecode/cli-testing'
import type { Scratch } from '@notrecode/cli-testing/scratch'
import { scrub, writeRecording } from '@notrecode/cli-testing/scrub'

/**
 * Recording helpers shared by the parity tests: `NOTRECODE_RENDER_BASELINE=1` captures the expected transcript under
 * `apps/cli/artifacts/render-parity/`, anything else compares against it, and mismatches are collected instead of thrown
 * so one run reports every command that drifted.
 */
const recordedIds = [
  /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu,
  /\b(?:trg|fire|env|cp|ckp|scan|rpt|report)_[0-9A-Za-z_-]+/gu,
  /\bn:[0-9a-z-]{6,}/gu,
]

/**
 * A run or thread id as a list prints it now: its first 8 characters (`6fa197dc`), because a whole id is 36 cells and a
 * row of them cannot fit a terminal. Each pattern keeps the cells around the id, so the columns stay where a reader sees
 * them, and each is anchored where such an id actually sits — the first column of a row, the column before a stamp, a
 * follow header — so a commit hash, a plan identity or a plugin version keeps its own spelling.
 */
const maskShortIds = (text: string) =>
  text
    .replace(/(^| {2})([0-9a-f]{8})(?= {2})/gmu, (_whole, lead: string) => `${lead}<id>`)
    .replace(/(^| {2})([0-9a-f]{8})(?= {2}\d{4}-\d{2}-\d{2}T)/gmu, (_whole, lead: string) => `${lead}<id>`)
    .replace(/(?<=· thread )[0-9a-f]{8}/gu, '<id>')
    .replace(/(?<=\brun )[0-9a-f]{8}(?![-0-9a-f])/gu, '<id>')

/**
 * A run's activity journal follows commit time, and a review decision that lands late commits after the turn's close,
 * so the same turn can record `step:3:review` before or after `step:3:close`. Sort the entries by name: the baseline
 * checks what the command prints, not how the scheduler interleaved two independent activities.
 */
const sortActivities = (text: string) =>
  text.replace(/("activities": \[\n)([\s\S]*?)(\n(\s*)\])/u, (_whole, head: string, body: string, tail: string) => {
    const entries = body.split(/,(?=\n\s*\{)/u)
    return `${head}${[...entries].sort((left, right) => left.trim().localeCompare(right.trim())).join(',')}${tail}`
  })

/**
 * A content hash, masked to the width it had: a plugin version (`1.0.0+811c9dc5`) carries one, and `plugins list` pads
 * its version column, so a shorter placeholder would leave the baseline's columns misaligned against what a reader sees.
 */
const maskedHash = (hash: string) => `<${'h'.repeat(Math.max(hash.length - 2, 0))}>`

/**
 * A run's pin names the plugin generation it started with, one row per loaded built-in: the plugin set again, so a
 * built-in that lands moved the baseline. Keep the pin's shape (an array of strings) and drop what it enumerated.
 */
const maskPinPlugins = (text: string) =>
  text.replace(
    /("pin": \{\n\s*"identity": "[^"]*",\n\s*"plugins": \[)\n[\s\S]*?\n(\s*)\]/u,
    (_whole, head: string, indent: string) => `${head}\n${indent}  "<plugin>"\n${indent}]`,
  )

const normalize = (text: string, dirs: Scratch) =>
  scrub({
    text: sortActivities(
      maskPinPlugins(
        recordedIds
          // The root goes first: a checkout whose own path holds an id (a fleet run directory, `<snapshot>.<uuid>`) would
          // otherwise lose that id to `<id>` and keep the rest of its path in the transcript.
          .reduce(
            (current, pattern) => current.replace(pattern, match => `<${match.includes('_') ? match.split('_')[0] : 'id'}>`),
            maskShortIds(text.replaceAll(dirs.root, '<root>')),
          )
          .replace(/"since": "[0-9a-f]+:\d+"/gu, '"since": "<cursor>"')
          .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/gu, '<time>')
          .replace(/fingerprint [0-9a-f]{8,}/gu, 'fingerprint <hash>')
          // Content hashes name what a build composed (a plugin version's `+<hash>`, a run's pinned plan identity), not what
          // a command prints: a baseline that recorded them moved whenever any built-in's code changed.
          .replace(/(\d+\.\d+\.\d+)\+([0-9a-f]{8,})/gu, (_whole, version: string, hash: string) => `${version}+${maskedHash(hash)}`)
          // `plugins info` prints the hash of the installed files: a test's own plugin source, which a renamed import moves.
          .replace(/^(integrity +sha256-)([0-9a-f]{64})\b/gmu, (_whole, label: string, hash: string) => `${label}${maskedHash(hash)}`)
          .replace(/"identity":\s*"([0-9a-f]{8,})"/gu, (_whole, hash: string) => `"identity": "${maskedHash(hash)}"`)
          .replace(/\b1\d{12}\b/gu, '<ms>')
          // A pack records when it was installed (`installedAt`, epoch ms) and `packs list` prints that day: a baseline
          // recorded yesterday moved today, so the day is the harness's, not the pack's.
          .replace(/\b(installed|installedAt:?)\s\d{4}-\d{2}-\d{2}\b/gu, (_whole, word: string) => `${word} <date>`),
      ),
    ),
  })

const baselineDirectory = Path.Path.pipe(Effect.map(path => path.resolve(import.meta.dirname, '..', 'artifacts', 'render-parity')))

/** `NOTRECODE_RENDER_BASELINE`: `1` records every case, a comma-separated list records those names only. */
const captureMode = Config.option(Config.String('NOTRECODE_RENDER_BASELINE')).pipe(
  Effect.map(option => Option.getOrElse(option, () => '')),
  Effect.orElseSucceed(() => ''),
)

/**
 * The terminal width at which a row holding the temp root wraps exactly where it would at 80 columns with `<root>` in its
 * place: the root's length depends on TMPDIR, and the baseline records `<root>`.
 */
const widthAsRecorded = (dirs: Scratch) => 80 + dirs.root.length - '<root>'.length

/** Records (`NOTRECODE_RENDER_BASELINE=1`) or compares one command's transcript; mismatches are collected, not thrown. */
export const parityRecorder = (dirs: Scratch, env: Readonly<Record<string, string>> = {}, options: { readonly builtins?: ReadonlyArray<string> } = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const capture = yield* captureMode
    const directory = yield* baselineDirectory
    yield* fs.makeDirectory(directory, { recursive: true })

    const mismatches: Array<string> = []
    const pinned: Pick<CliRunOptions, 'builtins'> = options.builtins === undefined ? {} : { builtins: options.builtins }
    /** `layout.printsRoot`: the command lays out a row holding the temp root, so it runs at `widthAsRecorded`. */
    const check = (name: string, args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}, layout: { readonly printsRoot?: boolean } = {}) =>
      Effect.gen(function* () {
        const result: CliResult = yield* runCliIn({
          home: dirs.home,
          project: dirs.project,
          args,
          columns: layout.printsRoot === true ? widthAsRecorded(dirs) : undefined,
          env: { ...env, ...extra },
          ...pinned,
        })
        // `--yes` is the generated command's confirmation, not part of what it prints: a baseline recorded from a
        // hand-written command that never asked reads the same.
        const shown = args.filter(arg => arg !== '--yes')
        const text = normalize(
          [
            `$ notre ${shown.map(arg => (/\s/u.test(arg) ? `'${arg}'` : arg)).join(' ')}`,
            result.output,
            result.failure === undefined ? '' : `[exit ${result.exitCode}] ${result.failure.message}\n`,
          ].join('\n'),
          dirs,
        )
        const file = path.join(directory, `${name}.txt`)
        // `1` records every case (from the hand-written commands, before deleting them); a list of names records those.
        if (capture === '1' || capture.split(',').includes(name)) yield* writeRecording({ file, text })
        else {
          const baseline = yield* fs.readFileString(file)
          if (baseline !== text) mismatches.push(`${name}\n--- baseline\n${baseline}\n--- now\n${text}`)
        }

        return result
      })
    return { check, mismatches }
  })

export const notre = (dirs: Scratch, args: ReadonlyArray<string>, env: Readonly<Record<string, string>> = {}) =>
  runCliIn({ home: dirs.home, project: dirs.project, args, env })

export const firstId = (text: string) => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/u.exec(text)?.[0] ?? '<none>'

/** The token a parity server accepts: `server.tokens` names `secret:ME`, this environment variable resolves it. */
const tokenVariable = 'NOTRECODE_SECRET_ME'
const tokenValue = 'me-token'

/** A config document as the runtime reads it: JSON values, so a merge keeps every key it does not name. */
const JsonDocument = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json))
type JsonDocument = typeof JsonDocument.Type

/**
 * `<home>/config.json` with the server section a parity run needs (the other keys stay): one `secret:ME` token and
 * `options.expose`, so the local call and the remote call see the same participant and the same served operations. A
 * missing or unreadable file starts from `{}` (the server would refuse broken JSON anyway).
 */
const withServerConfig = (dirs: Scratch, expose: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const file = path.join(dirs.home, 'config.json')
    const text = yield* fs.readFileString(file).pipe(Effect.orElseSucceed(() => '{}'))
    const empty: JsonDocument = {}
    const config: JsonDocument = Option.getOrElse(Schema.decodeUnknownOption(JsonDocument)(text === '' ? '{}' : text), (): JsonDocument => empty)
    const existing = config['server']
    const server: JsonDocument = Schema.is(Schema.Record(Schema.String, Schema.Json))(existing) ? existing : {}
    yield* fs.writeFileString(
      file,
      JSON.stringify(
        {
          ...config,
          server: { ...server, tokens: [{ token: 'secret:ME', participant: { id: 'me', kind: 'human' } }], expose: [...expose] },
        },
        null,
        2,
      ),
    )
  })

/** The arguments with the `--remote-url <url>` pair dropped, so both sides show one command line. */
const withoutRemotePair = (args: ReadonlyArray<string>, url: string) => {
  const shown: Array<string> = []
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--remote-url' && args[index + 1] === url) {
      index += 1
      continue
    }
    if (arg !== undefined) shown.push(arg)
  }
  return shown
}

/**
 * One `notre serve --port 0` for the scratch home, serving `options.expose` to the `secret:ME` token; `check` runs a
 * command locally and with `--remote-url <url>`, and both must print the same transcript (ids, paths, times and the url
 * normalized). A command whose remote answer names something this machine has no counterpart for passes that line as
 * `remoteOnly`, so the difference is stated where it happens instead of hidden in a looser comparison. The server, and
 * any process supervisor a case started in that home, stop with the caller's scope.
 */
export const remoteParity = (dirs: Scratch, options: { readonly expose: ReadonlyArray<string>; readonly env?: Record<string, string> }) =>
  Effect.gen(function* () {
    yield* withServerConfig(dirs, options.expose)
    const env = { ...options.env, [tokenVariable]: tokenValue }
    const server = yield* startCli({ home: dirs.home, project: dirs.project, args: ['serve', '--port', '0'], env })
    const url = yield* server.nextLine
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* () {
        yield* server.stop
        // `processes start` leaves a supervisor behind on the env it was started with; stop it before its home goes away.
        yield* Effect.ignore(notre(dirs, ['ops', 'run', 'processes.shutdown', '{"confirm":true}'], env))
      }),
    )

    const mismatches: Array<string> = []
    /*
     * `remoteOnly` is a line only the remote run prints: a server-side answer about something this machine cannot
     * mirror (`threads new` over `--remote-url` names the project the server filed the thread under). Every other line
     * still has to match, and the call site says why the difference is the answer rather than a defect.
     */
    const check = (name: string, args: ReadonlyArray<string>, extra: Readonly<Record<string, string>> = {}, remoteOnly?: RegExp) =>
      Effect.gen(function* () {
        const run = (overRemote: boolean) =>
          runCliIn({
            home: dirs.home,
            project: dirs.project,
            args: overRemote ? [...args, '--remote-url', url] : args,
            env: { ...env, ...extra },
          })
        const transcript = (result: CliResult) =>
          normalize(
            [
              `$ notre ${withoutRemotePair(args, url)
                .map(arg => (/\s/u.test(arg) ? `'${arg}'` : arg))
                .join(' ')}`,
              result.output,
              result.failure === undefined ? '' : `[exit ${result.exitCode}] ${result.failure.message}\n`,
            ]
              .join('\n')
              .replaceAll(url, '<url>'),
            dirs,
          )
        const local = yield* run(false)
        const remote = yield* run(true)

        const [here, there] = [transcript(local), transcript(remote)]
        const compared = remoteOnly === undefined ? there : there.replace(remoteOnly, '')
        // The stated line is part of the case: a remote run that stops printing it leaves a stale whitelist, not a pass.
        if (remoteOnly !== undefined && compared === there)
          mismatches.push(`${name}\n--- remote\n${there}\n--- expected a remote-only line matching ${String(remoteOnly)}`)
        if (here !== compared) mismatches.push(`${name}\n--- local\n${here}\n--- remote\n${compared}`)
        return { local, remote }
      })
    return { check, mismatches, url }
  })
