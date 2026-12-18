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
const notAnError = /oxlint: 0 errors|within caps|Tests +[0-9]+/u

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
      ? `reds new=${input.newIds.length} already-red-on-main=${input.failing.filter(id => mainReds.has(id)).length} flaky=${input.flaky.length}; first new: ${(input.newIds[0] ?? '').slice(0, firstNewColumns)}; reran alone on ${input.rerunWhere}`
      : (LanderTestLog.failingIds(input.log)[0] ?? '').slice(0, lineColumns)
  const line = input.shadow === '' ? counted : `${counted}; flake-shadow ${input.shadow}`

  return line === '' ? `vitest exited ${input.rc} without naming a failing test (gate-logs/${input.gate}.log)` : line
}

const stepLine = (input: { readonly log: string; readonly m3: string }) => {
  const lines = stripColors(input.log).split('\n')
  const line = (
    lines.find(text => text.startsWith(' FAIL ')) ??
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
