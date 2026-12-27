import { Html, HtmlServer } from '@effect/ui/html'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import type { OnboardingStepStatus } from '../src/contracts.ts'
import { DiscoverSteps } from '../src/ui/discover/steps.ts'

/**
 * The setup step card's markup, drawn here rather than in a browser: a machine with npm, pnpm and bun offers a tab per
 * manager and the line is the picked manager's own command, a machine with one manager offers no tab at all, and a
 * command the card cannot run keeps Copy where Run would be. The browser test (`setup-run.system.test.ts`) proves what
 * only a browser can: Run typing into a real terminal, and the step's check running when the command ends.
 */

type Pressed = { readonly pressed: string }

const step = (over: Partial<OnboardingStepStatus> & Pick<OnboardingStepStatus, 'id' | 'title'>): OnboardingStepStatus => ({
  plugin: 'tooler',
  status: 'todo',
  optional: false,
  unattended: 'run',
  hint: 'Pick the manager you use, then press Run.',
  command: null,
  action: null,
  ...over,
})

const install = (manager: 'npm' | 'pnpm' | 'bun') => `${manager === 'npm' ? 'npm install -g' : `${manager} add -g`} @notrecode/demo-tool@1.2.3`

const binDirOf = (manager: 'npm' | 'pnpm' | 'bun') => `/home/me/.local/share/${manager}`

const packageStep = (managers: ReadonlyArray<'npm' | 'pnpm' | 'bun'>, reachable: ReadonlyArray<'npm' | 'pnpm' | 'bun'> = managers): OnboardingStepStatus => {
  const [first] = managers
  return step({
    id: 'tool',
    title: 'Install the demo tool',
    command: install(first ?? 'npm'),
    run: {
      managers: managers.map(manager => ({ id: manager, command: install(manager), usable: reachable.includes(manager), binDir: binDirOf(manager) })),
      manager: reachable[0] ?? first ?? null,
    },
  })
}

/** One card as the page draws it, rendered to markup instead of to a browser. */
type Shown = Partial<Pick<Parameters<typeof DiscoverSteps.list>[2], 'ended' | 'from' | 'running'>>
const render = (steps: ReadonlyArray<OnboardingStepStatus>, shown: Shown = {}) =>
  HtmlServer.renderToHtml(
    Html.component({ name: 'SetupCardProbe', model: Schema.Null, message: Schema.Struct({ pressed: Schema.String }) }).make({
      init: () => null,
      update: $ => $.model,
      view: (h: Html.H<Pressed>) =>
        DiscoverSteps.list(h, steps, {
          openSetting: key => ({ pressed: `setting:${key}` }),
          check: { pressed: 'check' },
          checking: false,
          terminal: { pressed: 'terminal' },
          run: (plugin, id, manager) => ({ pressed: `run:${plugin}/${id}/${String(manager)}` }),
          pick: (plugin, id, manager) => ({ pressed: `pick:${plugin}/${id}/${manager}` }),
          ended: null,
          running: null,
          picks: {},
          from: null,
          ...shown,
        }),
    }),
    {},
  ).pipe(Effect.map(rendered => rendered.html))

describe('the setup step card', () => {
  it.effect('offers a tab per manager this machine has, and the line is the picked manager’s own', () =>
    Effect.gen(function* () {
      const html = yield* render([packageStep(['npm', 'pnpm', 'bun'])])
      assert.include(html, 'data-part="setup-managers"')
      assert.include(html, 'role="tab"')
      for (const manager of ['npm', 'pnpm', 'bun'] as const) assert.include(html, `data-manager="${manager}"`)
      assert.include(html, install('npm'))
      assert.include(html, 'data-copy-command="npm install -g @notrecode/demo-tool@1.2.3"', 'Copy sits beside the line')
      assert.include(html, 'data-part="setup-run"')
      assert.include(html, '>Run<')
    }),
  )

  it.effect('shows no tab when this machine has one manager, and still shows the line', () =>
    Effect.gen(function* () {
      const html = yield* render([packageStep(['npm'])])
      assert.notInclude(html, 'data-part="setup-managers"')
      assert.notInclude(html, 'data-manager=')
      assert.include(html, install('npm'))
      assert.include(html, 'data-part="setup-run"')
    }),
  )

  it.effect('keeps the tab of a manager this server cannot reach, with the reason and no Run', () =>
    Effect.gen(function* () {
      // npm is reachable, pnpm is installed but its folder is not on this server's PATH, bun is not here at all.
      const html = yield* render([packageStep(['npm', 'pnpm'], ['npm'])])
      assert.include(html, 'data-part="setup-managers"')
      assert.include(html, 'data-manager="pnpm"')
      assert.notInclude(html, 'data-manager="bun"')
      assert.notInclude(html, 'data-part="setup-unreachable"', 'the shown manager is one this server can use')
      assert.include(html, 'data-part="setup-run"')
    }),
  )

  it.effect('says why a manager whose programs this server cannot find offers no Run, when it is the only one', () =>
    Effect.gen(function* () {
      const html = yield* render([packageStep(['pnpm'], [])])
      assert.include(html, 'data-part="setup-unreachable"')
      assert.include(html, 'pnpm is installed, yet its programs are not on this server’s PATH')
      assert.include(html, `/home/me/.local/share/pnpm`)
      assert.notInclude(html, 'data-part="setup-run"', 'nothing can be typed for a manager this server cannot find')
      assert.include(html, 'data-copy-command=', 'the line stays, to paste into a shell that has it')
    }),
  )

  it.effect('keeps Copy as the filled button, with no Run, for a command that cannot run here', () =>
    Effect.gen(function* () {
      const html = yield* render([
        step({
          id: 'login',
          title: 'Log in to the demo tool',
          command: 'demo-tool login <token>',
          run: {
            managers: [],
            manager: null,
            blocked: 'This command has a part to fill in: copy it, and put your own values where the pointed brackets are.',
          },
        }),
      ])
      assert.notInclude(html, 'data-part="setup-run"')
      assert.include(html, 'data-copy-command=')
      assert.include(html, 'data-part="setup-blocked"')
    }),
  )

  it.effect('says a command failed with its exit code, was stopped, or left the step to do, and offers Run again', () =>
    Effect.gen(function* () {
      const ended = (exitCode: number | null) => render([packageStep(['npm'])], { ended: { key: 'tooler/tool', exitCode } })
      const failed = yield* ended(1)
      assert.include(failed, 'It failed (exit 1).')
      assert.include(failed, '>See the terminal<')
      assert.include(failed, '>Run again<')
      // A signal leaves no code; a shell that passes Ctrl+C on answers 130.
      for (const code of [null, 130]) {
        const stopped = yield* ended(code)
        assert.include(stopped, 'It was stopped before it finished.')
        assert.include(stopped, '>Run again<')
      }
      const short = yield* ended(0)
      assert.include(short, 'this step is still to do')
      assert.notInclude(short, 'It failed')
    }),
  )

  it.effect('keeps Run and Check again side by side, with whose command it is after them', () =>
    Effect.gen(function* () {
      const html = yield* render([packageStep(['npm'])], { from: 'Tooler' })
      const at = (part: string) => html.indexOf(`data-part="${part}"`)
      assert.isAbove(at('setup-run'), 0)
      assert.isAbove(at('setup-check'), at('setup-run'))
      assert.isAbove(at('setup-from'), at('setup-check'))
    }),
  )
})
