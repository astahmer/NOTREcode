/* oxlint-disable antislop/no-export-bag -- the matrix's pure data half: the unit test, the probe, the periodic check and the CI test each read a different few of these rows, verdicts and judges; a class would only nest every caller one level deeper. */
import { Option, Schema } from 'effect'

/**
 * The any-plugin-off matrix (owner golden rule, 2026-12-04): every built-in can be turned off, alone or with others, and
 * what remains still answers on every surface. This module is the data half — which configurations exist, what turning
 * one off really switches off, how one surface's outcome is judged and how a row reads in the report — so its unit test
 * decides all of it without spawning anything. `probe.ts` is the process half.
 */

/**
 * The surfaces a row is driven through, in the order the report lists them. `recover` is the way back: `notre plugins enable`
 * on the row's first asked id must work, or every guided refusal above points at a command that cannot run. `reads` is every
 * query that takes no input, asked of the served row: one that answers on the defaults and fails here depends on a plugin
 * the row turned off.
 */
const surfaces = ['help', 'doctor', 'serve', 'reads', 'web', 'mcp', 'tui', 'recover'] as const
export type Surface = (typeof surfaces)[number]

/**
 * How one surface answered. `ok`: it works. `guided`: it refused, but said why and named the next step (a command to
 * copy) — the honest answer when the row turned off the plugin that serves it. `broken`: a crash, a stack, a blank page,
 * a hang, or a refusal with no way forward.
 */
type Verdict = 'ok' | 'guided' | 'broken'

export interface Outcome {
  readonly verdict: Verdict
  /** One line: what the surface showed, enough to name the failure without the log. */
  readonly note: string
}

export interface Row {
  /** `baseline`, `off:<id>`, `off:<a>+<b>`, `raw:<id>`, `group:<n>`, `optional-off`, `all-off` or `live:<id>`. */
  readonly id: string
  /** The built-ins the person asked to turn off. */
  readonly off: ReadonlyArray<string>
  /**
   * `raw` rows turn off only `off`, as a hand-edited `config.json` does: whatever requires them stays on, so the row shows
   * whether a `requires` edge is a real dependency (the dependent breaks) or one that could be optional (it still works).
   */
  readonly raw?: true
  /**
   * `live` rows boot the defaults and turn `off` off through the running server (`plugins.disable` with its dependents,
   * make-before-break), then read the page that server serves: the path a person takes from the Plugins page.
   */
  readonly live?: true
}

/**
 * The pairwise sample the brief names: the plugins every other surface leans on (threads, the agent loop, the web app
 * and its sign-in, the dock layout under the web shell, the jj workspace, config). Ids as `notre plugins list` prints them.
 */
const corePairIds = ['threads', 'agent-loop', 'web-app', 'web-auth', 'docklayout', 'workspace', 'config'] as const

/**
 * Twenty groups of eight, drawn with a fixed seed: the same on every run of the same distribution, so a red names a row
 * that can be run again. They find what neither a single plugin nor a core pair shows.
 */
const groupsOf = (ids: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => {
  let state = 20_261_223
  const next = (below: number) => {
    state = (Math.imul(state, 1_103_515_245) + 12_345) & 0x7fffffff
    return (state >>> 8) % below
  }
  const drawn = () => {
    const left = [...ids]
    return Array.from({ length: 8 }, () => left.splice(next(left.length), 1)).flat()
  }
  return ids.length <= 8 ? [] : Array.from({ length: 20 }, drawn)
}

/**
 * Every configuration of the full matrix: the defaults, each enabled built-in alone, the core pairs, each core plugin off
 * by hand with its dependents left on, twenty groups of eight by hand, every built-in but the core ones (by hand, so a core plugin that requires an optional one shows it), every built-in,
 * and each enabled built-in turned off while the server runs.
 */
export const matrixRows = (enabledIds: ReadonlyArray<string>): ReadonlyArray<Row> => {
  const singles = enabledIds.map(id => ({ id: `off:${id}`, off: [id] }))
  const core: ReadonlyArray<string> = corePairIds.filter(id => enabledIds.includes(id))
  const pairs = core.flatMap((first, index) => core.slice(index + 1).map(second => ({ id: `off:${first}+${second}`, off: [first, second] })))
  const raw = core.map(id => ({ id: `raw:${id}`, off: [id], raw: true as const }))
  const groups = groupsOf(enabledIds).map((off, index) => ({ id: `group:${index + 1}`, off, raw: true as const }))
  const optional = { id: 'optional-off', off: enabledIds.filter(id => !core.includes(id)), raw: true as const }
  const live = enabledIds.map(id => ({ id: `live:${id}`, off: [id], live: true as const }))
  return [{ id: 'baseline', off: [] }, ...singles, ...pairs, ...raw, ...groups, optional, { id: 'all-off', off: [...enabledIds] }, ...live]
}

/**
 * The rows CI runs on every push (`verification/test/plugin-off.system.test.ts`): the defaults, a leaf nothing requires,
 * a core plugin whose refusal names its dependents, the web sign-in, one group of eight, and every built-in off. The full matrix is the
 * periodic check `plugins/any-off`.
 */
export const fastRowIds = ['baseline', 'off:activity', 'off:web-auth', 'off:docklayout', 'group:1', 'all-off'] as const

/**
 * The surfaces of the CI rows measured broken today, each with the slice of `plans/work/any-plugin-off.md` that fixes it.
 * The CI test fails on a break this does not list and on a listed break that went away: a slice empties its row.
 */
export const knownBroken = {
  baseline: [],
  'off:activity': [],
  'off:web-auth': [],
  'off:docklayout': [],
  'group:1': [],
  'all-off': [],
} satisfies Record<(typeof fastRowIds)[number], ReadonlyArray<Surface>>

/**
 * `notre plugins disable <id>` refuses while enabled built-ins require it and names them (`a, b require <id>`). This reads
 * that sentence back into the direct dependents; a disable that went through has none.
 */
export const dependentsFromRefusal = (target: string, message: string): ReadonlyArray<string> => {
  const match = new RegExp(`^(.+) requires? ${target.replaceAll(/[.*+?^${}()|[\]\\]/gu, '\\$&')}$`, 'u').exec(message.trim())
  return match?.[1] === undefined
    ? []
    : match[1]
        .split(',')
        .map(id => id.trim())
        .filter(id => id !== '')
}

/**
 * What turning `off` off really switches off: the asked ids plus everything that requires them, transitively — the set a
 * person reaches by following the refusal's hints one by one. Sorted, so a row's config is the same on every run.
 */
export const closureOf = (off: ReadonlyArray<string>, dependents: ReadonlyMap<string, ReadonlyArray<string>>) => {
  const closed = new Set(off)
  const pending = [...off]
  while (pending.length > 0) {
    for (const dependent of dependents.get(pending.pop() ?? '') ?? []) {
      if (closed.has(dependent)) continue
      closed.add(dependent)
      pending.push(dependent)
    }
  }
  return [...closed].toSorted()
}

/** The installation config a row boots with: `plugins.builtin.<id>.enabled = false` for its whole closure. */
export const rowConfig = (closure: ReadonlyArray<string>) => ({
  plugins: { builtin: Object.fromEntries(closure.map(id => [id, { enabled: false }])) },
})

const stackLine = /^\s+at .+[:(]\d+:\d+\)?$/mu

/** An error that names the next step: the CLI's `hint:` line, a JSON envelope's `hint`, or doctor's `next:`. */
const namesNextStep = (text: string) => /^hint: \S|"hint":"[^"]|next: \S/mu.test(text)

/**
 * A one-shot command's verdict: exit 0 is `ok`, a refusal that names the next step is `guided`, anything else — a stack
 * trace, a bare error — is `broken`. `acceptExit` widens `ok` for commands whose non-zero exit is their answer (doctor
 * exits 1 when it found something, which a scratch home always has).
 */
export const judgeCommand = (run: {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
  readonly acceptExit?: ReadonlyArray<number>
}): Outcome => {
  const text = `${run.stdout}\n${run.stderr}`
  const last =
    text
      .trim()
      .split('\n')
      .filter(line => line.trim() !== '')
      .at(-1) ?? ''
  if (stackLine.test(text)) return { verdict: 'broken', note: `stack trace: ${text.split('\n').find(line => line.trim() !== '') ?? ''}`.slice(0, 200) }
  if (run.exitCode === 0 || (run.acceptExit ?? []).includes(run.exitCode)) return { verdict: 'ok', note: `exit ${run.exitCode}` }
  const error = text.split('\n').find(line => line.startsWith('error: ')) ?? last
  return namesNextStep(text)
    ? { verdict: 'guided', note: `exit ${run.exitCode}: ${error}`.slice(0, 200) }
    : { verdict: 'broken', note: `exit ${run.exitCode} with no next step: ${error}`.slice(0, 200) }
}

const DoctorReport = Schema.fromJsonString(Schema.Struct({ findings: Schema.Array(Schema.Struct({ check: Schema.String, status: Schema.String })) }))

/** The failing finding names of a `notre doctor --json` answer, or `undefined` when it printed no such document. */
export const doctorFails = (stdout: string): ReadonlyArray<string> | undefined =>
  Option.getOrUndefined(
    Option.map(Schema.decodeUnknownOption(DoctorReport)(stdout), report =>
      report.findings.filter(finding => finding.status === 'fail').map(finding => finding.check),
    ),
  )

/**
 * `notre plugins enable <id>` after the row turned it off: the one way back every refusal names. Only exit 0 counts — a
 * refusal here, however well worded, leaves the person with no command that works.
 */
export const judgeRecovery = (options: {
  readonly id: string
  readonly run: { readonly exitCode: number; readonly stdout: string; readonly stderr: string }
}): Outcome => {
  const judged = judgeCommand(options.run)
  return judged.verdict === 'ok'
    ? { verdict: 'ok', note: `notre plugins enable ${options.id} turned it back on` }
    : { verdict: 'broken', note: `notre plugins enable ${options.id}: ${judged.note}`.slice(0, 200) }
}

/** The doctor findings that say the installation itself is unusable, not that this host lacks a tool or a login. */
const fatalFindings = new Set(['home', 'database', 'config', 'plugins'])

/**
 * `notre doctor --json` against the baseline's: a fatal finding the defaults did not fail is `broken` (the row's set does
 * not load, or its config no longer applies); a doctor that is itself off must say how to turn it on.
 */
export const judgeDoctor = (options: {
  readonly run: { readonly exitCode: number; readonly stdout: string; readonly stderr: string }
  readonly baselineFails: ReadonlyArray<string>
}): Outcome & { readonly fails: ReadonlyArray<string> } => {
  const fails = doctorFails(options.run.stdout)
  if (fails === undefined) return { ...judgeCommand(options.run), fails: [] }
  const fresh = fails.filter(check => fatalFindings.has(check) && !options.baselineFails.includes(check))
  return fresh.length === 0
    ? { verdict: 'ok', note: `exit ${options.run.exitCode}, fails: ${fails.join(', ') || 'none'}`, fails }
    : { verdict: 'broken', note: `doctor fails ${fresh.join(', ')}, which the defaults pass`, fails }
}

/** What the server answered to every query that takes no input, and the operations it lists but cannot run. */
export interface Reads {
  readonly answers: ReadonlyArray<{ readonly id: string; readonly status: number; readonly body: string }>
  readonly unresolved: ReadonlyArray<string>
}

/**
 * The row's reads against the defaults': a query the defaults answer must answer here too, or refuse with the plugin to
 * turn on. A query that is gone is the turned-off plugin's own; one the defaults refuse as well says nothing.
 */
export const judgeReads = (options: { readonly baseline: Reads; readonly seen: Reads }): Outcome => {
  const { baseline, seen } = options
  const good = new Set(baseline.answers.filter(answer => answer.status === 200).map(answer => answer.id))
  const known = new Set(baseline.unresolved)
  const refused = seen.answers.filter(answer => good.has(answer.id) && answer.status !== 200)
  const failed = refused.filter(answer => !answer.body.includes('notre plugins enable'))
  const unresolved = seen.unresolved.filter(id => !known.has(id))
  if (good.size === 0) return { verdict: 'broken', note: 'the defaults answered no read, so nothing was compared' }
  if (failed.length + unresolved.length > 0)
    return {
      verdict: 'broken',
      note: [...failed.map(answer => `${answer.id}: ${answer.status} ${answer.body}`), ...unresolved.map(id => `${id} cannot run`)].join('; ').slice(0, 600),
    }
  return refused.length > 0
    ? { verdict: 'guided', note: `${refused.map(answer => answer.id).join(', ')} name the plugin to turn on` }
    : { verdict: 'ok', note: `${seen.answers.length} reads` }
}

/** What the served page showed, as `probe.ts` reads it from the browser. */
export interface PageReading {
  readonly status: number
  readonly pageErrors: ReadonlyArray<string>
  readonly connected: boolean
  readonly signIn: boolean
  readonly palette: boolean
  readonly text: string
}

/**
 * The web verdict: connected with the palette opening is `ok`; a sign-in page or a page that names what to enable is
 * `guided`; an uncaught page error, a blank body or a shell that never connects without saying why is `broken`.
 */
export const judgePage = (reading: PageReading): Outcome => {
  if (reading.pageErrors.length > 0) return { verdict: 'broken', note: `page error: ${reading.pageErrors[0]}`.slice(0, 200) }
  if (reading.status >= 500) return { verdict: 'broken', note: `GET / answered ${reading.status}` }
  if (reading.connected && reading.palette) return { verdict: 'ok', note: 'connected, palette opens' }
  if (reading.connected) return { verdict: 'broken', note: 'connected, but ⌘K opens no palette' }
  if (reading.signIn) return { verdict: 'guided', note: 'sign-in page (no login link to follow)' }
  const text = reading.text.replaceAll(/\s+/gu, ' ').trim()
  if (text === '') return { verdict: 'broken', note: `blank page (HTTP ${reading.status})` }
  return /notre plugins enable|notre \w+/u.test(text)
    ? { verdict: 'guided', note: `page names a next step: ${text}`.slice(0, 200) }
    : { verdict: 'broken', note: `never connected; page says: ${text}`.slice(0, 200) }
}

/** A finished row: the closure it booted with, how `notre plugins disable` answered, and every surface's outcome. */
export interface RowResult {
  readonly row: Row
  readonly closure: ReadonlyArray<string>
  /** `notre plugins disable <id>` for each asked id, on the defaults: `ok` or the dependents it named. */
  readonly refusals: ReadonlyArray<{ readonly id: string; readonly dependents: ReadonlyArray<string> }>
  readonly outcomes: Readonly<Record<Surface, Outcome>>
}

/** A row is usable when no surface is broken; a `guided` surface is the plugin it turned off saying so. */
export const rowBroken = (result: RowResult) => surfaces.filter(surface => result.outcomes[surface].verdict === 'broken')

const glyph = { ok: '✓', guided: '→', broken: '✗' } satisfies Record<Verdict, string>

/** The report: one table line per row, then each broken surface with its note. Markdown, so it pastes into a plan. */
export const renderReport = (results: ReadonlyArray<RowResult>) => {
  const broken = results.filter(result => rowBroken(result).length > 0)
  const header = [
    `${results.length} configurations, ${broken.length} with a broken surface (✓ works · → refuses and names the next step · ✗ broken)`,
    '',
    `| row | turned off | ${surfaces.join(' | ')} |`,
    `| --- | --- | ${surfaces.map(() => '---').join(' | ')} |`,
  ]
  const lines = results.map(
    result => `| ${result.row.id} | ${result.closure.length} | ${surfaces.map(surface => glyph[result.outcomes[surface].verdict]).join(' | ')} |`,
  )
  const notes = broken.flatMap(result => [
    '',
    `${result.row.id} (off: ${result.closure.join(', ') || 'none'})`,
    ...rowBroken(result).map(surface => `- ${surface}: ${result.outcomes[surface].note}`),
  ])
  return [...header, ...lines, ...notes].join('\n')
}
