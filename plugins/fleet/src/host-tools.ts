import { Toolchain, type ToolRequirement } from '@notrecode/toolchain/toolchain'
import type { HostTool, HostToolStep, ToolReading } from './contracts.ts'

/** A tool a fleet machine needs. The floors are `Toolchain.requirements`; this adds what only work sent over the fleet asks for. */
interface FleetTool {
  readonly tool: string
  /** The oldest release that works; null when any does. */
  readonly minimum: string | null
  readonly required: boolean
  readonly why: string
  /** What adds it when that machine's package manager names no command; null says to use the manager it came from. */
  readonly upgrade: string | null
  readonly command: string | null
  /**
   * How its version is held against this machine's: `same` must be equal, `not-older` may be newer, `none` is not
   * compared.
   */
  readonly against: 'same' | 'not-older' | 'none'
}

/** What test runs over ssh and landing gates keep free before they start anything (`min_disk_mb` of `tooling/test-remote/host.sh`). */
const neededDiskBytes = 10_000 * 1024 ** 2

/**
 * git and jj are optional for an installation, but every run sent to a machine unpacks a git pack, and a test that starts
 * jj goes only to a machine with the same jj (`tooling/test-remote/tools.ts`).
 */
const fromManifest = (row: ToolRequirement): FleetTool => ({
  tool: row.tool,
  minimum: row.minimum,
  required: true,
  why: row.why.replaceAll('`', ''),
  upgrade: null,
  command: null,
  against: row.tool === 'jj' ? 'same' : 'not-older',
})

const catalog: ReadonlyArray<FleetTool> = [
  ...Toolchain.requirements.map(fromManifest),
  {
    tool: 'flock',
    minimum: null,
    required: true,
    why: 'test runs and landings on one machine take turns with it',
    upgrade: 'Install it on that machine: the util-linux package on Linux, the flock formula of Homebrew on a Mac.',
    command: null,
    against: 'none',
  },
  {
    tool: 'perl',
    minimum: null,
    required: true,
    why: 'test runs over ssh read their queue with it',
    upgrade: 'Install the perl package on that machine.',
    command: null,
    against: 'none',
  },
  {
    tool: 'chromium',
    minimum: null,
    required: false,
    why: 'browser tests open pages in the Chromium build Playwright downloads',
    upgrade: 'In a NOTREcode checkout on that machine, download it:',
    command: 'pnpm exec playwright install chromium',
    against: 'not-older',
  },
  {
    tool: 'bun',
    minimum: null,
    required: false,
    why: 'only the few tests of the Bun runtime start it',
    upgrade: 'Install it with that machine’s package manager.',
    command: null,
    against: 'none',
  },
]

/** An absent optional tool that is still worth a warning, because a whole kind of work cannot run there without it. */
const missedWhenAbsent = new Set(['chromium'])

/** Chromium's build is one number, not `major.minor.patch`; both compare by their numbers in order. */
const compare = (left: string, right: string) =>
  left.includes('.') || right.includes('.') ? Toolchain.compareVersions(left, right) : Number(left) - Number(right)

type Judged = Pick<HostTool, 'finding' | 'severity' | 'sentence' | 'next' | 'command' | 'updates'>

const fine: Judged = { finding: 'ok', severity: 'none', sentence: '', next: null, command: null, updates: false }

const judge = (input: {
  readonly tool: FleetTool
  readonly reading: ToolReading | undefined
  readonly here: string | null
  /** What people call the machine that sends the work. */
  readonly hereName: string
  readonly step: HostToolStep | undefined
}): Judged => {
  const { tool, reading, here, hereName } = input
  // Every tool without words of its own has a floor.
  const wanted = tool.against === 'same' && here !== null ? here : `${tool.minimum} or newer`
  const byHand =
    reading?.state === 'missing'
      ? `Install ${tool.tool} ${wanted} on that machine with its package manager.`
      : `Update ${tool.tool} to ${wanted} on that machine with its package manager.`
  const step =
    input.step === undefined
      ? { next: tool.upgrade ?? byHand, command: tool.command, updates: false }
      : {
          next: input.step.note === '' ? 'NOTREcode can do this when you ask, or run it on that machine:' : input.step.note,
          command: input.step.command,
          updates: input.step.by === 'notrecode',
        }
  if (reading === undefined || reading.state === 'unreadable')
    return {
      finding: 'unknown',
      severity: 'none',
      sentence: reading === undefined ? `${tool.tool} was not read.` : `${tool.tool} did not say which version it is.`,
      next: tool.tool === 'chromium' || reading === undefined ? null : 'Run this on that machine to see why:',
      command: tool.tool === 'chromium' || reading === undefined ? null : `${tool.tool} --version`,
      updates: false,
    }
  if (reading.state === 'missing') {
    if (!tool.required && !missedWhenAbsent.has(tool.tool)) return { ...fine, finding: 'not-needed' }
    return { finding: 'missing', severity: tool.required ? 'blocking' : 'warning', sentence: `${tool.tool} is not installed.`, ...step }
  }
  const { version } = reading
  if (version === null) return fine
  if (tool.minimum !== null && compare(version, tool.minimum) < 0)
    return {
      finding: 'below-minimum',
      severity: 'blocking',
      sentence: `${tool.tool} ${version} is too old: ${tool.minimum} is the oldest that works.`,
      ...step,
    }
  if (tool.against === 'none') return fine
  if (here === null)
    return tool.against === 'same' ? { ...fine, finding: 'unknown', sentence: `${tool.tool} on ${hereName} was not read, so the two were not compared.` } : fine
  const difference = compare(version, here)
  if (difference < 0)
    return {
      finding: 'older-than-here',
      severity: tool.against === 'same' ? 'blocking' : 'warning',
      sentence:
        tool.against === 'same'
          ? `${tool.tool} ${version} is older than the ${here} on ${hereName}, so work that uses ${tool.tool} is not sent there.`
          : `${tool.tool} ${version} is older than the ${here} on ${hereName}.`,
      ...step,
    }
  if (difference > 0 && tool.against === 'same')
    return {
      finding: 'newer-than-here',
      severity: 'blocking',
      sentence: `${tool.tool} ${version} is newer than the ${here} on ${hereName}, so work that uses ${tool.tool} is not sent there.`,
      next: `Update ${tool.tool} on ${hereName} to ${version}, with the package manager it came from.`,
      command: null,
      updates: false,
    }
  return fine
}

const gigabytes = (bytes: number) => `${(bytes / 1024 ** 3).toFixed(1)} GB`

const diskName = 'free disk'

const disk = (freeBytes: number | null): HostTool => {
  const low = freeBytes !== null && freeBytes < neededDiskBytes
  return {
    tool: diskName,
    version: freeBytes === null ? null : gigabytes(freeBytes),
    minimum: gigabytes(neededDiskBytes),
    here: null,
    required: true,
    why: 'with less, test runs and landings start nothing there',
    ...(freeBytes === null
      ? { ...fine, finding: 'unknown' as const, sentence: 'Its free disk was not read.' }
      : low
        ? {
            finding: 'low' as const,
            severity: 'blocking' as const,
            sentence: `${gigabytes(freeBytes)} are free: under ${gigabytes(neededDiskBytes)} no test run or landing starts.`,
            next: 'Free space on that machine. Run this here to see what NOTREcode left there:',
            command: 'notre leftovers list',
            updates: false,
          }
        : fine),
  }
}

/** The version of a tool in a list of readings; null when it was not read, or is not installed. */
const versionIn = (readings: ReadonlyArray<ToolReading>, tool: string) => readings.find(reading => reading.tool === tool)?.version ?? null

/** What a fleet machine needs, and how what it answered compares with the oldest that works and with this machine. */
export const HostTools = {
  catalog,
  neededDiskBytes,
  /** The row that is no tool: how much disk is free. */
  disk: diskName,
  /** Whether both machines must have the same release of it, so a newer one is no better than an older one. */
  mustMatch: (tool: string) => catalog.find(each => each.tool === tool)?.against === 'same',
  /** The rule that decides which version a tool is raised to, in one sentence. */
  ruleOf: (input: { readonly tool: string; readonly hereName: string }) => {
    const known = catalog.find(each => each.tool === input.tool)
    if (known?.against === 'same') return `the same as ${input.hereName}`
    return `${known?.minimum ?? 'any'} or newer works; raised to what ${input.hereName} has`
  },
  judged: (input: {
    readonly readings: ReadonlyArray<ToolReading>
    /** This machine's own readings; empty when it could not be read, and then nothing is called older or newer. */
    readonly here: ReadonlyArray<ToolReading>
    readonly hereName: string
    readonly steps: ReadonlyArray<HostToolStep>
    readonly freeDiskBytes: number | null
  }): ReadonlyArray<HostTool> => [
    ...catalog.map((tool): HostTool => {
      const reading = input.readings.find(each => each.tool === tool.tool)
      const here = tool.against === 'none' ? null : versionIn(input.here, tool.tool)
      return {
        tool: tool.tool,
        version: reading?.version ?? null,
        minimum: tool.minimum,
        here,
        required: tool.required,
        why: tool.why,
        ...judge({ tool, reading, here, hereName: input.hereName, step: input.steps.find(step => step.tool === tool.tool) }),
      }
    }),
    disk(input.freeDiskBytes),
  ],
}
