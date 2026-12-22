import { Option, Schema } from 'effect'

/**
 * M3 (refusal-drop, `research/lead-tools/refusal-2pct/briefs/static-new-diagnostics.md`): a static gate step refuses only on a
 * diagnostic the same step does not show on the base.
 *
 * The comparison is a multiset of fingerprints keyed by `(path, rule, normalized message, symbol)` — never by line or
 * column, which move with every edit above them. Every path is rewritten against the checkout root (`<ws>/tooling/x.ts`,
 * so a lander's `<home>/wt/_lander/tooling/x.ts` and the same file's repo-relative path are one finding), line and column
 * numbers are stripped from messages, whitespace runs collapse, rows under `node_modules/`, `dist/` and `.tmp/` are not
 * findings, and the list sorts by code point.
 *
 * A scan the module cannot read whole is **unknown**, never a pass: a result-cache record whose findings live in the
 * store, a red lint step whose output names no parsed diagnostic, a generator that could not check its output, a process
 * that looks killed. On `unknown` the caller keeps today's behaviour (refuse on the step's red), and the decision says so.
 */

/** The static steps whose output this comparison reads. */
export type StaticStep = 'lint' | 'typecheck' | 'fmt' | 'regen' | 'map' | 'features'

const steps: ReadonlyArray<StaticStep> = ['lint', 'typecheck', 'fmt', 'regen', 'map', 'features']

/** One diagnostic, with everything that moves between edits removed. */
export interface Fingerprint {
  /** Repository-relative, prefixed `<ws>/`; an absolute path outside the checkout is kept as is. */
  readonly file: string
  /** `TS2307`, `format`, `stale`, `map-unmapped`, `features-broken`, `knip`, `eslint(no-unused-vars)`, … */
  readonly rule: string
  /** The message tail, line and column numbers and whitespace runs normalized away. */
  readonly message: string
  /** The entity the diagnostic names when the step names one (`distributedOperations`, a feature id), else `''`. */
  readonly symbol: string
}

/** What one step's output says: its findings, whether it was red, and whether the scan is whole. */
export interface Scan {
  readonly fingerprints: ReadonlyArray<Fingerprint>
  readonly red: boolean
  /** False when the output is not a complete scan: the answer is unknown, never a pass. */
  readonly complete: boolean
  readonly why: string
}

/** A multiset difference: `same` counts the findings both sides show. */
export interface Difference {
  readonly new: ReadonlyArray<Fingerprint>
  readonly resolved: ReadonlyArray<Fingerprint>
  readonly same: number
}

/** Where the base's diagnostics came from, and whether they prove this step ran on the base. */
export interface BaseSet {
  readonly kind: 'record' | 'output' | 'none'
  readonly sha: string
  readonly fingerprints: ReadonlyArray<Fingerprint>
  readonly complete: boolean
  readonly why: string
}

export interface Decision {
  readonly step: StaticStep
  /** The gate's own verdict for the step: red, green, or unknown when it produced none. */
  readonly verdict: 'red' | 'green' | 'unknown'
  /** What M3 decides: refuse only on new findings, pass on none, unknown when a set is not known. */
  readonly decision: 'refuse' | 'pass' | 'unknown'
  /** Today's behaviour: refuse on the step's red. Unknown keeps it. */
  readonly fallback: 'refuse' | 'pass'
  readonly difference: Difference
  readonly base: BaseSet
  readonly why: string
}

export interface ScanOptions {
  /** The checkout root; defaults to none, so a relative path becomes `<ws>/…` and an absolute one is kept. */
  readonly root?: string
}

interface Parsed {
  readonly fingerprints: ReadonlyArray<Fingerprint>
  readonly red: boolean
  readonly complete: boolean
  readonly why: string
}

interface StepParser {
  (text: string, root: string): Parsed
}

const emptyDifference: Difference = { new: [], resolved: [], same: 0 }

// The gate's log carries its terminal colors; a control character is exactly what this strips.
// oxlint-disable-next-line no-control-regex -- the ANSI escape is the character to remove, not a pattern mistake
const ansi = /\u001b\[[0-9;]*[A-Za-z]/gu

const collapse = (text: string) => text.replace(/\s+/gu, ' ').trim()

/** The message tails against which a moved line and column must not count as a change. */
const stripLocation = (text: string) => text.replace(/\(\d+,\s*\d+\)/gu, '').replace(/\b\d+:\d+\b/gu, '')

const normalizeMessage = (text: string) => collapse(stripLocation(text))

const trimRoot = (root: string) => root.replace(/\/+$/u, '')

/** The repo-relative form of a path, or the absolute path when it is outside the checkout. */
const normalizeFile = (file: string, root: string) => {
  const trimmed = file
    .trim()
    .replace(/^\.\//u, '')
    .replace(/^["'`]|["'`]$/gu, '')
  if (trimmed === '<ws>' || trimmed.startsWith('<ws>/')) return trimmed
  const checkout = trimRoot(root)
  if (checkout !== '' && trimmed === checkout) return '<ws>'
  if (checkout !== '' && trimmed.startsWith(`${checkout}/`)) return `<ws>/${trimmed.slice(checkout.length + 1)}`
  if (trimmed.startsWith('/')) return trimmed
  return `<ws>/${trimmed}`
}

/** Build output and scratch space are nobody's finding: the tree does not own them. */
const ownedByTree = (file: string) => !file.split('/').some(segment => segment === 'node_modules' || segment === 'dist' || segment === '.tmp')

const compareFingerprints = (left: Fingerprint, right: Fingerprint) =>
  left.file < right.file
    ? -1
    : left.file > right.file
      ? 1
      : left.rule < right.rule
        ? -1
        : left.rule > right.rule
          ? 1
          : left.message < right.message
            ? -1
            : left.message > right.message
              ? 1
              : left.symbol < right.symbol
                ? -1
                : left.symbol > right.symbol
                  ? 1
                  : 0

const keyOf = (fingerprint: Fingerprint) => `${fingerprint.file}|${fingerprint.rule}|${fingerprint.message}|${fingerprint.symbol}`

const sorted = (rows: ReadonlyArray<Fingerprint>) => [...rows].sort(compareFingerprints)

/** One fingerprint, dropped when the checkout does not own its path. */
const rowOf = (file: string, rule: string, message: string, symbol: string, root: string) => {
  const normalized = normalizeFile(file, root)
  if (!ownedByTree(normalized)) return []

  return [{ file: normalized, rule: rule.trim(), message: normalizeMessage(message), symbol: symbol.trim() }]
}

/** The gate's result-cache wrapper (`{task, key, ok, millis, detail}`). */
const StepWrapper = Schema.Struct({
  task: Schema.String,
  detail: Schema.String,
  ok: Schema.optionalKey(Schema.Boolean),
})
const decodeWrapper = Schema.decodeUnknownOption(Schema.fromJsonString(StepWrapper))

/** oxlint's `--format=json`, whose diagnostics are the lint step's findings. */
const OxlintDiagnostic = Schema.Struct({
  filename: Schema.optionalKey(Schema.String),
  code: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
})
const OxlintReport = Schema.Struct({
  diagnostics: Schema.Array(OxlintDiagnostic),
  number_of_files: Schema.optionalKey(Schema.Number),
})
const decodeOxlint = Schema.decodeUnknownOption(Schema.fromJsonString(OxlintReport))

interface Unwrapped {
  readonly text: string
  readonly ok: boolean | undefined
  readonly why: string
}

/** The output a step log carries when it carries one, and the wrapper's own verdict. */
const unwrap = (text: string): Unwrapped => {
  const wrapper = decodeWrapper(text.trim())
  if (Option.isNone(wrapper)) return { text, ok: undefined, why: '' }
  const found = wrapper.value
  if (found.detail === 'stored')
    return { text: '', ok: found.ok, why: 'the step log is a result-cache record (`detail: stored`): its findings are in the result store, not in this file' }

  return { text: found.detail, ok: found.ok, why: '' }
}

const parseLint = (text: string, root: string): Parsed => {
  const rows: Array<Fingerprint> = []
  const report = decodeOxlint(text.trim())
  let complete = true
  let why = ''
  let jsonRed = false

  if (Option.isSome(report)) {
    const found = report.value
    jsonRed = found.diagnostics.length > 0
    for (const diagnostic of found.diagnostics) rows.push(...rowOf(diagnostic.filename ?? '', diagnostic.code ?? 'oxlint', diagnostic.message ?? '', '', root))
    if (found.number_of_files === 0) {
      complete = false
      why = 'oxlint read no file: an ignore file above the checkout hides the tree'
    }
  } else {
    let pending: { readonly rule: string; readonly message: string } | undefined
    for (const line of text.split('\n')) {
      const finding = /^\s*[x×]\s+(\S+):\s+(.*)$/u.exec(line)
      if (finding?.[1] !== undefined) {
        pending = { rule: finding[1], message: finding[2] ?? '' }
        continue
      }
      const location = /^\s*(?:,-\[|-->)\s*(.+?):(\d+):(\d+)\]?\s*$/u.exec(line)
      if (location?.[1] !== undefined && pending !== undefined) {
        rows.push(...rowOf(location[1], pending.rule, pending.message, '', root))
        pending = undefined
      }
    }
    // A log cut to its tail (#2874: oxlint counted 3 errors, the log kept 1) would call the lost findings resolved.
    const counted = Number(/^Found \d+ warnings? and (\d+) errors?\./mu.exec(text)?.[1] ?? 0)
    if (rows.length < counted) {
      complete = false
      why = `oxlint counted ${String(counted)} errors and the log names ${String(rows.length)}: the log was cut, so the findings it lost cannot be compared`
    }
  }

  const summary = text.split('\n').find(line => line.startsWith('lint: '))
  if (summary === undefined) {
    if (Option.isSome(report)) {
      // A raw oxlint run: its own closing line is the whole scan.
      if (!/^Finished in .* on \d+ files?/mu.test(text) && complete) {
        complete = false
        why = 'the oxlint output has no closing line: the run may have been killed'
      }
    } else {
      complete = false
      why = 'the lint output has no `lint:` summary line: the run may have been killed'
    }
  } else if (!summary.startsWith('lint: all ')) {
    const redSteps = /^lint: \d+ of \d+ steps red:\s*([^.]*)\./u.exec(summary)?.[1] ?? ''
    const names = redSteps
      .split(',')
      .map(name => name.trim())
      .filter(name => name !== '')
    // cycles is read only when it named its finding: a red cycles step with no `cycle:` or `unused:` row is unknown.
    const cyclesRead = text.split('\n').some(line => /^(?:cycle|unused): \S/u.test(line))
    const unread = names.filter(name => name !== 'oxlint' && name !== 'unused' && !(name === 'cycles' && cyclesRead))
    if (unread.length > 0) {
      complete = false
      why = `the lint step was red in ${unread.join(', ')}, whose findings this comparison does not parse`
    }
  }

  // knip's caps: the over-cap line names the workspace, its rows name the unused file and the symbol.
  for (const line of text.split('\n')) {
    const overrun = /^over cap:\s*(\S+)\s+(.+?)\s+(\d+) > (\d+)\s*$/u.exec(line)
    if (overrun?.[1] !== undefined) {
      rows.push(...rowOf(overrun[1], 'knip-cap', `${overrun[2] ?? ''} ${overrun[3] ?? ''} > ${overrun[4] ?? ''}`, '', root))
      continue
    }
    const unused = /^\s+(\S+?):(\d+)\s+(unused\s+[a-z]+)\s+(.+)$/u.exec(line)
    if (unused?.[1] !== undefined) rows.push(...rowOf(unused[1], 'knip', `${unused[3] ?? ''} ${unused[4] ?? ''}`, unused[4] ?? '', root))
    // workspace-cycles: the package that starts the cycle (or lists the unused dependency) stands for its file.
    const cycle = /^cycle: (\S+) → (.+)$/u.exec(line)
    if (cycle?.[1] !== undefined) rows.push(...rowOf(`<package>/${cycle[1]}`, 'cycle', `${cycle[1]} → ${cycle[2] ?? ''}`, '', root))
    const workspaceUnused = /^unused: (\S+) → (\S+)\s*$/u.exec(line)
    if (workspaceUnused?.[1] !== undefined)
      rows.push(...rowOf(`<package>/${workspaceUnused[1]}`, 'workspace-unused', `${workspaceUnused[1]} → ${workspaceUnused[2] ?? ''}`, '', root))
  }

  const red = rows.length > 0 || jsonRed || /✗|over cap:|\b[1-9]\d* errors?\b/u.test(text) || (summary !== undefined && !summary.startsWith('lint: all '))

  return { fingerprints: sorted(rows), red, complete, why }
}

const parseTypecheck = (text: string, root: string): Parsed => {
  const rows: Array<Fingerprint> = []
  for (const line of text.split('\n')) {
    const parenthesized = /^(.+?)\(\d+,\s*\d+\):\s+error\s+(TS\d+):\s*(.*)$/u.exec(line)
    if (parenthesized?.[1] !== undefined) {
      rows.push(...rowOf(parenthesized[1], parenthesized[2] ?? '', parenthesized[3] ?? '', '', root))
      continue
    }
    const colons = /^(.+?):\d+:\d+:\s+error\s+(TS\d+):\s*(.*)$/u.exec(line)
    if (colons?.[1] !== undefined) rows.push(...rowOf(colons[1], colons[2] ?? '', colons[3] ?? '', '', root))
  }
  const red = rows.length > 0 || /\berror TS\d+/u.test(text)
  const crash = /\bPlatformError\b|Unknown \S* ?signal|signal: '|ENOSPC|out of memory|heap limit|Killed|spawn \S* ENOENT|timed out/iu.exec(text)

  if (crash?.[0] !== undefined)
    return { fingerprints: sorted(rows), red, complete: false, why: `the typecheck output looks like a host or process failure (${crash[0]})` }
  if (red && rows.length === 0)
    return { fingerprints: sorted(rows), red, complete: false, why: 'the typecheck output names an error this comparison does not parse' }

  return { fingerprints: sorted(rows), red, complete: true, why: '' }
}

const parseFmt = (text: string, root: string): Parsed => {
  const rows: Array<Fingerprint> = []
  for (const line of text.split('\n')) {
    const listed = /^(.+?)\s+\(\d+ms\)$/u.exec(line)
    if (listed?.[1] !== undefined) rows.push(...rowOf(listed[1], 'format', 'unformatted', '', root))
  }
  const red = rows.length > 0 || /Format issues found/u.test(text)
  const verdict = /Format issues found in above \d+ files?\./u.test(text) || /All matched files use the correct format\./u.test(text)

  return {
    fingerprints: sorted(rows),
    red,
    complete: verdict,
    why: verdict ? '' : 'the fmt output has no oxfmt verdict: the check may have been killed',
  }
}

const parseRegen = (text: string, root: string): Parsed => {
  const rows: Array<Fingerprint> = []
  const unchecked = /could not check:\s*(.*)$/mu.exec(text)?.[1] ?? ''
  for (const line of text.split('\n')) {
    const stale = /^stale:\s*(.*)$/u.exec(line)
    if (stale?.[1] === undefined) continue
    for (const file of stale[1]
      .split(',')
      .map(entry => entry.trim())
      .filter(entry => entry !== ''))
      rows.push(...rowOf(file, 'stale', 'generated file is stale', '', root))
  }
  const red = rows.length > 0 || /RegenFailed|^stale:/mu.test(text)
  if (unchecked !== '')
    return { fingerprints: sorted(rows), red, complete: false, why: `a generator could not check its output (${unchecked}), so the stale set is incomplete` }
  if (red && rows.length === 0) return { fingerprints: sorted(rows), red, complete: false, why: 'the regen output failed without naming a stale file' }
  const verdict = rows.length > 0 || /regen: every generated file is current/u.test(text)

  return { fingerprints: sorted(rows), red, complete: verdict, why: verdict ? '' : 'the regen output has no verdict: the check may have been killed' }
}

const parseMap = (text: string, root: string): Parsed => {
  const rows: Array<Fingerprint> = []
  for (const line of text.split('\n')) {
    const finding = /^✗\s+([a-z-]+):\s+(.*)$/u.exec(line)
    if (finding?.[1] === undefined) continue
    const ids = [...(finding[2] ?? '').matchAll(/`([^`]+)`/gu)].map(match => match[1] ?? '')
    const key = [...ids]
      .sort()
      .map(id => `\`${id}\``)
      .join(' ')
    rows.push(...rowOf('feature-map.md', `map-${finding[1]}`, ids.length > 0 ? key : normalizeMessage(finding[2] ?? ''), key, root))
  }
  const red = rows.length > 0 || /^the feature map drifted/mu.test(text)
  const verdict = /^✓ feature map:/mu.test(text) || /^the feature map drifted/mu.test(text)

  return { fingerprints: sorted(rows), red, complete: verdict, why: verdict ? '' : 'the map output has no feature-map verdict: the check may have been killed' }
}

const parseFeatures = (text: string, root: string): Parsed => {
  const rows: Array<Fingerprint> = []
  for (const line of text.split('\n')) {
    const finding = /^✗\s+([a-z]+)\s+(.*?):\s+(.*)$/u.exec(line)
    if (finding?.[1] !== undefined) rows.push(...rowOf(finding[2] ?? '', `features-${finding[1]}`, finding[3] ?? '', finding[2] ?? '', root))
  }
  const red = rows.length > 0 || /✗|features:check failed/u.test(text)
  const verdict = /^surfaces: \d+ uncovered,/mu.test(text)

  return {
    fingerprints: sorted(rows),
    red,
    complete: verdict,
    why: verdict ? '' : 'the features output has no surfaces verdict: the check may have been killed',
  }
}

const parsers = {
  lint: parseLint,
  typecheck: parseTypecheck,
  fmt: parseFmt,
  regen: parseRegen,
  map: parseMap,
  features: parseFeatures,
} satisfies Record<StaticStep, StepParser>

/** The step a record's rule belongs to: the rule token is what makes a flat `file rule message` record attributable. */
const stepOfRule = (rule: string): StaticStep | 'other' => {
  if (/^TS\d+$/u.test(rule)) return 'typecheck'
  if (rule === 'format') return 'fmt'
  if (rule === 'stale' || rule === 'unchecked') return 'regen'
  if (rule === 'features' || rule.startsWith('features-')) return 'features'
  if (rule.startsWith('map-')) return 'map'
  if (rule.includes('(') || rule.includes('/') || ['knip', 'knip-cap', 'oxlint', 'cycle', 'workspace-unused'].includes(rule)) return 'lint'

  return 'other'
}

const isStep = (value: string): value is StaticStep => steps.some(step => step === value)

interface RecordEntry {
  readonly step: StaticStep | undefined
  readonly file: string
  readonly rule: string
  readonly message: string
  readonly symbol: string
}

/** One stored diagnostic: this CLI's `<step>\t<file>\t<rule>\t<message>[\t<symbol>]` or the flat `file rule message` a writer holds. */
const recordEntry = (entry: string): RecordEntry | undefined => {
  const tabbed = entry.split('\t')
  const first = tabbed[0] ?? ''
  if (tabbed.length >= 4 && isStep(first))
    return { step: first, file: tabbed[1] ?? '', rule: tabbed[2] ?? '', message: tabbed[3] ?? '', symbol: tabbed[4] ?? '' }
  if (tabbed.length === 3) return { step: undefined, file: first, rule: tabbed[1] ?? '', message: tabbed[2] ?? '', symbol: '' }
  const spaced = /^(\S+)\s+(\S+)\s+(.*)$/u.exec(entry.trim())
  if (spaced?.[1] === undefined) return undefined

  return { step: undefined, file: spaced[1], rule: spaced[2] ?? '', message: spaced[3] ?? '', symbol: '' }
}

/** The comparison, the base readers and the two renderings, as one namespace (repo rule: helpers are not an export bag). */
export class StaticDiff {
  static readonly steps: ReadonlyArray<StaticStep> = steps

  /** One step's output text as a scan: findings sorted, the step's verdict, and whether the scan is whole. */
  static scanOf(step: StaticStep, outputText: string, options?: ScanOptions): Scan {
    const root = options?.root ?? ''
    const stripped = outputText.replace(ansi, '')
    const wrapper = unwrap(stripped)
    const scan = parsers[step](wrapper.text, root)
    const red = scan.red || wrapper.ok === false
    if (wrapper.why !== '') return { fingerprints: scan.fingerprints, red, complete: false, why: wrapper.why }
    if (red && scan.fingerprints.length === 0 && scan.complete)
      return { fingerprints: scan.fingerprints, red, complete: false, why: `the step is red but its output names no ${step} diagnostic this comparison reads` }

    return { fingerprints: scan.fingerprints, red, complete: scan.complete, why: scan.why }
  }

  /** The findings of one step's output, without the completeness answer. */
  static fingerprintsOf(step: StaticStep, outputText: string, options?: ScanOptions) {
    return StaticDiff.scanOf(step, outputText, options).fingerprints
  }

  /** Candidate minus base as a multiset, both lists keyed without line numbers. */
  static newOnly(base: ReadonlyArray<Fingerprint>, candidate: ReadonlyArray<Fingerprint>): Difference {
    const tally = (rows: ReadonlyArray<Fingerprint>) => {
      const counts = new Map<string, { readonly fingerprint: Fingerprint; count: number }>()
      for (const row of rows) {
        const key = keyOf(row)
        const seen = counts.get(key)
        if (seen === undefined) counts.set(key, { fingerprint: row, count: 1 })
        else seen.count += 1
      }

      return counts
    }
    const before = tally(base)
    const after = tally(candidate)
    const added: Array<Fingerprint> = []
    const removed: Array<Fingerprint> = []
    let same = 0
    for (const [key, entry] of after) {
      const seen = before.get(key)?.count ?? 0
      same += Math.min(seen, entry.count)
      for (let index = seen; index < entry.count; index++) added.push(entry.fingerprint)
    }
    for (const [key, entry] of before) {
      const seen = after.get(key)?.count ?? 0
      for (let index = seen; index < entry.count; index++) removed.push(entry.fingerprint)
    }

    return { new: sorted(added), resolved: sorted(removed), same }
  }

  /**
   * The base's diagnostics for one step from the per-sha base-status record (C1, `plugins/integration-queue/src/base-status.ts`).
   * A record that holds no diagnostic for the step never proves the step ran on that sha: the answer is unknown, not green.
   */
  static baseFromRecord(input: { readonly step: StaticStep; readonly sha: string; readonly diagnostics: ReadonlyArray<string> }): BaseSet {
    const rows: Array<Fingerprint> = []
    const seen = new Set<string>()
    for (const entry of input.diagnostics) {
      const parsed = recordEntry(entry)
      if (parsed === undefined) continue
      const step = parsed.step ?? stepOfRule(parsed.rule)
      if (step !== input.step) continue
      const fingerprint: Fingerprint = {
        file: normalizeFile(parsed.file, ''),
        rule: parsed.rule,
        message: normalizeMessage(parsed.message),
        symbol: parsed.symbol,
      }
      const key = keyOf(fingerprint)
      if (seen.has(key)) continue
      seen.add(key)
      rows.push(fingerprint)
    }
    const fingerprints = sorted(rows)

    return {
      kind: 'record',
      sha: input.sha,
      fingerprints,
      complete: fingerprints.length > 0,
      why:
        fingerprints.length > 0
          ? ''
          : `the base-status record for ${input.sha === '' ? 'the base sha' : input.sha} holds no ${input.step} diagnostic: a record that does not name the step never proves it ran`,
    }
  }

  /** A captured output as the base's set: `--base-output`, the same parse as the candidate. */
  static baseFromScan(input: { readonly scan: Scan; readonly sha?: string }): BaseSet {
    return {
      kind: 'output',
      sha: input.sha ?? '',
      fingerprints: input.scan.fingerprints,
      complete: input.scan.complete,
      why: input.scan.complete ? '' : input.scan.why,
    }
  }

  /** No base at all: a caller that could not read the record still gets a decision, and it is unknown. */
  static noBase(sha: string, why: string): BaseSet {
    return { kind: 'none', sha, fingerprints: [], complete: false, why }
  }

  /** The decision, and the one sentence that says why it is unknown when it is. */
  static decide(input: {
    readonly step: StaticStep
    readonly candidate: Scan
    readonly base: BaseSet
    /** The gate's own verdict for the step; defaults to the candidate scan's. */
    readonly verdict?: 'red' | 'green' | 'unknown' | undefined
  }): Decision {
    const verdict = input.verdict ?? (input.candidate.red ? 'red' : 'green')
    const fallback = verdict === 'red' ? 'refuse' : 'pass'
    const unknown = (why: string): Decision => ({
      step: input.step,
      verdict,
      decision: 'unknown',
      fallback,
      difference: emptyDifference,
      base: input.base,
      why,
    })

    if (verdict === 'unknown') return unknown('the step produced no verdict: no output, a killed run, or a host failure')
    if (!input.candidate.complete) return unknown(input.candidate.why)
    if (input.base.kind === 'none') return unknown(input.base.why)
    if (!input.base.complete) return unknown(input.base.why)

    const difference = StaticDiff.newOnly(input.base.fingerprints, input.candidate.fingerprints)
    const newCount = difference.new.length
    const resolvedCount = difference.resolved.length

    return {
      step: input.step,
      verdict,
      decision: newCount > 0 ? 'refuse' : 'pass',
      fallback,
      difference,
      base: input.base,
      why: `${String(newCount)} new, ${String(resolvedCount)} resolved, ${String(difference.same)} same`,
    }
  }

  /** The decision, the list, and the shadow line the lead reads next to the gate's verdict. */
  static renderText(decision: Decision): string {
    const lines = [
      `static-diff ${decision.step}: ${decision.decision} — ${decision.why}`,
      `verdict: ${decision.verdict}`,
      `new: ${String(decision.difference.new.length)}, resolved: ${String(decision.difference.resolved.length)}, same: ${String(decision.difference.same)}`,
    ]
    if (decision.difference.new.length > 0) {
      lines.push('new:')
      for (const fingerprint of decision.difference.new) lines.push(`${decision.step}\t${fingerprint.file}\t${fingerprint.rule}\t${fingerprint.message}`)
    }
    if (decision.difference.resolved.length > 0) {
      lines.push('resolved:')
      for (const fingerprint of decision.difference.resolved) lines.push(`${decision.step}\t${fingerprint.file}\t${fingerprint.rule}\t${fingerprint.message}`)
    }
    const would = decision.decision === 'unknown' ? 'be unknown' : decision.decision
    lines.push(`shadow: gate ${decision.verdict}; M3 would ${would}, falling back to today's behaviour: ${decision.fallback}`)

    return `${lines.join('\n')}\n`
  }

  /**
   * The findings of one step as the rows a base-status record stores: `step<TAB>path<TAB>rule<TAB>message`, plus
   * `<TAB>symbol` when the finding names one (a knip row without it never matched its own capture), one per line, sorted
   * by code point. The path is already `<ws>/…` when the scan was given the checkout root, so a later gate
   * comparing the same tree normalizes both sides to one form.
   */
  static renderFindings(step: StaticStep, fingerprints: ReadonlyArray<Fingerprint>) {
    return sorted(fingerprints)
      .map(
        fingerprint => `${step}\t${fingerprint.file}\t${fingerprint.rule}\t${fingerprint.message}${fingerprint.symbol === '' ? '' : `\t${fingerprint.symbol}`}`,
      )
      .join('\n')
  }

  /** The same decision as data, for a caller that keeps a record instead of printing one. */ static renderJson(decision: Decision) {
    return {
      step: decision.step,
      verdict: decision.verdict,
      decision: decision.decision,
      why: decision.why,
      fallback: decision.fallback,
      difference: { new: decision.difference.new, resolved: decision.difference.resolved, same: decision.difference.same },
      base: {
        kind: decision.base.kind,
        sha: decision.base.sha,
        complete: decision.base.complete,
        why: decision.base.why,
        fingerprints: decision.base.fingerprints.length,
      },
    }
  }
}
