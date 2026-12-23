import * as NodeServices from '@effect/platform-node/NodeServices'
import { describe, expect, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { webScreenshots, WebScreenshots } from '../src/checks/web-screenshots.ts'

/**
 * plans/17 W7's rule, proven on a fixture instead of on the suite the check spawns: a run's `rewritten` lines are drift,
 * `kept` is the only green verdict, and a run is only complete once it reported exactly one verdict per picture the
 * suite writes. The fixture is the shape vitest prints — its own prefixes, then the writer's
 * `kept <file> (<share>)` or `rewritten <file> (<share or why>)` line.
 */
const kept = (name: string, share = '0.0000') => `\u001b[22m\u001b[39mkept ${name} (${share})`
const rewritten = (name: string, detail: string) => `\u001b[22m\u001b[39mrewritten ${name} (${detail})`

/**
 * What a clean run looks like: the reporter's own lines around every verdict the suite prints. Spelled out here rather
 * than read from the check, so the inventory the gate compares against is proven against the order's checkpoint list
 * and not against itself.
 */
const checkpoints = [
  '01-empty',
  '02-conversation',
  '03-approval',
  '04-tool-expanded',
  '06-usage',
  '07-picker',
  '08-palette',
  '09-search',
  '10-steer-queued',
  '11-steer-applied',
]

/** Both viewports shoot every checkpoint; the phone draws the menu drawer a wide screen has no room for. */
const expected = [...checkpoints.flatMap(checkpoint => [`desktop-${checkpoint}.webp`, `phone-${checkpoint}.webp`]), 'phone-05-drawer.webp'].sort()

const complete = expected.map(name => kept(name))

const run = (lines: ReadonlyArray<string>) =>
  ['stdout | apps/web/test/web.system.test.ts > NOTREcode web app > picks a model, steers a running turn', ...lines, 'Test Files  1 passed (1)'].join('\n')

/** One run's decision, as the check makes it: the exit code the suite left, then what its output reported. */
const gateOf = (stdout: string, exitCode = 0) => WebScreenshots.gate({ exitCode, stdout, stderr: '' })

const group = (label: string, names: ReadonlyArray<string>) => `${label} (${String(names.length)})`

describe('the screenshots-current check', () => {
  it('reads a clean run as every picture kept, and nothing drifted', () => {
    const verdict = WebScreenshots.verdict(run([kept('desktop-01-empty.webp'), kept('desktop-02-conversation.webp', '0.0004')]))
    expect(verdict.kept).toEqual(['desktop-01-empty.webp', 'desktop-02-conversation.webp'])
    expect(verdict.rewritten).toEqual([])
    expect(WebScreenshots.drift(verdict)).toBe('')
  })

  it('turns a "compared above threshold" into drift, naming the PNG and the share the writer measured', () => {
    const verdict = WebScreenshots.verdict(
      run([kept('desktop-01-empty.webp'), rewritten('desktop-02-conversation.webp', '0.4312'), rewritten('phone-02-conversation.webp', 'missing')]),
    )
    expect(verdict.kept).toEqual(['desktop-01-empty.webp'])
    expect(WebScreenshots.drift(verdict)).toBe('desktop-02-conversation.webp (0.4312), phone-02-conversation.webp (missing)')
  })

  it('proves nothing from a run that reported no picture at all', () => {
    const gate = gateOf('Test Files  1 passed (1)\n      Tests  1 passed (1)')
    expect(gate.passed).toBe(false)
    expect(gate.kept).toEqual([])
    expect(gate.rewritten).toEqual([])
    expect(gate.missing).toEqual(expected)
  })

  it('passes only when a passing suite reported exactly one kept verdict for every expected picture', () => {
    const gate = gateOf(run(complete))
    expect(gate.passed).toBe(true)
    expect(gate.kept).toEqual([...expected])
    expect([...gate.missing, ...gate.duplicate, ...gate.unexpected]).toEqual([])
    expect(gate.evidence).toEqual([])
  })

  it('fails a partial green run, naming the pictures a passing suite never reported', () => {
    // The trap plans/17 W7's gate had: a suite that exits zero, and one legitimate line to show for it.
    const gate = gateOf(run([kept('desktop-01-empty.webp')]))
    expect(gate.passed).toBe(false)
    expect(gate.missing.length).toBe(20)
    expect(gate.missing).toContain('phone-05-drawer.webp')
    expect(gate.missing).not.toContain('desktop-01-empty.webp')
    expect(gate.message).toContain('missing 20')
    expect(gate.evidence).toContainEqual(`${group('missing', gate.missing)}: ${gate.missing.join(', ')}`)
  })

  it('fails a picture reported twice, since one checkpoint is one verdict', () => {
    const gate = gateOf(run([...complete, kept('phone-05-drawer.webp')]))
    expect(gate.passed).toBe(false)
    expect(gate.duplicate).toEqual(['phone-05-drawer.webp'])
    expect([gate.missing, gate.unexpected]).toEqual([[], []])
    expect(gate.message).toContain('duplicate 1')
  })

  it('fails a picture no checkpoint writes, instead of counting it towards the total', () => {
    const gate = gateOf(run([...complete, kept('desktop-12-extra.webp')]))
    expect(gate.passed).toBe(false)
    expect(gate.unexpected).toEqual(['desktop-12-extra.webp'])
    expect([gate.missing, gate.duplicate]).toEqual([[], []])
    expect(gate.evidence.join('\n')).toContain('desktop-12-extra.webp')
  })

  it('reports drift before completeness, so a rewritten picture is read as the drift it is', () => {
    const gate = gateOf(run([...complete.filter(name => name !== kept('desktop-03-approval.webp')), rewritten('desktop-03-approval.webp', '0.2048')]))
    expect(gate.passed).toBe(false)
    expect(gate.rewritten).toEqual([{ name: 'desktop-03-approval.webp', detail: '0.2048' }])
    expect(gate.message).toContain('drifted from the UI: desktop-03-approval.webp (0.2048)')
    // Actionable: what to run, where, and with which switch.
    expect(gate.evidence.join('\n')).toContain('NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/web/test/web.system.test.ts')
    expect(gate.evidence.join('\n')).toContain('on linux')
  })

  it('cannot pass on a complete set when the suite itself failed', () => {
    const gate = gateOf(run(complete), 1)
    expect(gate.passed).toBe(false)
    expect(gate.message).toContain('exited 1')
    expect(gate.message).toContain('only evidence once the suite itself passes')
  })

  it('names the inventory to update when a checkpoint is added or removed, not the lines a run printed', () => {
    const gate = gateOf(run(complete.slice(1)))
    expect(gate.passed).toBe(false)
    expect(gate.missing).toEqual([expected[0]])
    expect(gate.evidence.join('\n')).toContain('verification/src/checks/web-screenshots.ts')
    expect(gate.message).toContain('exactly one verdict per picture')
  })

  it('leaves the suite it spawns named once, so the check and the report agree on the file', () => {
    expect(WebScreenshots.testFile).toBe('apps/web/test/web.system.test.ts')
  })

  it('lists the inventory the order names: both viewports, every checkpoint, the phone drawer, all .webp', () => {
    expect([...WebScreenshots.expected].sort()).toEqual(expected)
    expect(WebScreenshots.expected.every(name => name.endsWith('.webp'))).toBe(true)
    expect(WebScreenshots.expected.length).toBe(21)
  })

  it.effect('keeps the inventory in step with the checkpoints the suite shoots, in both directions', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const source = yield* fs.readFileString(path.resolve(import.meta.dirname, '..', '..', WebScreenshots.testFile))
      // Every checkpoint the suite shoots, read from the suite itself: a `shoot('…')` call is one committed picture.
      const shot = [...source.matchAll(/shoot\('([^']+)'\)/gu)].flatMap(match => (match[1] === undefined ? [] : [match[1]]))
      expect(shot.length).toBeGreaterThan(0)
      const inventory = WebScreenshots.expected.map(name => name.replace(/^(?:desktop|phone)-/u, '').replace(/\.webp$/u, ''))
      // Neither direction may drift: a new `shoot(…)` needs a name here, and a name here needs a `shoot(…)`.
      expect([...new Set(inventory)].sort()).toEqual([...new Set(shot)].sort())
      expect(inventory.length).toBe(WebScreenshots.expected.length)
      // The phone-only drawer is the one picture a wide screen has no checkpoint for.
      expect(inventory.filter(name => name === '05-drawer').length).toBe(1)
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it('closes the row it names, and pins the one host whose fonts the committed pictures were captured on', () => {
    expect(webScreenshots.id).toBe('web/screenshots-current')
    expect(webScreenshots.ledger).toBe('W7')
    expect(webScreenshots.requires.platforms).toEqual(['linux'])
  })
})
