import * as NodeCrypto from '@effect/platform-node/NodeCrypto'
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { makeToolMachine } from '@notrecode/fleet/testing'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { openSession, pairedTools, platform, seeAttached, seeGone, seeText, shootInto, type Viewport, webmcpBrowser } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Config, DateTime, Effect, Exit, FileSystem, Layer, Option, Path, Ref, Schema, Scope } from 'effect'
import { runWorker } from '../src/index.ts'

/**
 * The opened machine on the running app, with invented machines: `tower` has an old git, a jj one release behind that came
 * from cargo, and little free disk; `mini` lacks nothing; `laptop` went away. Its tools are updated from the plan a person
 * confirms, and Check again sees what they repaired by hand. The workers, their connections and the server are real; the
 * programs, cargo with them, are scripts in temporary folders and the free disk is a fixed reading. With
 * `NOTRECODE_SCREENSHOTS=1` it refreshes `plugins/fleet/artifacts/fleet-{desktop,phone}-{01-hosts, 05-tools … 15-updated}`.
 */

const LayoutState = Schema.Struct({
  layout: Schema.Struct({
    groups: Schema.Array(Schema.Struct({ panels: Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String })) })),
  }),
})

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const Enrollment = Schema.fromJsonString(Schema.Struct({ url: Schema.String, token: Schema.String }))

/** This machine's versions, as the check compares them: the repaired machine gets the same ones, whichever host runs this. */
const Reports = Schema.fromJsonString(
  Schema.Struct({ hosts: Schema.Array(Schema.Struct({ tools: Schema.Array(Schema.Struct({ tool: Schema.String, here: Schema.NullOr(Schema.String) })) })) }),
)
/** The phone's round New button. */
const newThread = '#phone-nav-new'
const gib = 1024 ** 3

const rowOf = (id: string) => `[data-fleet-host="${id}"]`
const row = rowOf('tower')
const local = '[data-fleet-local]'

/** Scrolls whichever box around `selector` scrolls, by `distance`, an expression over `host` and `panel`. */
const scrollPanel = (distance: string, selector = row) => `(() => {
  const host = document.querySelector('${selector}')
  let panel = host.parentElement
  while (panel !== document.scrollingElement && !(panel.scrollHeight > panel.clientHeight && /auto|scroll/.test(getComputedStyle(panel).overflowY))) panel = panel.parentElement ?? document.scrollingElement
  panel.scrollBy({ top: ${distance}, behavior: 'instant' })
})()`

const invoke = (page: Page, operation: string, input: Schema.Json) =>
  Effect.gen(function* () {
    const meta = (name: string) => Effect.promise(() => page.locator(`meta[name="${name}"]`).getAttribute('content'))
    return yield* invokeOperation({ server: (yield* meta('notrecode-server')) ?? '', token: (yield* meta('notrecode-token')) ?? '', operation, input })
  })

/** This machine's jj, whichever host runs the test. */
const jjHere = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const bin = yield* fs.makeTempDirectoryScoped({ prefix: 'fake-jj-' })
  yield* fs.writeFileString(path.join(bin, 'jj'), "#!/bin/sh\necho 'jj 0.48.0'\n")
  yield* fs.chmod(path.join(bin, 'jj'), 0o755)

  return bin
})

const openFleet = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    const tools = yield* pairedTools(page, viewport)
    const opened = yield* tools.call('page.layout.open', { kind: 'fleet.machines' })
    const { layout } = yield* Schema.decodeUnknownEffect(LayoutState)(opened.structuredContent)
    const panel = layout.groups
      .flatMap(group => group.panels)
      .filter(each => each.kind === 'fleet.machines')
      .at(-1)
    yield* tools.call('page.layout.activate', { panel: panel?.id ?? '' })
    yield* seeAttached(page, row)
  })

/** The texts of the opened machine and of a plan that end right of the part they stand in; a command scrolls in its own box. */
const textPastItsPart = `[...document.querySelectorAll('[data-fleet-plan], [data-fleet-controls]')].flatMap(part => {
  const edge = part.getBoundingClientRect().right + 1
  const texts = document.createTreeWalker(part, NodeFilter.SHOW_TEXT)
  const past = []
  while (texts.nextNode()) {
    const range = document.createRange()
    range.selectNodeContents(texts.currentNode)
    if (texts.currentNode.parentElement.closest('pre') === null && range.getBoundingClientRect().right > edge) past.push(texts.currentNode.data)
  }
  return past
})`

/** What must hold on a phone whatever is open: nothing scrolls sideways, no text is cut and every control of the opened machine is 44 px. */
const holdsOnPhone = (page: Page, state: string) =>
  Effect.gen(function* () {
    const wide = yield* Effect.promise(() => page.evaluate('document.documentElement.scrollWidth > innerWidth'))
    assert.isFalse(wide, `nothing scrolls sideways: ${state}`)
    const short = yield* Effect.promise(() =>
      page.evaluate(
        `[...document.querySelectorAll('[data-fleet-controls] button, [data-fleet-plan] button')].filter(each => each.closest('pre') === null && each.getBoundingClientRect().height < 44).map(each => each.getAttribute('aria-label') ?? each.textContent)`,
      ),
    )
    assert.deepStrictEqual(short, [], `every control is a 44 px target: ${state}`)
    // The page clips its panel, so a path too long for its line shows here and not in the page's own width.
    const cut = yield* Effect.promise(() => page.evaluate(textPastItsPart))
    assert.deepStrictEqual(cut, [], `no text runs past its line: ${state}`)
    const lines = yield* Effect.promise(() =>
      page.evaluate(
        `[...document.querySelectorAll('[data-fleet-controls]')].flatMap(part => new Set([...part.querySelectorAll('button[data-fleet-weight]')].map(each => Math.round(each.getBoundingClientRect().top))).size)`,
      ),
    )
    assert.notInclude(lines, 2, `the shares of work stand on one line: ${state}`)
  })

/** The versions a report compares with, as `makeToolMachine`'s programs print them. */
type Here = (tool: string, otherwise: string) => string

describe('web: the opened machine of the fleet', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows a machine that needs something, a healthy one, one that is away and this one, and updates its tools after one confirm, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const write = shootInto({ directory: path.resolve(import.meta.dirname, '../artifacts') })
          const own = Option.getOrElse(yield* Config.option(Config.String('PATH')), () => '/usr/bin:/bin')
          const gate = yield* fs.makeTempDirectoryScoped({ prefix: 'fake-landing-gate-' })
          // A gate may be running on the host that runs this test: point the server's gate check at empty folders of this test.
          const { open, pageErrors } = yield* openSession('[]', {
            env: {
              NOTRECODE_WEB_ENABLE: 'fleet',
              NOTRECODE_WEB_OWNER: '1',
              PATH: `${yield* jjHere}:${own}`,
              NOTRECODE_TEST_DETACHED_GATE_LOCK: path.join(gate, 'gate.lock'),
              NOTRECODE_TEST_DETACHED_GATE_SHARDS: path.join(gate, 'gate-shards'),
            },
            browserArgs: webmcpBrowser,
          })
          const [desktop, phone] = viewports
          if (desktop === undefined || phone === undefined) return assert.fail('two sizes')
          const page = yield* open(desktop)

          const join = Effect.fnUntraced(function* (workerId: string, machine: Effect.Success<ReturnType<typeof makeToolMachine>>, free: Ref.Ref<number>) {
            const { url, token } = yield* Schema.decodeUnknownEffect(Enrollment)(yield* invoke(page, 'fleet.enroll', {}))
            const scope = yield* Scope.fork(yield* Effect.scope)
            yield* Effect.forkIn(
              runWorker({
                url,
                token,
                workerId,
                slots: 4,
                homeDirectory: path.join(machine.root, 'home'),
                toolPlaces: machine.places,
                probe: Effect.map(Ref.get(free), freeDiskBytes =>
                  Option.some({ freeDiskBytes, freeMemoryBytes: 12 * gib, sampledAtMs: DateTime.toEpochMillis(DateTime.nowUnsafe()) }),
                ),
                probeEveryMs: 200,
              }).pipe(Scope.provide(scope)),
              scope,
            )

            return scope
          })
          /** Every tool as this machine has it. */
          const repair = Effect.fnUntraced(function* (machine: Effect.Success<ReturnType<typeof makeToolMachine>>, here: Here) {
            yield* machine.program('node', `echo 'v${here('node', '24.22.3')}'`)
            yield* machine.program('pnpm', `echo '${here('pnpm', '12.23.0')}'`)
            yield* machine.program('git', `echo 'git version ${here('git', '2.56.0')}'`)
            yield* machine.program('flock', 'exit 0')
            yield* machine.fs.makeDirectory(path.join(machine.root, 'browsers', `chromium-${here('chromium', '1255')}`), { recursive: true })
          })

          const tower = yield* makeToolMachine()
          const free = yield* Ref.make(Math.round(7.6 * gib))
          yield* tower.program('git', "echo 'git version 2.43.0'")
          yield* tower.program('flock', 'exit 0')
          const jj = path.join(tower.root, '.cargo', 'bin', 'jj')
          yield* tower.mark(jj, "#!/bin/sh\necho 'jj 0.47.1'\n")
          yield* tower.fs.chmod(jj, 0o755)
          yield* tower.fs.remove(path.join(tower.places.searchPath, 'jj'))
          yield* tower.fs.symlink(jj, path.join(tower.places.searchPath, 'jj'))
          // Its cargo stands still until the test writes how it ends, so the picture of a running update is no race.
          const ends = path.join(tower.root, 'cargo-ends')
          yield* tower.program(
            'cargo',
            [
              `if [ "$1" != install ]; then echo 'cargo 1.99.0'; exit 0; fi`,
              `[ -e '${ends}' ] || /usr/bin/mkfifo '${ends}'`,
              `read answer < '${ends}'`,
              `/bin/rm -f '${ends}'`,
              `if [ "$answer" = fail ]; then echo 'error: failed to compile jj-cli v0.48.0' >&2; echo 'error: linking with cc failed: No space left on device' >&2; exit 101; fi`,
              `printf '#!/bin/sh\\necho "jj %s"\\n' "\${3#*@}" > '${jj}'`,
            ].join('\n'),
          )
          yield* join('tower', tower, free)
          yield* openFleet(page, desktop)
          // Nobody pressed anything: the machine was read when it joined.
          yield* seeText(page, `${row} [data-fleet-tool-line]`, '2 tools need attention')
          yield* seeText(page, `${row} [data-fleet-status]`, 'Low disk')

          const [report] = (yield* Schema.decodeUnknownEffect(Reports)(yield* invoke(page, 'fleet.hostTools', { host: 'tower' }))).hosts
          const here: Here = (name, otherwise) => report?.tools.find(each => each.tool === name)?.here ?? otherwise
          const healthy = Effect.fnUntraced(function* (id: string) {
            const machine = yield* makeToolMachine()
            yield* repair(machine, here)
            yield* machine.program('jj', "echo 'jj 0.48.0'")
            const scope = yield* join(id, machine, yield* Ref.make(220 * gib))
            yield* seeAttached(page, `${rowOf(id)}[data-status="online"] [data-fleet-meter="cpu"] [data-fleet-meter-value]:not([data-tip])`)

            return scope
          })
          yield* healthy('mini')
          const laptop = yield* healthy('laptop')
          yield* Effect.promise(() =>
            page
              .locator(`${rowOf('laptop')} button[aria-expanded="false"]`)
              .first()
              .click(),
          )
          yield* seeText(page, `${rowOf('laptop')} [data-fleet-tools-fine]`, 'all up to date')
          yield* Effect.promise(() =>
            page
              .locator(`${rowOf('laptop')} button[aria-controls]`)
              .first()
              .click(),
          )
          yield* Scope.close(laptop, Exit.void)
          yield* seeAttached(page, `${rowOf('laptop')}[data-status="offline"]`)

          const small = yield* open(phone)
          yield* openFleet(small, phone)
          const pages = [
            { on: page, size: 'desktop' },
            { on: small, size: 'phone' },
          ] as const
          const both = <E, R>(step: (on: Page) => Effect.Effect<unknown, E, R>) => Effect.forEach(pages, ({ on }) => step(on), { discard: true })
          const press = (on: Page, selector: string) => Effect.promise(() => on.locator(selector).first().click())
          const toggle = (selector: string) => both(on => press(on, `${selector} button[aria-controls]`))
          const shoot = (name: string, at = row) =>
            Effect.gen(function* () {
              yield* holdsOnPhone(small, name)
              for (const { on, size } of pages) {
                yield* Effect.promise(() => on.mouse.move(2, 2))
                yield* Effect.promise(() => on.evaluate(scrollPanel('host.getBoundingClientRect().top - panel.getBoundingClientRect().top', at)))
                yield* write(on, `fleet-${size}-${name}.png`)
              }
            })
          const tool = (name: string) => `${row} [data-fleet-tool="${name}"]`
          // Collected, so one run names every layout fault and still takes every picture.
          const faults: Array<string> = []
          const fault = (on: Page, name: string, holds: string) =>
            Effect.promise(() => on.evaluate(holds)).pipe(Effect.map(held => (held === true ? undefined : faults.push(name))))
          /** With nothing beside it, the last part of the opened machine is as wide as the space it stands in. */
          const fullWidth = (name: string, at: string) =>
            fault(
              page,
              `${name} takes the full width`,
              `(() => { const box = document.querySelector(${JSON.stringify(`${at} [data-fleet-controls]`)}); const style = getComputedStyle(box); const room = box.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight); return Math.abs(box.querySelector('section[aria-label="Machine"]').getBoundingClientRect().width - room) <= 1 })()`,
            )

          yield* both(on => seeAttached(on, `${rowOf('mini')} [data-fleet-meters=""]`))
          assert.isFalse(yield* Effect.promise(() => small.locator(`${row} [data-fleet-meters]`).isVisible()))
          yield* seeText(small, `${row} [data-fleet-summary]`, 'Memory')
          yield* seeText(small, `${rowOf('mini')} [data-fleet-summary]`, '220 GB free')
          const wraps = yield* Effect.promise(() =>
            page.evaluate(
              `[...document.querySelectorAll('[data-fleet-resources]')].some(line => line.clientHeight > parseFloat(getComputedStyle(line).lineHeight) + 1)`,
            ),
          )
          assert.isFalse(wraps, 'machine resources fit on one line at 1280 px')
          // The longest closed line a real machine can show, whatever host runs this: 128 cpus and 9999 GB free (the page prints
          // a size with every digit it needs, so more than 999 GB is possible). One line of the page holds it for a moment; the
          // same measure reads the line with its processor kind, and the old text goes back at once.
          const longest = { text: 'darwin · 128 cpus · 9999 GB free', withKind: 'darwin arm64 · 128 cpus · 9999 GB free' }
          type Fit = { readonly width: number; readonly wraps: boolean }
          type Probe = {
            readonly real: Fit & { readonly text: string; readonly room: number }
            readonly longest: Fit
            readonly withKind: Fit
            readonly rows: ReadonlyArray<string>
          }
          const probe = yield* Effect.promise(() =>
            page.evaluate<Probe>(`(() => {
              const line = document.querySelector('[data-fleet-resources]')
              const width = () => { const range = document.createRange(); range.selectNodeContents(line); return range.getBoundingClientRect().width }
              const wrapped = () => line.clientHeight > parseFloat(getComputedStyle(line).lineHeight) + 1
              const saved = line.innerHTML
              const realText = line.textContent
              const measure = text => { line.textContent = text; return { width: width(), wraps: wrapped() } }
              const real = { text: realText, room: line.getBoundingClientRect().width, ...measure(realText) }
              const longest = measure(${JSON.stringify(longest.text)})
              const withKind = measure(${JSON.stringify(longest.withKind)})
              line.innerHTML = saved
              const rows = [...document.querySelectorAll('[data-fleet-resources]')].map(row => row.textContent)
              return { real, longest, withKind, rows }
            })()`),
          )
          yield* Effect.logInfo(
            `fleet line at 1280 px: room ${probe.real.room.toFixed(1)} px; real line "${probe.real.text}" ${probe.real.width.toFixed(1)} px; ` +
              `longest "${longest.text}" ${probe.longest.width.toFixed(1)} px; with the processor kind "${longest.withKind}" ${probe.withKind.width.toFixed(1)} px, wraps ${probe.withKind.wraps}`,
          )
          assert.isFalse(probe.longest.wraps, `the longest closed line fits in ${probe.real.room.toFixed(1)} px: ${probe.longest.width.toFixed(1)} px`)
          assert.isFalse(
            probe.rows.some(text => /\b(x64|arm64)\b/.test(text)),
            'a closed row does not name the processor kind',
          )
          yield* shoot('01-hosts', '[data-fleet-panel]')
          yield* toggle(row)
          yield* both(on => seeText(on, tool('git'), 'needs 2.45.0'))
          yield* seeText(page, tool('jj'), 'has 0.48.0')
          yield* seeText(page, tool('free disk'), 'needs 9.8 GB')
          yield* seeGone(page, `${row} [data-fleet-now]`)
          assert.isTrue(yield* Effect.promise(() => small.locator(`${row} [data-fleet-meters]`).isVisible()))
          yield* fault(
            small,
            'a phone shows Settings above Tools',
            `(() => { const box = document.querySelector(${JSON.stringify(`${row} [data-fleet-controls]`)}); return box.querySelector('section[aria-label="Settings"]').getBoundingClientRect().bottom <= box.querySelector('[data-fleet-tools]').getBoundingClientRect().top })()`,
          )
          yield* fault(
            small,
            'the pencils stand in line with the Tools chevrons on a phone',
            `(() => { const edge = document.querySelector('${tool('git')} button').lastElementChild.getBoundingClientRect().right; return ['hours', 'note'].every(editor => { const button = document.querySelector('${row} [data-fleet-edit="' + editor + '"]'); const pencil = button.lastElementChild.getBoundingClientRect(); return Math.abs(pencil.right - edge) <= 1 && button.getBoundingClientRect().height >= 44 }) })()`,
          )
          yield* fault(
            page,
            'Reconnect shows the retry icon',
            `(() => { const mask = selector => getComputedStyle(document.querySelector(selector)).maskImage; return mask('[data-fleet-quick-reconnect] span') === mask('[data-fleet-tools-check] span') })()`,
          )
          yield* shoot('05-tools')
          yield* press(small, `${tool('free disk')} button`)
          yield* seeText(small, `${tool('free disk')} [data-fleet-tool-step]`, 'notre leftovers list')
          yield* seeText(small, `${tool('free disk')} [data-fleet-tool-step]`, 'run folders on tower')
          yield* holdsOnPhone(small, 'a tool with its next step')
          yield* write(small, 'fleet-phone-06-tool-step.png')
          yield* press(small, `${tool('free disk')} button`)
          yield* Effect.promise(() => page.locator(`${tool('free disk')} button`).hover())
          yield* seeText(page, '[data-fleet-tool-card="free disk"]', 'notre leftovers list')
          yield* write(page, 'fleet-desktop-06-tool-step.png')
          yield* Effect.promise(() => page.mouse.move(2, 2))
          yield* seeGone(page, '[data-fleet-tool-card]')
          // The last control of the page stands clear of the round New button once the page is scrolled to its end.
          const last = small.locator('[data-fleet-panel] button').last()
          yield* Effect.promise(() => small.evaluate(scrollPanel('panel.scrollHeight')))
          const end = yield* Effect.promise(() => last.boundingBox())
          const round = yield* Effect.promise(() => small.locator(newThread).boundingBox())
          assert.isAtMost((end?.y ?? Infinity) + (end?.height ?? 0), round?.y ?? 0, 'nothing ends under the round button')

          yield* toggle(rowOf('mini'))
          yield* both(on => seeText(on, `${rowOf('mini')} [data-fleet-tools-fine]`, 'Tools: all up to date'))
          yield* seeGone(page, `${rowOf('mini')} [data-fleet-update-ask]`)
          yield* fullWidth('a healthy machine', rowOf('mini'))
          yield* shoot('07-fine', rowOf('mini'))
          yield* toggle(rowOf('laptop'))
          yield* both(on => seeText(on, `${rowOf('laptop')} [data-fleet-reading-age]`, 'The numbers above are from'))
          yield* both(on => seeAttached(on, `${rowOf('laptop')} [data-fleet-absence]`))
          yield* both(on => seeText(on, `${rowOf('laptop')} [data-fleet-tools-fine]`, 'were fine'))
          yield* fullWidth('a machine that is away', rowOf('laptop'))
          yield* shoot('08-offline', rowOf('laptop'))
          yield* toggle(local)
          yield* both(on => seeAttached(on, `${local} [data-fleet-tools]`))
          yield* seeGone(page, `${local} [data-fleet-update-ask]`)
          yield* fullWidth('this machine', local)
          yield* shoot('09-this-machine', local)

          // Every machine: the plan alone, closed again.
          yield* toggle(local)
          yield* both(on => press(on, '[data-fleet-update-every]'))
          yield* both(on => seeText(on, '[data-fleet-plan="every"] [data-fleet-plan-approve]', 'Update 1 tool on 1 machine anyway'))
          yield* shoot('10-plan-every', '[data-fleet-plan="every"]')
          yield* both(on => press(on, '[data-fleet-plan-close]'))

          // One machine: a test run there makes the approved update wait.
          yield* toggle(row)
          yield* both(on => press(on, `${row} [data-fleet-update-ask]`))
          yield* both(on => seeText(on, `${row} [data-fleet-plan-approve]`, 'Update 1 tool anyway'))
          yield* seeText(page, `${row} [data-fleet-plan-step="jj"]`, '0.47.1 → 0.48.0')
          yield* seeText(page, `${row} [data-fleet-plan-step="git"]`, 'you do this one')
          yield* seeText(page, `${row} [data-fleet-plan-step="git"]`, 'Raise it to 2.45.0 or newer')
          yield* seeText(page, `${row} [data-fleet-plan-disk]`, 'Its disk is low: 7.6 GB free, needs 9.8 GB.')
          yield* seeText(page, `${row} [data-fleet-plan-disk]`, 'notre leftovers list')
          yield* shoot('11-plan')
          const testRun = path.join(tower.places.testRuns, 'run-1')
          yield* tower.mark(path.join(testRun, 'state'), 'running\n')
          yield* press(small, `${row} [data-fleet-plan-close]`)
          yield* press(page, `${row} [data-fleet-plan-approve]`)
          yield* both(on => seeText(on, `${row} [data-fleet-update="waiting"] [data-fleet-update-reason]`, 'test'))
          yield* both(on => seeText(on, row, 'Update waits'))
          yield* shoot('12-waiting')
          yield* tower.fs.remove(testRun, { recursive: true })
          yield* both(on => seeAttached(on, `${row} [data-fleet-update-step="jj"][data-state="running"]`))
          yield* seeGone(page, `${row} [data-fleet-slots]`)
          yield* both(on => seeText(on, row, 'Updating'))
          yield* shoot('13-running')
          yield* tower.fs.writeFileString(ends, 'fail\n')
          yield* both(on => seeText(on, `${row} [data-fleet-update="failed"] [data-fleet-update-problem="jj"]`, 'No space left on device'))
          yield* seeText(page, `${row} [data-fleet-update-step="jj"]`, 'Still 0.47.1')
          yield* seeText(page, `${row} [data-fleet-update-problem="jj"]`, 'The disk filled up.')
          // One way to try again, not two buttons for one plan.
          yield* seeGone(page, `${row} [data-fleet-update-ask]`)
          yield* shoot('14-failed')

          yield* press(page, `${row} [data-fleet-update-again]`)
          yield* seeText(page, `${row} [data-fleet-plan-approve]`, 'Update 1 tool anyway')
          yield* press(page, `${row} [data-fleet-plan-approve]`)
          yield* both(on => seeAttached(on, `${row} [data-fleet-update-step="jj"][data-state="running"]`))
          yield* tower.fs.writeFileString(ends, 'ok\n')
          yield* both(on => seeText(on, `${row} [data-fleet-update="done"]`, '1 tool updated'))
          yield* seeText(page, `${row} [data-fleet-update-step="jj"]`, '0.48.0')
          yield* shoot('15-updated')

          // What only a person could do, done by hand: Check again sees it.
          yield* press(page, `${row} [data-fleet-update-dismiss]`)
          yield* repair(tower, here)
          yield* Ref.set(free, 220 * gib)
          yield* press(page, `${row} [data-fleet-tools-check]`)
          yield* both(on => seeText(on, `${row} [data-fleet-tools-fine]`, 'Tools: all up to date'))
          yield* both(on => seeGone(on, '[data-fleet-update-every]'))
          assert.deepStrictEqual(faults, [], 'the opened machine is laid out as asked')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeCrypto.layerDigest, NodeSocket.layerWebSocketConstructor))),
      // Three workers join over real connections, and two pages of a real browser follow thirteen states.
      { timeout: 180_000 },
    )
  })
})
