import { Array, Clock, Effect, FileSystem, Option, Path, Schema } from 'effect'

/**
 * The scoped re-gate (land-10x R5, owner 2026-12-13: "a refused line must never pay for a full re-gate"). A refusal
 * records the steps it has to see again (red, ended early, untested) and the tip it was judged on; the next gate of the
 * same branch reruns those steps, plus the steps whose declared inputs the fix itself touches, and reuses the rest. The
 * fix is the difference between the refused tip merged onto today's main and the tree staged now, so main's own moves
 * never count as the line's (main-check owns them), and a requeue that only rebased reruns the red steps alone.
 */

/** The steps `land-git.sh` runs, in its order. */
const steps = ['typecheck', 'lint', 'fmt', 'regen', 'map', 'features', 'tests', 'system'] as const
type GateStep = (typeof steps)[number]

const codeTrees = [
  'verification/acceptance',
  'verification/evals',
  'deploy',
  'docs/src',
  'docs/test',
  'docs/guide',
  'plugins',
  'apps',
  'packages',
  'poc',
  'verification/src',
  'tooling',
]
const formattedTrees = ['packages', 'plugins', 'apps', 'verification', 'poc', 'tooling', 'plans', 'deploy', 'README.md', 'AGENTS.md']
const registryTrees = ['apps', 'packages', 'plugins', 'verification', '.agents/skills/verify-notrecode/references/feature-map.md']

/**
 * What each step reads, as `tooling/land/gates.ts` declares it (duplicated on purpose: a plugin must not import
 * tooling). The lint row adds `plans`, which `plans:check` reads; the tests and system rows are the code trees.
 */
const stepPaths = {
  typecheck: codeTrees,
  lint: [...codeTrees, 'plans', '.oxlintrc.json', 'knip.jsonc'],
  fmt: [...formattedTrees, '.oxfmtrc.json'],
  regen: ['packages', 'apps', 'plugins', 'docs', 'verification', 'tooling/regen'],
  map: registryTrees,
  features: [...registryTrees, 'VISION.md', 'docs/catalog'],
  tests: codeTrees,
  system: codeTrees,
} satisfies Record<GateStep, ReadonlyArray<string>>

/** A fix through one of these moves the toolchain or the workspace: nothing earned on the refused tree still holds. */
const toolchain = ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.node-version', 'vitest.config.ts', 'tsconfig.json', 'tsconfig.base.json']

/** The files oxlint reads and oxfmt formats, by extension. */
const linted = /\.(?:[cm]?[jt]sx?)$/u
const formatted = /\.(?:[cm]?[jt]sx?|json|jsonc|md|css|ya?ml)$/u

export const RegateRecord = Schema.Struct({
  branch: Schema.String,
  /** The line's tip the refusal judged (`origin/<branch>` at the refused gate). */
  tip: Schema.String,
  /** The steps the next gate has to run again: red, ended by fail-fast, untested or never finished. */
  rerun: Schema.Array(Schema.String),
  /** The unit and system test files that failed, so a rebase-only requeue reruns exactly those. */
  failing: Schema.Array(Schema.String),
  /** Epoch seconds of the refusal: a record older than the TTL scopes nothing. */
  at: Schema.Number,
})
export type RegateRecord = typeof RegateRecord.Type

interface RegatePlan {
  readonly mode: 'full' | 'scoped' | 'rebase-only'
  readonly why: string
  readonly run: ReadonlyArray<string>
  readonly reuse: ReadonlyArray<string>
  /** Steps that run on the changed files alone (lint, fmt): green on the refused tree, touched by the fix. */
  readonly scoped: ReadonlyArray<string>
  /** Every path the fix changed. */
  readonly fix: ReadonlyArray<string>
  /** Changed files lint checks alone (empty: the whole lint step, or no lint run). */
  readonly lintFiles: ReadonlyArray<string>
  /** Changed files fmt checks alone (empty: the whole fmt step, or no fmt run). */
  readonly fmtFiles: ReadonlyArray<string>
  /** Test files the step runs on top of the selection: the ones the refusal saw fail. */
  readonly testFiles: ReadonlyArray<string>
}

const full = (why: string): RegatePlan => ({ mode: 'full', why, run: [...steps], reuse: [], scoped: [], fix: [], lintFiles: [], fmtFiles: [], testFiles: [] })

const under = (declared: string, file: string) => file === declared || file.startsWith(`${declared}/`)

/** The single-quoted shell word for one value. */
const quoted = (value: string) => `'${value.replaceAll("'", "'\\''")}'`

/** The re-gate's decisions, as functions of a record and the fix's changed paths. */
export class RegateScope {
  static steps: ReadonlyArray<string> = steps

  /** True when one changed path is a declared path or lies under one (whole segments, no globs). */
  static touches(declared: ReadonlyArray<string>, changed: ReadonlyArray<string>) {
    return Array.some(changed, file => Array.some(declared, path => under(path, file)))
  }

  static plan(input: { readonly record: RegateRecord; readonly fixPaths: ReadonlyArray<string> }): RegatePlan {
    const { record } = input
    const fix = Array.filter(input.fixPaths, file => file !== '')
    const known = Array.filter(record.rerun, step => RegateScope.steps.includes(step))
    if (known.length !== record.rerun.length) return full(`the refusal named a step this gate does not know (${record.rerun.join(',')})`)
    const testFiles = record.rerun.includes('tests') || record.rerun.includes('system') ? record.failing : []
    if (Array.isReadonlyArrayEmpty(fix)) {
      return {
        mode: 'rebase-only',
        why: `the line did not change since its refusal at ${record.tip.slice(0, 12)}: only the red steps run`,
        run: known,
        reuse: Array.filter(RegateScope.steps, step => !known.includes(step)),
        scoped: [],
        fix: [],
        lintFiles: [],
        fmtFiles: [],
        testFiles,
      }
    }
    const moved = Array.filter(fix, file => toolchain.includes(file))
    if (!Array.isReadonlyArrayEmpty(moved)) return full(`the fix changes ${moved.join(',')}`)
    const run = Array.filter(steps, step => known.includes(step) || RegateScope.touches(stepPaths[step], fix))
    const scopedLint = run.includes('lint') && !known.includes('lint')
    const scopedFmt = run.includes('fmt') && !known.includes('fmt')

    return {
      mode: 'scoped',
      why: `fix of ${String(fix.length)} file(s) since the refusal at ${record.tip.slice(0, 12)}`,
      run,
      reuse: Array.filter(RegateScope.steps, step => !Array.some(run, ran => ran === step)),
      scoped: [...(scopedLint ? ['lint'] : []), ...(scopedFmt ? ['fmt'] : [])],
      fix,
      lintFiles: scopedLint ? Array.filter(fix, file => linted.test(file) && RegateScope.touches(codeTrees, [file])) : [],
      fmtFiles: scopedFmt ? Array.filter(fix, file => formatted.test(file) && RegateScope.touches(formattedTrees, [file])) : [],
      testFiles,
    }
  }

  /** `KEY='value'` lines `land-git.sh` evaluates; lists are space-separated (no path in this repo has a space). */
  static shell(plan: RegatePlan, base: string) {
    return [
      `REGATE_MODE=${quoted(plan.mode)}`,
      `REGATE_WHY=${quoted(plan.why)}`,
      `REGATE_BASE=${quoted(base)}`,
      `REGATE_RUN=${quoted(plan.run.join(' '))}`,
      `REGATE_REUSE=${quoted(plan.reuse.join(' '))}`,
      `REGATE_SCOPED=${quoted(plan.scoped.join(' '))}`,
      `REGATE_FIX=${quoted(plan.fix.join(' '))}`,
      `REGATE_LINT_FILES=${quoted(plan.lintFiles.join(' '))}`,
      `REGATE_FMT_FILES=${quoted(plan.fmtFiles.join(' '))}`,
      `REGATE_TEST_FILES=${quoted(plan.testFiles.join(' '))}`,
    ].join('\n')
  }

  static fullShell(why: string) {
    return RegateScope.shell(full(why), '')
  }
}

/** One record per branch, as JSON, in a folder on the lander. */
export const makeRegateStore = Effect.fnUntraced(function* (input: { readonly directory: string; readonly ttlSeconds: number }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(input.directory, { recursive: true })
  const file = (branch: string) => path.join(input.directory, `${branch.replaceAll('/', '_')}.json`)
  const decode = Schema.decodeUnknownOption(Schema.fromJsonString(RegateRecord))

  /** The branch's record, or why there is none: a missing, expired or unreadable record adds nothing to a gate. */
  const lookup = Effect.fn('regate store lookup')(function* (branch: string) {
    if (!(yield* fs.exists(file(branch)).pipe(Effect.orElseSucceed(() => false)))) return { _tag: 'Missing' } as const
    const text = yield* fs.readFileString(file(branch)).pipe(Effect.option)
    const record = Option.filter(Option.flatMap(text, decode), found => found.branch === branch)
    if (Option.isNone(record)) return { _tag: 'Unreadable' } as const
    if (Math.floor((yield* Clock.currentTimeMillis) / 1000) - record.value.at > input.ttlSeconds) return { _tag: 'Expired' } as const

    return { _tag: 'Found', record: record.value } as const
  })

  const read = Effect.fn('regate store read')(function* (branch: string) {
    const found = yield* lookup(branch)

    return found._tag === 'Found' ? Option.some(found.record) : Option.none<RegateRecord>()
  })

  const write = Effect.fn('regate store write')(function* (record: Omit<RegateRecord, 'at'>) {
    const at = Math.floor((yield* Clock.currentTimeMillis) / 1000)
    const target = file(record.branch)
    yield* fs.writeFileString(`${target}.tmp`, `${JSON.stringify({ ...record, at })}\n`)
    yield* fs.rename(`${target}.tmp`, target)
  })

  const clear = Effect.fn('regate store clear')(function* (branch: string) {
    yield* fs.remove(file(branch), { force: true })
  })

  return { lookup, read, write, clear }
})
