import { Host } from '@notrecode/host'
import { Effect, FileSystem, type PlatformError, Path } from 'effect'
import { compareSwitch } from '@notrecode/web-testing/screenshot-write'
import { type Check, Checks } from '../check.ts'
import { Commands } from '../command.ts'

/**
 * `plans/17` W7: the committed screenshots are only refreshed by hand (`NOTRECODE_SCREENSHOTS=1`), so nothing said whether
 * they still matched the UI. This check runs that same suite with the same switch over a *copy* of the checkout (a
 * rewrite must never touch the shared working copy, or a person's `git status` becomes the report) and reads the
 * writer's own verdicts: every capture it rewrote names real drift, and `kept` is the only green one
 * (`packages/web-testing/src/screenshot-write.ts` — a rewrite means at least 0.1 % of the pixels changed).
 *
 * A rewrite is not the only way that run can prove less than it claims: a suite that exits zero after one checkpoint
 * keeps one picture and rewrites none, so "no rewrite" alone read as current. The gate therefore also needs exactly one
 * verdict per picture the suite writes — the inventory below, never the lines the run happened to print — and no
 * picture reported twice or reported for a checkpoint that no longer exists.
 *
 * The comparison is per host: Chromium rasterizes fonts per OS, so a picture captured on Linux differs from the same
 * page drawn on macOS by far more than the writer's 0.1 % threshold. The committed pictures were captured on Linux, so this
 * check runs there and skips elsewhere with that reason — a skip the report keeps, never a failure on a laptop whose
 * fonts were never the reference.
 */

/** The one suite that writes the committed web screenshots, and the switch its writer reads. */
const testFile = 'apps/web/test/web.system.test.ts'
const writerSwitch = 'NOTRECODE_SCREENSHOTS'

/**
 * Every picture that suite writes: one per checkpoint per viewport, because it shoots through a `shoot(name)` that
 * prefixes the viewport. `05-drawer` is the phone's menu drawer — a wide screen has no drawer to open.
 *
 * This list is the only thing that decides whether a run reported everything the suite writes; the lines a run printed
 * never do (a suite that stopped after one checkpoint still exits zero). Add or remove a name in the same change that
 * adds or removes a `shoot(…)` call in `testFile`, then refresh the committed captures on `pinned` below.
 */
const viewports = ['desktop', 'phone'] as const
const checkpoints = [
  '01-empty',
  '02-conversation',
  '03-approval',
  '04-tool-expanded',
  '05-drawer',
  '06-usage',
  '07-picker',
  '08-palette',
  '09-search',
  '10-steer-queued',
  '11-steer-applied',
] as const
const phoneOnly = ['05-drawer']
const expectedShots: ReadonlyArray<string> = viewports.flatMap(viewport =>
  checkpoints.filter(checkpoint => viewport === 'phone' || !phoneOnly.includes(checkpoint)).map(checkpoint => `${viewport}-${checkpoint}.webp`),
)

/** Where that inventory lives: the one file a person edits when the suite gains or loses a checkpoint. */
const inventoryFile = 'verification/src/checks/web-screenshots.ts'

/** The host the committed pictures were captured on: the reference its fonts are compared against. */
const pinned = 'linux'

/** A directory the copy links instead of copying: installed packages, and the two histories a checkout carries. */
const skipped = ['node_modules', '.git', '.jj']

/** One writer line: `kept <file> (0.0000)`, or `rewritten <file> (0.4312)` past the threshold. */
const writerLine = /(?:^|\s)(kept|rewritten) (\S+\.webp) \(([^)]*)\)\s*$/u

/** The reporter's own colour: stripped before a line is read, since it sits between the indent and the verdict. */
const escape = '\u001b'
const color = new RegExp(`${escape}\\[[0-9;]*m`, 'gu')

/** What one run reported, per capture: `kept` left the committed picture alone, `rewritten` wrote a new one. */
interface ScreenshotRun {
  readonly kept: ReadonlyArray<string>
  /** Each drifted picture with the writer's own detail: the changed pixel share, or why it wrote (`missing`). */
  readonly rewritten: ReadonlyArray<{ readonly name: string; readonly detail: string }>
}

/** How a run's reported filenames compare with the inventory: the three ways a run can look green but prove less. */
interface ScreenshotAudit {
  /** Expected pictures the run never reported, in inventory order. */
  readonly missing: ReadonlyArray<string>
  /** Pictures reported more than once: one checkpoint is one picture, so a repeat describes no stored state. */
  readonly duplicate: ReadonlyArray<string>
  /** Pictures no checkpoint writes any more, so nothing in the UI is compared to them. */
  readonly unexpected: ReadonlyArray<string>
}

/** One run's decision, from its exit code and its output alone — no test runs here, so a fixture can prove the rule. */
interface ScreenshotGate extends ScreenshotAudit {
  /** Only a passing suite that reported exactly one `kept` verdict per expected picture is green. */
  readonly passed: boolean
  readonly kept: ReadonlyArray<string>
  readonly rewritten: ScreenshotRun['rewritten']
  /** The line the report shows when the run is not green. */
  readonly message: string
  /** The lines a person reads to fix it; empty only when the run is green. */
  readonly evidence: ReadonlyArray<string>
}

/**
 * The verdict of one run, from its output alone: nothing here runs a test, so the rule that decides "the committed
 * screenshots are current" is proven by a fixture rather than by the suite this check spawns.
 */
export class WebScreenshots {
  static readonly testFile = testFile

  /** The pictures a complete run reports, exactly once each: what `missing`, `duplicate` and `unexpected` are read against. */
  static readonly expected = expectedShots

  static verdict(output: string): ScreenshotRun {
    const kept: Array<string> = []
    const rewritten: Array<{ name: string; detail: string }> = []
    for (const line of output.split('\n')) {
      const matched = writerLine.exec(line.replace(color, ''))
      if (matched === null) continue
      const [, kind, name, detail] = matched
      if (name === undefined || detail === undefined) continue
      if (kind === 'kept') kept.push(name)
      else rewritten.push({ name, detail })
    }
    return { kept, rewritten }
  }

  /** The line a person reads when pictures drifted: each capture, and what the writer said about it. */
  static drift(run: ScreenshotRun): string {
    return run.rewritten.map(picture => `${picture.name} (${picture.detail})`).join(', ')
  }

  /** A run's reported filenames against the inventory: what it never reported, what it reported twice, what it invented. */
  static audit(reported: ReadonlyArray<string>): ScreenshotAudit {
    const times = new Map<string, number>()
    for (const name of reported) times.set(name, (times.get(name) ?? 0) + 1)
    return {
      missing: expectedShots.filter(name => !times.has(name)),
      duplicate: [...times].flatMap(([name, count]) => (count > 1 ? [name] : [])),
      unexpected: [...times.keys()].filter(name => !expectedShots.includes(name)),
    }
  }

  /**
   * The rule `plans/17` W7 needs: a passing suite, no rewrite, and exactly one verdict for every picture the suite writes.
   * The first failure the run describes wins, in the order a person would fix them — the suite, the drift, then the gaps.
   */
  static gate(input: { readonly exitCode: number; readonly stdout: string; readonly stderr: string }): ScreenshotGate {
    const run = WebScreenshots.verdict(`${input.stdout}\n${input.stderr}`)
    const audit = WebScreenshots.audit([...run.kept, ...run.rewritten.map(picture => picture.name)])
    const decide = (message: string, evidence: ReadonlyArray<string>): ScreenshotGate => ({
      ...audit,
      passed: false,
      kept: run.kept,
      rewritten: run.rewritten,
      message,
      evidence,
    })
    if (input.exitCode !== 0)
      return decide(
        `${testFile} exited ${String(input.exitCode)} with ${writerSwitch}=1: the pictures it kept are only evidence once the suite itself passes`,
        [Checks.tail(input.stdout, input.stderr)],
      )
    if (run.rewritten.length > 0)
      return decide(`${String(run.rewritten.length)} committed screenshot(s) drifted from the UI: ${WebScreenshots.drift(run)}`, [
        ...run.rewritten.map(picture => `${picture.name}: ${picture.detail}`),
        `→ refresh them on ${pinned}: ${writerSwitch}=1 pnpm exec vitest run ${testFile}`,
      ])
    const groups = (
      [
        ['missing', audit.missing],
        ['duplicate', audit.duplicate],
        ['unexpected', audit.unexpected],
      ] as const
    ).filter(([, names]) => names.length > 0)
    if (groups.length > 0) {
      const reported = run.kept.length + run.rewritten.length
      return decide(
        `${writerSwitch}=1 reported ${String(reported)} verdict(s) for the ${String(expectedShots.length)} pictures ${testFile} writes (${groups
          .map(([label, names]) => `${label} ${String(names.length)}`)
          .join(', ')}): exactly one verdict per picture is the only green run`,
        [
          ...groups.map(([label, names]) => `${label} (${String(names.length)}): ${names.join(', ')}`),
          audit.duplicate.length === 0
            ? `→ delete a stale picture no checkpoint writes any more, and add the missing checkpoint to the inventory the way ${inventoryFile} says`
            : `→ one checkpoint is one shot: a repeated name means ${testFile} shot the same picture twice`,
          `→ the inventory is next to \`testFile\` in ${inventoryFile}; update it in the change that adds or removes a \`shoot(…)\` call`,
        ],
      )
    }
    return {
      ...audit,
      passed: true,
      kept: run.kept,
      rewritten: run.rewritten,
      message: `all ${String(run.kept.length)} committed screenshots are the UI this checkout draws, and every one of the ${String(expectedShots.length)} pictures ${testFile} writes reported exactly once`,
      evidence: [],
    }
  }
}

/**
 * Copies the checkout without its installed packages and histories, and links those back: the copy runs the packages
 * the checkout has installed, and every capture the writer rewrites lands in the copy.
 */
const copyTree = Effect.fn('copy tree')(function* (options: {
  readonly from: string
  readonly to: string
}): Effect.fn.Return<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  yield* fs.makeDirectory(options.to, { recursive: true })
  const entries = yield* fs.readDirectoryEntries(options.from)
  yield* Effect.forEach(
    entries,
    entry => {
      const source = path.join(options.from, entry.name)
      const target = path.join(options.to, entry.name)
      if (skipped.includes(entry.name)) return entry.type === 'Directory' ? fs.symlink(source, target) : Effect.void
      if (entry.type === 'Directory') return copyTree({ from: source, to: target })
      // A symbolic link the checkout itself carries is not this check's business: the report names files it wrote, and
      // a link to nothing would fail the copy for a reason the check cannot explain.
      return entry.type === 'File' ? fs.copyFile(source, target) : Effect.void
    },
    { concurrency: 8 },
  )
})

export const webScreenshots: Check = {
  id: 'web/screenshots-current',
  title: 'The committed web screenshots still match the UI the checkout draws',
  cost: 'machine',
  slow: true,
  ledger: 'W7',
  requires: {
    platforms: [pinned],
    note: `the committed pictures were captured on ${pinned}; Chromium rasterizes fonts per OS, so another host would rewrite every picture for a reason no fix explains (run it there to read the drift line by line)`,
  },
  run: context =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      // A copy, never the checkout: `NOTRECODE_SCREENSHOTS=1` writes every picture it does not keep.
      const copy = yield* Commands.tempDirectory('notrecode-web-screenshots-')
      yield* Commands.asCheck(copyTree({ from: context.repoRoot, to: copy }), 'could not copy the checkout for the screenshot run')
      const result = yield* Commands.run({
        // The checkout's own vitest, run in the copy: `pnpm exec` would reinstall the workspace it is started in.
        command: (yield* Host).execPath,
        args: [path.join(context.repoRoot, 'node_modules', 'vitest', 'vitest.mjs'), 'run', testFile, '--project', 'system'],
        cwd: copy,
        // The committed pictures are PNGs this slice does not convert: the writer compares against them, so an unchanged
        // screen reports `kept` instead of a `missing` rewrite under the WebP name.
        env: { [writerSwitch]: '1', [compareSwitch]: '1' },
        timeoutMs: 600_000,
      })
      const output = `${result.stdout}\n${result.stderr}`
      const gate = WebScreenshots.gate({ exitCode: result.exitCode, stdout: result.stdout, stderr: result.stderr })
      // One gate, in the order a person fixes it: the suite, the drift, then the pictures the run never reported.
      yield* Checks.requireThat(gate.passed, gate.message, gate.evidence.join('\n') || Checks.quote(output, 12))

      return Checks.passed(gate.message, Checks.quote(gate.kept.map(name => `kept ${name}`).join('\n'), 8))
    }),
}
