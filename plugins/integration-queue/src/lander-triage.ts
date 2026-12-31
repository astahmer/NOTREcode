/**
 * The fleet lander's triage of a red test gate (one-landing-path P16): a red already on main does not count, a new red
 * that passes rerun alone is a flake, and the gate passes once nothing new is left. A red that fails alone on one host and
 * passes on the next is a host red: it refuses only the line that changed its file, and is no flake. Strict reds
 * (`LAND_STRICT_REDS=1`) refuse a gate whose only reds are main's.
 */

import { knownMark } from './lander-flakes.ts'

const firstNoteColumns = 120
// How the step itself ended: 128 plus SIGKILL or SIGTERM, or 71 when the host could not start its child (the tools pass
// these on, `tooling/land/child-end.ts`). Never a word in the output: a test that stops a child on purpose prints the same
// signal, and such a line was requeued twice as "the host ran out of memory" on a host with 78 % free (gate 3920, 2026-12-25).
const hostCodes = ['71', '137', '143']

/** A test that fails alone on the hosts `redOn` (comma-separated) and passes alone on `passesOn`. */
export interface HostRed {
  readonly redOn: string
  readonly passesOn: string
  readonly id: string
}

/** One completed run of the rerun alone: the files its report shows and the ids it names red. */
interface RerunRun {
  readonly host: string
  readonly files: ReadonlyArray<string>
  readonly redIds: ReadonlyArray<string>
}

const fileOf = (id: string) => id.split(' > ')[0] ?? id

/** A step the gate ended itself (`.killed`) was not the host's, whatever its code. */
const hostDeath = (step: { readonly rc: string | undefined; readonly killed: boolean }) => !step.killed && step.rc !== undefined && hostCodes.includes(step.rc)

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
  /** The hosts a rerun completed a try on, in their order. */
  triedHosts: (rerunWhere: string) => (rerunWhere.split(' (')[0] ?? '').split(',').filter(host => host !== '' && host !== 'none'),
  /**
   * Which of `afterRerun`'s flakes are true on one host. `runs` are the completed runs of the rerun alone, in their order: a
   * file that has its answer runs nowhere again, so the last run with the file is the one it passed in, also when a host in
   * between skipped the red test or another file needed one more host. A red before it on another host is that host's.
   * `own` are the ones in a file the line itself changed: another host's pass does not clear those.
   */
  hostReds: (input: { readonly flaky: ReadonlyArray<string>; readonly runs: ReadonlyArray<RerunRun>; readonly tests: ReadonlyArray<string> }) => {
    const tests = new Set(input.tests)
    const seen = input.flaky.flatMap((id): ReadonlyArray<HostRed> => {
      const runs = input.runs.filter(run => run.files.includes(fileOf(id)) || run.redIds.includes(id))
      const last = runs.at(-1)
      if (last === undefined || last.redIds.includes(id)) return []
      const redOn = [...new Set(runs.filter(run => run.redIds.includes(id) && run.host !== last.host).map(run => run.host))]

      return redOn.length === 0 ? [] : [{ redOn: redOn.join(','), passesOn: last.host, id }]
    })
    const isOwn = ({ id }: HostRed) => tests.has(fileOf(id))

    return {
      flaky: input.flaky.filter(id => !seen.some(red => red.id === id)),
      hostRed: seen.filter(red => !isOwn(red)),
      own: seen.filter(isOwn),
    }
  },
  /** What the gate prints for the queue, one line per test: a verdict is cut to 300 characters. `saidHostReds` reads it. */
  hostRedLines: (reds: ReadonlyArray<HostRed>) => reds.map(({ redOn, passesOn, id }) => `HOST_RED ${redOn} ${passesOn} ${id}`),
  saidHostReds: (output: string): ReadonlyArray<HostRed> =>
    output.split('\n').flatMap(line => {
      const [, redOn, passesOn, id] = /^HOST_RED (\S+) (\S+) (.+)$/u.exec(line) ?? []

      return redOn === undefined || passesOn === undefined || id === undefined ? [] : [{ redOn, passesOn, id }]
    }),
  /** One note per pair of hosts, naming the first test. */
  hostRedTexts: (input: { readonly gate: string; readonly reds: ReadonlyArray<HostRed> }) => {
    const pairs = new Map<string, ReadonlyArray<string>>()
    for (const { redOn, passesOn, id } of input.reds) {
      const pair = `fails alone on ${redOn}, passes on ${passesOn}`
      pairs.set(pair, [...(pairs.get(pair) ?? []), id])
    }

    return [...pairs].map(([pair, ids]) => `${input.gate}: HOST RED ${ids.length} ${pair} (${(ids[0] ?? '').slice(0, firstNoteColumns)})`)
  },
  /**
   * A rerun the deadline stopped: a file it finished is answered as in a whole rerun, a file it did not finish keeps its
   * reds and is named (`unanswered`).
   */
  afterCut: (input: { readonly newIds: ReadonlyArray<string>; readonly ranFiles: ReadonlyArray<string>; readonly redIds: ReadonlyArray<string> }) => {
    const ran = new Set(input.ranFiles)
    const red = new Set(input.redIds)
    const answered = (id: string) => ran.has(fileOf(id))

    return {
      newIds: input.newIds.filter(id => !answered(id) || red.has(id)),
      flaky: input.newIds.filter(id => answered(id) && !red.has(id)),
      unanswered: [...new Set(input.newIds.filter(id => !answered(id)).map(fileOf))],
    }
  },
  verdict: (input: {
    readonly gate: string
    readonly failing: ReadonlyArray<string>
    readonly mainReds: ReadonlyArray<string>
    readonly newIds: ReadonlyArray<string>
    readonly flaky: ReadonlyArray<string>
    readonly hostRed: ReadonlyArray<HostRed>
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
      ...LanderTriage.hostRedTexts({ gate: input.gate, reds: input.hostRed }).map(text => `${text}: no flake, fix it for that machine`),
    ]

    return { pass: true, notes }
  },
  /**
   * Whether the floor's own triage ends the gate while the rest still runs: a new red that failed again alone on two hosts
   * (the rest runs beside the rerun, so one host's word is not enough) and that no derived repair would clear.
   */
  refusesEarly: (input: {
    readonly newIds: ReadonlyArray<string>
    readonly untriaged: boolean
    readonly rerunWhere: string
    readonly readsGenerated: (file: string) => boolean
  }) => {
    const hosts = new Set(LanderTriage.triedHosts(input.rerunWhere))

    return !input.untriaged && hosts.size > 1 && input.newIds.some(id => !input.readsGenerated(id.split(' > ')[0] ?? id))
  },
  /** `known` ids were excused without a rerun: their row is marked, so it renews no excuse (`LanderFlakes.recent`). */
  flakeRows: (input: {
    readonly time: string
    readonly members: ReadonlyArray<string>
    readonly flaky: ReadonlyArray<string>
    readonly known: ReadonlyArray<string>
  }) =>
    input.flaky
      .filter(id => id !== '')
      .map(id => `${input.time} line=${input.known.includes(id) ? knownMark : ''}${input.members.join(',')} ${id}\n`)
      .join(''),
  rerunWhere: (rerunWhere: string) =>
    rerunWhere
      .split('\n')
      .flatMap(line => (line.startsWith('RERAN ') ? [line.slice('RERAN '.length)] : []))
      .at(-1) ?? '',
  skipStep: (steps: ReadonlyArray<{ readonly step: string; readonly rc: string | undefined; readonly killed: boolean }>) =>
    steps.find(step => !step.killed && step.rc !== '0')?.step,
  hostDeath,
  hostRetrySteps: (steps: ReadonlyArray<{ readonly step: string; readonly rc: string | undefined; readonly killed: boolean }>) =>
    steps.filter(hostDeath).map(step => step.step),
  hostNote: (input: { readonly step: string; readonly why: string }) =>
    `the machine ran out of memory: ${input.step} was killed twice (${input.why}), so the line was never gated; the queue requeues it\n`,
}
