import { Effect, Path } from 'effect'
import { type Check, CheckFailure, Checks } from '../check.ts'
import { Commands } from '../command.ts'

/**
 * plans/17 AT4, RL3 and SR2 were Chromium-only: `apps/web/test/dev-session.ts` launched `chromium`, so a real-clipboard
 * paste, the relay's pairing handshake through WebCrypto and the replay page driven by a finger proved their claim on
 * one engine. `dev-session.ts` now takes `NOTRECODE_BROWSER=chromium|webkit|firefox`, and this check is what makes the
 * other two run: the same three files again, on WebKit and Firefox, one engine × file per row of the report.
 *
 * A skipped file is not evidence (`verification/README.md`), and neither is an engine that never ran: a run that stops
 * early, or a file whose tests all skipped, fails here and says which engine × file is missing. The verdict is pure —
 * vitest's own stdout in — so `verification/test/browser-engines-check.test.ts` proves the reporting without a browser.
 */

/** The engines beyond Chromium. Chromium is the suite's default and its own run stays in the system project. */
export type Engine = 'webkit' | 'firefox'

const engines: ReadonlyArray<Engine> = ['webkit', 'firefox']

/** One test file and the ledger row it closes: the claim that used to be Chromium's alone. */
interface Target {
  readonly file: string
  readonly ledger: string
  readonly title: string
}

const targets: ReadonlyArray<Target> = [
  {
    file: 'apps/web/test/clipboard-image.system.test.ts',
    ledger: 'AT4',
    title: 'an image written to the real clipboard pastes into the composer as an attachment',
  },
  {
    file: 'plugins/relay/test/pair-browser.system.test.ts',
    ledger: 'RL3',
    title: 'the pairing page completes the relay handshake in the browser (X25519 and Ed25519 in WebCrypto)',
  },
  {
    file: 'plugins/replay/test/web/replay-phone.system.test.ts',
    ledger: 'SR2',
    title: 'a finger plays, steps and copies a recording at 390 px',
  },
]

/** One engine × file run, as vitest printed it. */
export interface Trial {
  readonly engine: Engine
  readonly file: string
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/**
 * A verdict in the shape the report writes it: what the check says, and the output that proves it. A failure also
 * carries the way back in — the command that reproduces it on that engine — so the report never dead-ends.
 */
export type Verdict =
  | { readonly status: 'passed'; readonly detail: string; readonly evidence: string }
  | { readonly status: 'failed'; readonly detail: string; readonly hint: string; readonly evidence: string }

/** One engine × file that did not report a passing test, with the line that says why. */
interface Failed {
  readonly engine: Engine
  readonly target: Target
  readonly reason: string
}

/** The escape byte, spelled without a control character in a regex (`no-control-regex` refuses those literals). */
const ESCAPE = String.fromCodePoint(0x1b)

/** One SGR sequence: what vitest wraps a count, a `✓` or a `FAIL` in when its output is a pipe, not a terminal. */
const COLOUR = new RegExp(`${ESCAPE}\\[[0-9;]*m`, 'gu')

/** vitest's report as plain text, so every pattern below reads the counts and the labels themselves. */
const plain = (text: string) => text.replace(COLOUR, '')

/** vitest's own count of passing tests: a file that was skipped, or collected nothing, reports 0 here. */
const passedOf = (stdout: string) => {
  const count = /Tests\s+(\d+) passed/u.exec(plain(stdout))?.[1]
  return count === undefined ? 0 : Number.parseInt(count, 10)
}

/**
 * The first lines that say what the browser did not do: vitest's `FAIL` line and the error under it. A failure whose
 * output names no `FAIL` line (a crashed worker, a missing binary) keeps the head of the output instead.
 */
const assertionOf = (trial: Trial) => {
  const lines = plain(`${trial.stdout}\n${trial.stderr}`)
    .split('\n')
    .map(line => line.trim())
  const start = lines.findIndex(line => line.startsWith('FAIL'))
  if (start === -1) return Checks.tail(trial.stdout, trial.stderr, 4)
  return lines
    .slice(start, start + 4)
    .filter(line => line !== '')
    .join('\n')
}

/** Why this run proved nothing, or an empty string when it reported at least one passing test and exited 0. */
const reasonOf = (trial: Trial) => {
  const passed = passedOf(trial.stdout)
  if (trial.exitCode !== 0) return `exited ${trial.exitCode}: ${assertionOf(trial)}`
  if (passed === 0) return 'exited 0 but reported no passing test (a skipped file is not evidence)'
  return ''
}

export class BrowserEngines {
  static readonly targets = targets
  static readonly engines = engines
  static readonly passedOf = passedOf

  /**
   * The verdict over every engine × file: a failure names the engine, the file and its ledger row, and the one command
   * that reproduces it. An engine × file missing from `trials` never ran, which fails the same way — a check that only
   * got through half its runs has not proved the other half.
   */
  static verdict(trials: ReadonlyArray<Trial>): Verdict {
    const failures: Array<Failed> = []
    for (const engine of engines)
      for (const target of targets) {
        const trial = trials.find(each => each.engine === engine && each.file === target.file)
        if (trial === undefined) {
          failures.push({ engine, target, reason: 'never ran' })
          continue
        }
        const reason = reasonOf(trial)
        if (reason !== '') failures.push({ engine, target, reason })
      }
    const grid = trials.map(trial => {
      const ledger = targets.find(target => target.file === trial.file)?.ledger ?? '?'
      return `${trial.engine} × ${trial.file} (${ledger}): ${passedOf(trial.stdout)} passing, exit ${trial.exitCode}`
    })
    if (failures.length === 0)
      return {
        status: 'passed',
        detail: `${trials.length} engine × file runs reported a passing test: WebKit and Firefox both run the three Chromium-only files (AT4, RL3, SR2)`,
        evidence: grid.join('\n'),
      }
    const total = engines.length * targets.length
    return {
      status: 'failed',
      detail: `${failures.length} of ${total} engine × file runs proved nothing: ${failures
        .map(failure => `${failure.engine} × ${failure.target.file} (${failure.target.ledger}) ${failure.reason}`)
        .join('; ')}`,
      hint: [
        ...failures.map(
          failure => `Reproduce it on that engine: NOTRECODE_BROWSER=${failure.engine} pnpm exec vitest run ${failure.target.file} --project system`,
        ),
        'Then read the failure: an engine that cannot do what the file asserts is the finding, not a reason to skip it.',
      ].join('\n'),
      evidence: [grid.join('\n'), '', ...failures.map(failure => `${failure.engine} × ${failure.target.file}: ${failure.reason}`)].join('\n'),
    }
  }
}

/**
 * The check. Six runs of a real browser against a real Vite dev server, ~1 min on an idle machine; the engines come
 * from `pnpm exec playwright install webkit firefox` in the user's cache, never from this repository.
 */
export const browserEngines: Check = {
  id: 'web/browser-engines',
  title: 'The real-clipboard paste, the relay pairing and the replay page pass on WebKit and Firefox, not only Chromium',
  cost: 'machine',
  slow: true,
  ledger: 'AT4, RL3, SR2',
  requires: {
    binaries: ['pnpm'],
    note: "Playwright's WebKit and Firefox (`pnpm exec playwright install webkit firefox`); six system test files of a dev server and a real browser, ~1 min idle",
  },
  run: context =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      const trials: Array<Trial> = []
      for (const engine of engines)
        for (const target of targets) {
          const result = yield* Commands.run({
            command: 'pnpm',
            args: ['exec', 'vitest', 'run', path.join(context.repoRoot, target.file), '--project', 'system'],
            cwd: context.repoRoot,
            env: { NOTRECODE_BROWSER: engine },
            timeoutMs: 180_000,
          })
          trials.push({ engine, file: target.file, exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr })
        }
      const verdict = BrowserEngines.verdict(trials)
      if (verdict.status === 'failed') return yield* Effect.fail(new CheckFailure({ message: verdict.detail, hint: verdict.hint, evidence: verdict.evidence }))

      return Checks.passed(verdict.detail, verdict.evidence)
    }),
}
