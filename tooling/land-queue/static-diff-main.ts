import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { Console, Effect, FileSystem, Option, Path, Runtime, Schema } from 'effect'
import { type Scan, type StaticStep, StaticDiff } from './static-diff.ts'

/**
 * `node tooling/land-queue/static-diff-main.ts --step <step> --output <file> (--base <sha> --state <dir> | --base-output
 * <file>) [--verdict red|green|unknown] [--root <dir>] [--emit text|json]` (M3,
 * `research/lead-tools/refusal-2pct/briefs/static-new-diagnostics.md`): what a static gate step should decide for one line, next to
 * the verdict the gate took today.
 *
 * The base's set comes from the per-sha base-status record C1 writes (`<state>/base-status/<sha>.json`, the file
 * `plugins/integration-queue/src/base-status.ts` documents) or from a captured base output (`--base-output`, what a
 * preview or a lander that kept the base's run passes). The step's own output is the gate's log: a raw run, or the
 * wrapper the result cache writes around it.
 *
 * Exit: 0 pass, 1 refuse, 3 unknown (the caller keeps today's behaviour — the printed shadow line says which), 2 usage.
 * Unknown is never 0: a scan this tool cannot read whole must not wave a red step through.
 *
 * `--findings` is the writer's side: with no base it prints one `step<TAB>path<TAB>rule<TAB>message` line per finding of
 * the step's output and exits 0, so a main-check run can store what the next gate subtracts. A scan the parser cannot read
 * whole prints nothing and says why on stderr: a record holding no diagnostic for the step is unknown, never green.
 */

const usage = `node tooling/land-queue/static-diff-main.ts --step <step> --output <file> [--base <sha> --state <dir> | --base-output <file>] [flags]

  --step <step>            one of: ${StaticDiff.steps.join(', ')}
  --output <file>          the step's captured output (a raw run, or the gate's result-cache wrapper)
  --base <sha>[,<sha>…]    the base sha, then its first-parent ancestors: the nearest record decides (needs --state)
  --state <dir>            the queue state folder holding base-status/ (from landq.conf, never guessed)
  --base-output <file>     the base's captured output instead of a record
  --findings               print the step's own findings (one step<TAB>path<TAB>rule<TAB>message line each) and exit 0
  --verdict <v>            the gate's own verdict for the step: red, green or unknown
  --root <dir>             the checkout root paths normalize against (default: none, so paths stay repo-relative)
  --emit <format>          text (default) or json

Exit: 0 pass, 1 refuse, 3 unknown (keep today's behaviour), 2 usage.`

class UsageError extends Schema.TaggedError<UsageError>()('UsageError', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 2
  override readonly [Runtime.errorReported] = false
}

class Refused extends Schema.TaggedError<Refused>()('Refused', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 1
  override readonly [Runtime.errorReported] = false
}

class Unknown extends Schema.TaggedError<Unknown>()('Unknown', { message: Schema.String }) {
  override readonly [Runtime.errorExitCode] = 3
  override readonly [Runtime.errorReported] = false
}

type Verdict = 'red' | 'green' | 'unknown'

interface Args {
  readonly step: StaticStep
  readonly output: string
  readonly base: string | undefined
  readonly state: string | undefined
  readonly baseOutput: string | undefined
  readonly verdict: Verdict | undefined
  readonly root: string
  readonly emit: 'text' | 'json'
  readonly findings: boolean
}

const isVerdict = (value: string): value is Verdict => value === 'red' || value === 'green' || value === 'unknown'

interface Parsed {
  readonly args?: Args
  readonly why?: string
}

const parseArgs = (argv: ReadonlyArray<string>): Parsed => {
  const flags = new Map<string, string>()
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index] ?? ''
    if (!arg.startsWith('--')) return { why: `unexpected argument ${arg}` }
    const name = arg.slice(2)
    if (name === 'findings') {
      flags.set(name, '1')
      continue
    }
    const value = argv[index + 1]
    if (value === undefined || value.startsWith('--')) return { why: `--${name} needs a value` }
    flags.set(name, value)
    index++
  }
  const stepText = flags.get('step') ?? ''
  const step = StaticDiff.steps.find(name => name === stepText)
  if (step === undefined) return { why: `--step must be one of: ${StaticDiff.steps.join(', ')}` }
  const output = flags.get('output')
  if (output === undefined) return { why: "--output names the step's captured output file" }
  const base = flags.get('base')
  const baseOutput = flags.get('base-output')
  const state = flags.get('state')
  const findings = flags.has('findings')
  if (base === undefined && baseOutput === undefined && !findings)
    return { why: "--base <sha> with --state <dir>, or --base-output <file>: a comparison needs the base's set (or --findings)" }
  if (base !== undefined && baseOutput !== undefined) return { why: 'give one base: --base or --base-output, not both' }
  if (base !== undefined && state === undefined) return { why: '--base needs --state <dir>, the queue state folder holding base-status/' }
  const verdictText = flags.get('verdict')
  if (verdictText !== undefined && !isVerdict(verdictText)) return { why: '--verdict must be red, green or unknown' }
  const emit = flags.get('emit') ?? 'text'
  if (emit !== 'text' && emit !== 'json') return { why: '--emit must be text or json' }

  return {
    args: {
      step,
      output,
      base,
      state,
      baseOutput,
      verdict: verdictText !== undefined && isVerdict(verdictText) ? verdictText : undefined,
      root: flags.get('root') ?? '',
      emit,
      findings,
    },
  }
}

/** The record's diagnostics as C1 writes them: one array of `file rule message` strings, line numbers already stripped. */
const BaseRecord = Schema.Struct({ sha: Schema.String, diagnostics: Schema.Array(Schema.String) })
const decodeRecord = Schema.decodeUnknownOption(Schema.fromJsonString(BaseRecord))

/** The record of a sha, by its full name or a prefix of at least seven characters; none when nothing answers. */
const readRecord = Effect.fn('base status record diagnostics')(function* (state: string, sha: string) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const folder = path.join(state, 'base-status')
  const names = yield* fs.readDirectory(folder).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
  const match =
    sha.length < 7 ? undefined : names.find(name => name.endsWith('.json') && (name.startsWith(sha) || sha.startsWith(name.slice(0, -'.json'.length))))
  if (match === undefined) return Option.none<ReadonlyArray<string>>()
  const text = yield* fs.readFileString(path.join(folder, match)).pipe(Effect.option)

  return Option.flatMap(text, decodeRecord).pipe(Option.map(record => record.diagnostics))
})

const readText = Effect.fn('static-diff read step output')(function* (file: string) {
  const fs = yield* FileSystem.FileSystem

  return yield* fs.readFileString(file).pipe(Effect.option)
})

/** The nearest record on main's first-parent chain (tip first) and how many commits below the tip it sits. */
const nearestRecord = Effect.fn('static-diff nearest base record')(function* (state: string, chain: ReadonlyArray<string>) {
  for (const [depth, sha] of chain.entries()) {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the nearest record wins, so the walk stops at the first
    const diagnostics = yield* readRecord(state, sha)
    if (Option.isSome(diagnostics)) return Option.some({ sha, depth, diagnostics: diagnostics.value })
  }

  return Option.none()
})

const baseOf = Effect.fn('static-diff base set')(function* (args: Args) {
  if (args.base !== undefined) {
    const chain = args.base.split(',').filter(sha => sha !== '')
    const tip = chain[0] ?? ''
    const found = yield* nearestRecord(args.state ?? '', chain)
    if (Option.isNone(found))
      return {
        base: StaticDiff.noBase(tip, `no base-status record for ${tip} under ${args.state ?? ''}/base-status: the base's ${args.step} set is unknown`),
        below: '',
      }

    return {
      base: StaticDiff.baseFromRecord({ step: args.step, sha: found.value.sha, diagnostics: found.value.diagnostics }),
      below:
        found.value.depth === 0
          ? ''
          : ` (record of ${found.value.sha.slice(0, 12)}, ${String(found.value.depth)} commit${found.value.depth === 1 ? '' : 's'} below the base)`,
    }
  }
  const text = yield* readText(args.baseOutput ?? '')
  if (Option.isNone(text)) return { base: StaticDiff.noBase('', `the base's captured output ${args.baseOutput ?? ''} does not exist`), below: '' }

  return { base: StaticDiff.baseFromScan({ scan: StaticDiff.scanOf(args.step, text.value, { root: args.root }) }), below: '' }
})

const program = Effect.gen(function* () {
  if (process.argv.slice(2).includes('--help')) {
    yield* Console.log(usage)
    return
  }
  const parsed = parseArgs(process.argv.slice(2))
  if (parsed.args === undefined) return yield* new UsageError({ message: `${parsed.why ?? 'invalid arguments'}\n\n${usage}` })
  const args = parsed.args

  const candidateText = yield* readText(args.output)
  const candidate: Scan = Option.isSome(candidateText)
    ? StaticDiff.scanOf(args.step, candidateText.value, { root: args.root })
    : { fingerprints: [], red: false, complete: false, why: `the step's output file ${args.output} does not exist: the step did not run` }
  if (args.findings) {
    if (!candidate.complete) yield* Console.error(`static-diff ${args.step}: ${candidate.why}; its findings are unknown, so the record holds none`)
    const rows = StaticDiff.renderFindings(args.step, candidate.fingerprints)
    if (rows !== '') yield* Console.log(rows)
    return
  }
  const resolved = yield* baseOf(args)
  const decided = StaticDiff.decide({ step: args.step, candidate, base: resolved.base, verdict: args.verdict })
  const decision = { ...decided, why: `${decided.why}${resolved.below}` }

  yield* Console.log(args.emit === 'json' ? JSON.stringify(StaticDiff.renderJson(decision), null, 2) : StaticDiff.renderText(decision).trimEnd())

  if (decision.decision === 'pass') return
  if (decision.decision === 'refuse') return yield* new Refused({ message: `static-diff ${args.step}: refuse — ${decision.why}` })

  return yield* new Unknown({ message: `static-diff ${args.step}: unknown — ${decision.why}; keep today's behaviour: ${decision.fallback}` })
})

if (import.meta.main)
  program.pipe(
    Effect.catchTag('UsageError', error => Console.error(error.message).pipe(Effect.andThen(Effect.fail(error)))),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  )
