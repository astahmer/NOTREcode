import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { click, fill, openSettings, platform, pressKey, seeAttached, seeText, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

/**
 * A plugin source for the Install form. The dev home is a temp directory outside the workspace, so the plugin imports
 * `effect` and the runtime by the file URLs this package resolves them to: the same module instances the server runs.
 */
const writeGreeter = (directory: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.makeDirectory(path.join(directory, 'src'), { recursive: true })
    yield* fs.makeDirectory(path.join(directory, 'artifacts'), { recursive: true })
    const artifacts = path.join(import.meta.dirname, '..', 'artifacts')
    yield* fs.copyFile(path.join(artifacts, 'plugins-desktop-07-anatomy.png'), path.join(directory, 'artifacts', 'greeter-desktop-1.png'))
    yield* fs.copyFile(path.join(artifacts, 'plugins-phone-07-anatomy.png'), path.join(directory, 'artifacts', 'greeter-phone-1.png'))
    yield* fs.writeFileString(
      path.join(directory, 'notrecode.plugin.json'),
      JSON.stringify({
        id: 'greeter',
        name: 'Greeter',
        description: 'Greets people.',
        version: '1.0.0',
        entry: 'src/greeter.ts',
        config: 'configSchema',
        capabilities: { operations: ['greet.say'] },
        // Two of this suite's own screenshots stand in for the plugin's: the carousel shows what the manifest declares.
        screenshots: [
          { file: 'artifacts/greeter-desktop-1.png', caption: 'The anatomy of a plugin', surface: 'desktop' },
          { file: 'artifacts/greeter-phone-1.png', caption: 'The same on a phone', surface: 'phone' },
        ],
        onboarding: [
          {
            id: 'greeting',
            title: 'Choose a greeting',
            hint: 'Set greeting in the configuration below.',
            check: { operation: 'plugins.info', input: { id: 'greeter' }, path: 'config.greeting' },
          },
        ],
      }),
    )
    yield* fs.writeFileString(
      path.join(directory, 'src', 'greeter.ts'),
      `import { Effect, Schema } from '${import.meta.resolve('effect')}'
import { contribute } from '${import.meta.resolve('@notrecode/kernel/contribution')}'
import { defineOperation } from '${import.meta.resolve('@notrecode/kernel/operation')}'
import { definePlugin } from '${import.meta.resolve('@notrecode/kernel/plugin')}'
import { PluginControl } from '${import.meta.resolve('@notrecode/runtime-contracts/services')}'
export const configSchema = Schema.Struct({
  greeting: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1))),
  loud: Schema.optionalKey(Schema.Boolean),
  times: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 3 }))),
})
const greet = defineOperation({ id: 'greet.say', kind: 'query', description: 'Greets.', input: Schema.Struct({ name: Schema.String }), output: Schema.String })
export default definePlugin({
  id: 'greeter',
  version: '1.0.0',
  operations: [greet],
  setup: Effect.gen(function* () {
    const config = Schema.decodeUnknownSync(configSchema)((yield* (yield* PluginControl).settingsOf('greeter')) ?? {})
    return [contribute(greet).impl({ name: 'hi', run: input => Effect.succeed(\`\${config.greeting ?? 'hello'} \${input.name}\`) })]
  }),
})
`,
    )
  })

describe('Settings > Plugins and the first-run screen', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'onboarding checklist, plugin list with search and switches, install from a directory, info sheet with a Schema form, remove',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const sources = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-web-plugins-' })
          const source = path.join(sources, 'greeter')
          yield* writeGreeter(source)
          // The plugin these panels install runs isolated and is granted no `net`: on a host that cannot take the network
          // away (the GitHub runner forbids unprivileged user namespaces) it is refused at load, so this installation runs
          // such plugins with the network anyway. The isolation suite holds the denial. A first run has no model: a scripted
          // one connects `harness/model-source`, which leaves no required step and hides the checklist.
          const { paths, open, pageErrors } = yield* openLiveSession('[]', {
            env: { NOTRECODE_WEB_ALLOW_UNENFORCED_NETWORK: '1', NOTRECODE_SCRIPTED_MODEL: undefined },
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `plugins-${viewport.name}-${name}.png`)

            // First run: the checklist on the empty page, its essentials first, one step open with its fix.
            yield* seeText(page, '#onboarding', 'Set up NOTREcode')
            // The card asks one question at a time; All steps is the checklist with every step.
            yield* click(page, 'button', 'All steps')
            yield* seeAttached(page, '#onboarding [data-step="harness/trust"][data-status="done"]')
            yield* seeAttached(page, '#onboarding [data-step="harness/model-account"][data-status="todo"]')
            // Each pending step can be skipped (onboarding.skip); a folded one shows it once opened.
            yield* click(page, 'button', 'More (optional)')
            yield* click(page, 'button', 'Add an API-key model account')
            yield* seeAttached(page, '#onboarding [data-step="harness/model-account"][data-open="true"] [id^="onboarding-skip-"]')
            yield* shoot('01-onboarding')

            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Plugins')
            yield* seeAttached(page, '#plugin-list li[data-plugin="threads"][data-status="enabled"]')
            yield* seeAttached(page, '#plugin-list li[data-plugin="tracing"][data-status="disabled"]')
            // `web` holds settings only: a neutral state with a label, never a red Failed dot.
            yield* seeAttached(page, '#plugin-list li[data-plugin="web"][data-status="settings-only"]')
            yield* seeText(page, '#plugin-list li[data-plugin="web"]', 'Settings only')
            // Grouped under the Settings headings with on/total (dshfiles' plugins page), two segments over the list.
            yield* seeText(page, '#plugin-area-general', 'General')
            yield* seeAttached(page, '#plugin-list section[data-area="data"] li[data-plugin="tracing"]')
            yield* shoot('02-plugins')
            yield* Effect.promise(() => page.locator('#plugin-status-off').click())
            yield* seeAttached(page, '#plugin-status-off[aria-pressed="true"]')
            yield* Effect.promise(() => page.locator('#plugin-list li[data-plugin="threads"]').waitFor({ state: 'detached', timeout: 0 }))
            yield* shoot('02-plugins-off')
            yield* Effect.promise(() => page.locator('#plugin-status-all').click())

            // Search, then a switch: disabling inbox applies live and says what it wrote.
            // Every word must match: "attention inbox" names the inbox plugin only (health's description mentions the inbox too).
            yield* fill(page, '#plugin-search', 'attention inbox')
            yield* seeText(page, '#plugin-count', '1 shown')
            yield* Effect.promise(() => page.locator('#plugin-toggle-inbox').click())
            yield* seeText(page, '#plugin-notice', 'Disabled inbox')
            yield* seeText(page, '#plugin-notice', 'plugins.builtin.inbox.enabled = false')
            yield* seeAttached(page, '#plugin-list li[data-plugin="inbox"][data-status="disabled"]')
            yield* Effect.promise(() => page.locator('#plugin-toggle-inbox').click())
            yield* seeAttached(page, '#plugin-list li[data-plugin="inbox"][data-status="enabled"]')
            yield* fill(page, '#plugin-search', '')

            // Install from a directory: the sheet opens on the new plugin with its setup step and its config form.
            yield* click(page, 'button', 'Install')
            yield* fill(page, '#plugin-install-source', source)
            yield* Effect.promise(() => page.locator('#plugin-install-submit').click())
            yield* seeText(page, '#plugin-notice', 'Installed greeter 1.0.0')
            yield* seeText(page, '#plugin-sheet-title', 'Greeter')
            yield* seeAttached(page, '#plugin-steps [data-step="greeting"][data-status="todo"]')
            yield* seeAttached(page, '#plugin-config #setting-greeter-greeting')
            yield* shoot('03-info-sheet')

            // Settings' own rows (owner r26 #4): a value outside its bounds is refused under its row; each change applies at once.
            yield* fill(page, '#setting-greeter-times', '9')
            yield* Effect.promise(() => page.locator('#setting-greeter-times').press('Enter'))
            yield* seeText(page, '#plugin-config [data-key="greeter.times"] [role="alert"]', '1')
            yield* shoot('04-config-refused')
            yield* Effect.promise(() => page.locator('#setting-greeter-loud').click())
            yield* seeAttached(page, '#plugin-config [data-key="greeter.loud"][data-modified="true"]')
            yield* fill(page, '#setting-greeter-greeting', 'hey')
            yield* Effect.promise(() => page.locator('#setting-greeter-greeting').press('Enter'))
            yield* seeAttached(page, '#plugin-steps [data-step="greeting"][data-status="done"]')
            yield* shoot('05-configured')

            // Its own screenshots, served by plugins.asset, in the plugin panel's carousel (Raycast Store).
            yield* Effect.promise(() => page.locator('#plugin-open-panel').click())
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* seeText(page, '#plugin-shot-caption', 'The anatomy of a plugin · 1 of 1')
            yield* seeAttached(page, '#plugin-shot[src^="data:image/png;base64,"]')
            yield* shoot('09-screenshots')
            // Back to Settings by its key (G S): the plugin panel's own Settings tab shares the rail button's name.
            yield* pressKey(page, 'g')
            yield* pressKey(page, 's')
            yield* Effect.promise(() => page.getByRole('dialog').waitFor())
            yield* settingsTab(page, 'Plugins')
            yield* Effect.promise(() => page.locator('#plugin-list button[aria-label="Greeter details"]').click())
            yield* seeText(page, '#plugin-sheet-title', 'Greeter')
            // Two fields saved in a row, read again: the second save kept the first one's value.
            yield* seeAttached(page, '#plugin-config [data-key="greeter.greeting"][data-modified="true"]')
            yield* seeAttached(page, '#plugin-config [data-key="greeter.loud"][data-modified="true"]')

            yield* click(page, 'button', 'Remove plugin')
            yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
            yield* seeText(page, '#plugin-notice', 'Removed greeter')
            yield* Effect.promise(() => page.locator('#plugin-list li[data-plugin="greeter"]').waitFor({ state: 'detached', timeout: 0 }))

            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )

    it.effect(
      'turning off a plugin others need asks first and undoes; a plugin opens as a panel with generated tabs, its anatomy and diagram',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]')
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `plugins-${viewport.name}-${name}.png`)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Plugins')
            // Turning off a plugin others need asks first (JetBrains' dependents dialog), then Undo turns that set back on.
            yield* Effect.promise(() => page.locator('#plugin-toggle-decide').click())
            yield* seeText(page, '#page-dialog-confirm', 'Turn off decide and 1 plugin')
            yield* shoot('10-turn-off-dialog')
            yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
            yield* seeAttached(page, '#plugin-list li[data-plugin="plans"][data-status="disabled"]')
            yield* seeAttached(page, '#plugin-undo')
            yield* Effect.promise(() => page.locator('#plugin-follow-ups').scrollIntoViewIfNeeded())
            yield* shoot('11-turned-off')
            yield* Effect.promise(() => page.locator('#plugin-undo').click())
            yield* seeAttached(page, '#plugin-list li[data-plugin="plans"][data-status="enabled"]')
            yield* seeAttached(page, '#plugin-list li[data-plugin="decide"][data-status="enabled"]')
            // A plugin opens as a dock panel of its own (VS Code's extension editor), its tabs generated from its anatomy.
            yield* Effect.promise(() => page.locator('#plugin-list li[data-plugin="inbox"] button[aria-label="inbox details"]').click())
            yield* Effect.promise(() => page.locator('#plugin-open-panel').click())
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* seeAttached(page, '#plugin-panel[data-plugin="inbox"]')
            yield* Effect.promise(() => page.locator('#plugin-panel [data-plugin-tab="contributions"]').click())
            yield* seeAttached(page, '#plugin-panel [data-plugin-section="ui"] [data-reach="slot:inbox.row-badge"]')
            yield* shoot('06-plugin-panel')
            // Contributions ends on the generated anatomy, and the same graph as a diagram on its toggle.
            yield* Effect.promise(() => page.locator('#plugin-anatomy').scrollIntoViewIfNeeded())
            // The inbox has over forty pieces, so each group folds to its count until it is opened.
            yield* Effect.promise(() => page.locator('#plugin-anatomy [data-anatomy-expand="requires"]').click())
            yield* seeText(page, '#plugin-anatomy [data-anatomy-column="needs"]', 'threads')
            yield* shoot('07-anatomy')
            yield* Effect.promise(() => page.locator('#plugin-anatomy-diagram').click())
            yield* seeText(page, '#plugin-anatomy [data-anatomy-mermaid]', 'threads')
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('#plugin-anatomy [data-anatomy-column]').count()),
              0,
              'the diagram takes the place of the columns',
            )
            yield* shoot('08-anatomy-diagram')
            // A second plugin opens a second panel beside the first (two VS Code extension editors), from Settings again.
            const panelOf = () => new URL(page.url()).searchParams.get('panel')
            const first = panelOf()
            yield* pressKey(page, 'g')
            yield* pressKey(page, 's')
            yield* Effect.promise(() => page.getByRole('dialog').waitFor())
            yield* settingsTab(page, 'Plugins')
            // The inbox moved to its panel, so Settings reopens on the plugin list, on a phone and a desktop alike.
            yield* seeAttached(page, '#plugin-list li[data-plugin="decide"]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('#plugin-back').count()), 0, 'no plugin sheet left open')
            yield* shoot('13-reopened-on-list')
            yield* Effect.promise(() => page.locator('#plugin-list li[data-plugin="decide"] button[aria-label$=" details"]').click())
            yield* Effect.promise(() => page.locator('#plugin-open-panel').click())
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* seeAttached(page, '#plugin-panel[data-plugin="decide"]')
            assert.notStrictEqual(panelOf(), first, 'a panel of its own, not the inbox one retargeted')

            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )

    it.effect(
      "a plugin's Versions tab lists its change notes, the unread ones marked",
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession('[]')
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'Plugins')
            yield* Effect.promise(() => page.locator('#plugin-list button[aria-label="Plugin manager details"]').click())
            yield* Effect.promise(() => page.locator('#plugin-open-panel').click())
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* Effect.promise(() => page.locator('#plugin-panel [data-plugin-tab="versions"]').click())
            yield* seeAttached(page, '#plugin-panel [data-plugin-section="changelog"] [data-note]:first-child')
            yield* paths.shoot(page, `plugins-${viewport.name}-12-versions.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
