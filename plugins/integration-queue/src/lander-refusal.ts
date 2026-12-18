import { LanderTestLog } from './lander-test-log.ts'

/**
 * What a lander refusal carries so a helper fixes it without an ssh roundtrip (one-landing-path P16): `repro=<sha>
 * <command>`, the staged commit with the exact command that reruns each red step after an install (a checkout of the sha
 * is a fresh one), and the last 40 lines of the red logs. Several red steps rerun each to its end, `install && { a; b; }`,
 * and share the 40 lines under one `== <step>` header each.
 */

const tailLines = 40
const columns = 200
const maxFiles = 10

const colourCodes = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'gu')

const staticCommands = new Map([
  ['typecheck', 'node --run typecheck'],
  ['lint', 'node --run lint'],
  ['fmt', 'node --run fmt:check'],
  ['regen', 'node --run regen -- --check'],
  ['map', 'node verification/src/scratch/main.ts map --check'],
  ['features', 'node --run features:check'],
])

const logLines = (log: string) => {
  const lines = log.replaceAll(colourCodes, '').split('\n')

  return log.endsWith('\n') ? lines.slice(0, -1) : lines
}

const lastLines = (lines: ReadonlyArray<string>, count: number) => lines.slice(Math.max(0, lines.length - count)).map(line => line.slice(0, columns))

export const LanderRefusal = {
  /** The reds when they name this gate, else the gate alone. */
  redSteps: (input: { readonly gate: string; readonly reds: string }) => {
    const reds = input.reds.split(',').filter(step => step !== '')

    return reds.includes(input.gate) ? reds : [input.gate]
  },
  /** The command that reruns one step alone; a test step reruns its failing files, else the files the line edited. */
  stepCommand: (input: { readonly step: string; readonly log: string; readonly tests: ReadonlyArray<string>; readonly maxWorkers: number }) => {
    if (input.step === 'tests' || input.step === 'system') {
      const failing = [...new Set(LanderTestLog.failingIds(input.log).map(id => id.split(' > ')[0] ?? id))].toSorted().slice(0, maxFiles)
      const files = failing.length > 0 ? failing : input.tests
      const [project, workers] = input.step === 'system' ? ['system', 2] : ['unit', input.maxWorkers]

      return [`pnpm exec vitest run --project ${project} --maxWorkers=${workers}`, ...files].join(' ')
    }

    return staticCommands.get(input.step)
  },
  repro: (input: { readonly sha: string; readonly commands: ReadonlyArray<string> }) => {
    const [only] = input.commands
    if (only === undefined) return undefined
    const commands = input.commands.length === 1 ? only : `{ ${input.commands.join('; ')}; }`

    return `${input.sha} pnpm install --frozen-lockfile && ${commands}`
  },
  /**
   * One red step keeps its log's last 40 lines; several keep a share each, blank lines dropped, under their step's
   * header. A step with no log (`log` undefined) still counts toward the share and prints nothing.
   */
  logTail: (input: { readonly logs: ReadonlyArray<{ readonly step: string; readonly log?: string | undefined }> }) => {
    const [only] = input.logs
    if (input.logs.length === 1 && only !== undefined) return only.log === undefined ? '' : lastLines(logLines(only.log), tailLines).join('\n')
    const each = Math.floor(tailLines / input.logs.length) - 1

    return input.logs
      .flatMap(entry =>
        entry.log === undefined
          ? []
          : [
              `== ${entry.step}`,
              ...lastLines(
                logLines(entry.log).filter(line => line.trim() !== ''),
                each,
              ),
            ],
      )
      .join('\n')
  },
}
