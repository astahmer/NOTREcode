/**
 * The fleet lander's triage of a red test gate (one-landing-path P16): a red already on main does not count, a new red
 * that passes rerun alone is a flake, and the gate passes once nothing new is left. Strict reds
 * (`LAND_STRICT_REDS=1`) refuse a gate whose only reds are main's.
 */

const firstNoteColumns = 120
const killedByHost = /signal: 'SIGKILL'|signal: 'SIGTERM'|PlatformError: Unknown|out of memory|Cannot allocate memory|^Killed$/mu

export const LanderTriage = {
  newReds: (input: { readonly failing: ReadonlyArray<string>; readonly mainReds: ReadonlyArray<string> }) => {
    const main = new Set(input.mainReds)

    return input.failing.filter(id => !main.has(id))
  },
  afterRerun: (input: { readonly newIds: ReadonlyArray<string>; readonly rerunIds: ReadonlyArray<string>; readonly rerunCode: number }) => {
    const rerun = new Set(input.rerunIds)
    const provesNothing = input.rerunCode !== 0 && input.rerunIds.length === 0
    const still = provesNothing ? input.newIds : input.newIds.filter(id => rerun.has(id))
    const stillSet = new Set(still)

    return { newIds: still, flaky: input.newIds.filter(id => !stillSet.has(id)) }
  },
  verdict: (input: {
    readonly gate: string
    readonly failing: ReadonlyArray<string>
    readonly mainReds: ReadonlyArray<string>
    readonly newIds: ReadonlyArray<string>
    readonly flaky: ReadonlyArray<string>
    readonly strict: boolean
    readonly rerunWhere: string | undefined
  }) => {
    const main = new Set(input.mainReds)
    const old = input.failing.filter(id => main.has(id)).length
    if (input.newIds.length > 0 || (old > 0 && input.strict)) return { pass: false, notes: [] }
    const where = input.rerunWhere === undefined ? 'known in flakes.txt, not rerun' : `passed alone on ${input.rerunWhere}`
    const first = (input.flaky[0] ?? '').slice(0, firstNoteColumns)
    const notes = [
      ...(old === 0 ? [] : [`${input.gate}: ${old} already red on main`]),
      ...(input.flaky.length === 0 ? [] : [`${input.gate}: FLAKY ${input.flaky.length} ${where} (${first}), recorded in flakes.txt`]),
    ]

    return { pass: true, notes }
  },
  flakeRows: (input: { readonly time: string; readonly members: ReadonlyArray<string>; readonly flaky: ReadonlyArray<string> }) =>
    input.flaky
      .filter(id => id !== '')
      .map(id => `${input.time} line=${input.members.join(',')} ${id}\n`)
      .join(''),
  rerunWhere: (rerunWhere: string) =>
    rerunWhere
      .split('\n')
      .flatMap(line => (line.startsWith('RERAN ') ? [line.slice('RERAN '.length)] : []))
      .at(-1) ?? '',
  skipStep: (steps: ReadonlyArray<{ readonly step: string; readonly rc: string | undefined; readonly killed: boolean }>) =>
    steps.find(step => !step.killed && step.rc !== '0')?.step,
  hostDeath: (log: string) => killedByHost.test(log),
  hostRetrySteps: (steps: ReadonlyArray<{ readonly step: string; readonly rc: string | undefined; readonly killed: boolean; readonly log: string }>) =>
    steps.filter(step => !step.killed && step.rc !== '0' && killedByHost.test(step.log)).map(step => step.step),
  hostNote: (input: { readonly step: string; readonly why: string }) =>
    `the host ran out of memory: ${input.step} was killed twice (${input.why}), so the line was never gated; the queue requeues it\n`,
}
