import { ContentHash } from '@notrecode/kernel/hash'
import { Flakes } from './flake-signature.ts'
import { LanderTestLog } from './lander-test-log.ts'

/**
 * The one line a refusal names a red step by (one-landing-path P16, the lander's TypeScript port). A test gate names a
 * failing test id, never a log line, and once triage left new reds it names its counts; the F1 flake shadow and the M3
 * static shadow ride along beside the red and never change it.
 */

const lineColumns = 200
const firstNewColumns = 160
const m3Columns = 140

const colourCodes = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'gu')
const stripColors = (text: string) => text.replaceAll(colourCodes, '')
const errorLine = /error|Error|FAIL|✗|over cap/u
const notAnError = /oxlint: 0 errors|Found 0 warnings and 0 errors|within caps|Tests +[0-9]+/u

/**
 * A knip cap names its workspace, not the file: two lines with their own unused export read alike, and the guard held both
 * as `main red?` (2026-12-19: l-cards-* re-gated 9 times). The first finding names the file and makes them differ.
 */
const knipCap = (lines: ReadonlyArray<string>) => {
  const at = lines.findIndex(text => text.startsWith('over cap: '))
  if (at === -1) return undefined
  const finding = lines[at + 1]?.trim() ?? ''

  return finding === '' ? lines[at] : `${lines[at]}; ${finding}`
}

/**
 * The first oxlint finding: `x <rule>: <what>` and, on a line below it, `,-[<file>:<line>:<column>]`. Without it the red
 * read `Found 0 warnings and 1 error.`, or named the knip cap alone when both steps were red (2026-12-24).
 */
const oxlintFinding = (lines: ReadonlyArray<string>) => {
  const at = lines.findIndex(text => /^ +[x×] \S+\(\S+\): /u.test(text))
  if (at === -1) return undefined
  const what = (lines[at] ?? '').replace(/^ +[x×] /u, '')
  const where = lines
    .slice(at + 1, at + 8)
    .map(text => /^ +(?:,-|╭─)\[([^\]]+?)(?::\d+)?\]/u.exec(text)?.[1])
    .find(found => found !== undefined)

  return where === undefined ? what : `${where} ${what}`
}

/** Both findings when both lint steps are red, each cut so that the other still fits the line. */
const lintLine = (lines: ReadonlyArray<string>) => {
  const oxlint = oxlintFinding(lines)
  const knip = knipCap(lines)
  if (oxlint === undefined || knip === undefined) return oxlint ?? knip

  return `${oxlint.slice(0, lineColumns / 2 - 1)}; ${knip}`
}

/**
 * The first type error, from its file name on. The cached typecheck prints its output inside one JSON line, and 125
 * columns of that line came before the file (2026-12-23, 3195's TS2322): a longer path lost the error itself.
 */
const typeError = (log: string) => /[^\s"]+\(\d+,\d+\): error TS\d+: .*/u.exec(log.replaceAll('\\n', '\n'))?.[0]

/**
 * ` said=<hash>` of every new red and its message, or nothing when one of them left none. The guard compares refusals by
 * this line: two lines with their own red in one shared test were held as `main red?` by its name (2026-12-25, 3784 and
 * 3801). It stands before the test's name, which can fill the rest of a ledger row.
 */
const saidOf = (input: { readonly log: string; readonly newIds: ReadonlyArray<string> }) => {
  const texts = LanderTestLog.failureTexts(input.log)
  const said = input.newIds.flatMap(id => {
    const text = texts.get(id)

    return text === undefined ? [] : [[id, ...text.split('\n').map(Flakes.normalizeMessage)].join('\n')]
  })

  return said.length < input.newIds.length ? '' : ` said=${ContentHash.short(said.toSorted().join('\n\n'))}`
}

const testLine = (input: {
  readonly gate: string
  readonly log: string
  readonly rc: string
  readonly failing: ReadonlyArray<string>
  readonly mainReds: ReadonlyArray<string>
  readonly newIds: ReadonlyArray<string>
  readonly flaky: ReadonlyArray<string>
  readonly rerunWhere: string
  readonly shadow: string
}) => {
  const mainReds = new Set(input.mainReds)
  const counted =
    input.newIds.length > 0
      ? `reds new=${input.newIds.length} already-red-on-main=${input.failing.filter(id => mainReds.has(id)).length} flaky=${input.flaky.length}${saidOf(input)}; first new: ${(input.newIds[0] ?? '').slice(0, firstNewColumns)}; reran alone on ${input.rerunWhere}`
      : (LanderTestLog.failingIds(input.log)[0] ?? '').slice(0, lineColumns)
  const line = input.shadow === '' ? counted : `${counted}; flake-shadow ${input.shadow}`

  return line === '' ? `vitest exited ${input.rc} without naming a failing test (gate-logs/${input.gate}.log)` : line
}

const stepLine = (input: { readonly log: string; readonly m3: string }) => {
  const lines = stripColors(input.log).split('\n')
  const line = (
    lines.find(text => text.startsWith(' FAIL ')) ??
    lintLine(lines) ??
    typeError(lines.join('\n')) ??
    lines.find(text => errorLine.test(text) && !notAnError.test(text)) ??
    lines.findLast(text => text.trim() !== '') ??
    ''
  ).slice(0, lineColumns)

  return input.m3 === '' ? line : `${line}; ${input.m3.slice(0, m3Columns)}`
}

const of = (input: {
  readonly gate: string
  readonly log: string
  readonly rc: string
  readonly failing: ReadonlyArray<string>
  readonly mainReds: ReadonlyArray<string>
  readonly newIds: ReadonlyArray<string>
  readonly flaky: ReadonlyArray<string>
  readonly rerunWhere: string
  readonly shadow: string
  readonly m3: string
}) => (input.gate === 'tests' || input.gate === 'system' ? testLine(input) : stepLine(input))

export const LanderRedLine = { of }
