import * as NodeServices from '@effect/platform-node/NodeServices'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Combobox, ComboboxEvents } from '@effect/ui-kit'
import { OperationFormChild, OperationFormEvents } from '@notrecode/web-plugin/operation-form'
import { uiContributions } from '@notrecode/runtime-contracts/ui-contribution'
import { uiHostPlugin } from '@notrecode/runtime-contracts/ui-host'
import { makeKernel } from '@notrecode/kernel/kernel'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Layer, Path } from 'effect'
import type { ListedRule } from '../src/contracts.ts'
import { policiesList, policiesPlugin } from '../src/index.ts'
import { policiesPanel } from '../src/ui-metadata.ts'
import policiesIsland, {
  AskRemovePolicy,
  CheckPolicy,
  LoadOperations,
  LoadPolicies,
  Policies,
  PoliciesEvents,
  PoliciesMessage,
  PoliciesNoDeps,
  RemovePolicy,
} from '../src/ui/policies.ts'

/**
 * The Policies panel (`plans/work/plugin-ui.md` §7, row `policies`): the rules in force drawn as Cloudflare draws its
 * custom rules (the condition in words, Deny or Off, where it comes from), a tester after Tailscale's policy preview
 * that picks the operation and asks its input with the palette's form (no id or JSON typed by hand), dry-runs it through
 * `policies.check` and marks the rule that decides, and Remove, which asks a second time before `policies.remove`.
 */

const database = Layer.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path

    return SqlitePlatform.node({ filename: path.join(yield* fs.makeTempDirectoryScoped(), 'policies-ui.db') })
  }),
).pipe(Layer.provideMerge(NodeServices.layer))

/** One rule as `policies.list` answers it: every field, so a row draws from the contract and not from a shortcut. */
const rule = (name: string, tool: string, over: Partial<ListedRule> = {}): ListedRule => ({
  name,
  tool,
  match: '',
  reason: '',
  enabled: true,
  effect: 'deny',
  source: 'saved',
  ...over,
})

const forcePush = rule('no force push', 'demo.*', { match: 'push.*--force', reason: 'rewrites shared history' })
const paused = rule('no rm -rf', 'shell.run', { match: 'rm -rf', enabled: false })
/** An installation rule: it comes from the configuration, so the panel cannot remove it. */
const fromConfig = rule('no deploy', 'deploy.*', { source: 'config', reason: 'production is deployed by hand' })

const loaded = (rules: ReadonlyArray<ListedRule>) => PoliciesMessage.Loaded({ rules: [...rules] })

/** What `tools.list` offers the tester's picker, as the command reads it. */
const operations = PoliciesMessage.OperationsLoaded({
  operations: [
    { operation: 'demo.list', title: 'Demo: List' },
    { operation: 'demo.run', title: 'Demo: Run' },
    { operation: 'shell.run', title: 'Run a shell command' },
  ],
})

type Scene = Effect.Success<ReturnType<typeof HtmlScene.make<typeof PoliciesNoDeps>>>

/** The picker opened as a press on its trigger opens it: the kit's own event. */
const openPicker = (scene: Scene) => scene.childEmit(Combobox, 'policies-operation', ComboboxEvents.RequestedOpen({ reason: 'trigger-press' }))

/** Picks `operation` in the tester the way a person does: open the picker, press its row. */
const pick = (scene: Scene, operation: string) =>
  openPicker(scene).childEmit(Combobox, 'policies-operation', ComboboxEvents.Picked({ value: operation, reason: 'item-press' }))

const inRule = (name: string, locator: Parameters<typeof Locator.inside>[1]) => Locator.inside(Locator.attr('data-policy', name), locator)

describe('Policies panel', () => {
  it.effect('the policies plugin contributes one panel kind, drawn by its own Effect UI island', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([uiHostPlugin(), policiesPlugin()])
      const entries = yield* kernel.invoke(uiContributions, {})
      const panels = entries.flatMap(entry => (entry._tag === 'PanelKind' && entry.plugin === 'policies' ? [entry] : []))
      assert.deepStrictEqual(
        panels.map(panel => [panel.id, panel.title, panel.multiple, panel.source._tag, panel.source._tag === 'Island' ? panel.source.module : '']),
        [['policies', 'Policies', true, 'Island', '@notrecode/policies/ui/policies']],
      )
      // The entry and the module name the same panel: a kind whose module the page cannot load draws nothing.
      assert.deepStrictEqual(policiesPanel.source, { _tag: 'Island', module: '@notrecode/policies/ui/policies' })
    }).pipe(Effect.provide(database)),
  )

  it.effect('the module the layout loads is the component with its three operations provided, and its events schema', () =>
    Effect.sync(() => {
      assert.strictEqual(policiesIsland.component, Policies)
      assert.strictEqual(policiesIsland.events, PoliciesEvents)
    }),
  )

  it.effect('loads in a kernel without the layout plugin, so its panel stays an optional contribution', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernel([policiesPlugin()])
      assert.deepStrictEqual(yield* kernel.invoke(policiesList, {}), { rules: [] })
    }).pipe(Effect.provide(database)),
  )

  it.effect('scene: the empty list names the palette command that saves a rule, not only the terminal (dogfood 2026-12-05 evening)', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PoliciesNoDeps, {})
      s.resolve(LoadPolicies, loaded([]))
        .resolve(LoadOperations, operations)
        .expect(Locator.attr('data-policies-empty'))
        .toHaveText(/The command palette’s “Policies: Save” adds one; from a terminal, notre policies save does the same\./u)
    }),
  )

  it.effect('scene: every rule draws with its scope and its effect, and an installation rule offers no Remove', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PoliciesNoDeps, {})
      s.resolve(LoadPolicies, loaded([forcePush, paused, fromConfig]))
        .resolve(LoadOperations, operations)
        .expect(Locator.attr('data-policy'))
        .toHaveCount(3)
        // The scope (`config` or `saved`) and the effect (`on` or `off`) are data a reader can act on, not prose.
        .expect(Locator.attr('data-policy-source', 'saved'))
        .toHaveCount(2)
        .expect(Locator.attr('data-policy-effect', 'off'))
        .toHaveCount(1)
        // Cloudflare's rule line: the condition in words, then the action.
        .expect(Locator.attr('data-policy-facts', forcePush.name))
        .toHaveText(/When\s*demo\.\*\s*runs\s*· input matches\s*\/push\.\*--force\//)
        .expect(Locator.attr('data-policy-action', forcePush.name))
        .toHaveText('Deny')
        // A rule switched off keeps its row and says so where the row is read, not only in its attribute.
        .expect(Locator.attr('data-policy-action', paused.name))
        .toHaveText('Off')
        .expect(Locator.attr('data-policy-facts', fromConfig.name))
        .toHaveText(/every call/)
        .expect(inRule(forcePush.name, Locator.text('rewrites shared history')))
        .toExist()
        // A saved rule is this panel's to remove; an installation rule is changed in the configuration.
        .expect(Locator.attr('data-policy-remove', forcePush.name))
        .toExist()
        .expect(Locator.attr('data-policy-remove', fromConfig.name))
        .toBeAbsent()
        .expect(Locator.attr('data-policy-locked', fromConfig.name))
        .toExist()
    }),
  )

  it.effect('scene: no id and no JSON are typed: the operation is picked, its input comes from the operation form', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PoliciesNoDeps, {})
      s.resolve(LoadPolicies, loaded([forcePush]))
        .resolve(LoadOperations, operations)
        .expect(Locator.attr('data-policies-check-tool'))
        .toBeAbsent()
        .expect(Locator.attr('data-policies-check-input'))
        .toBeAbsent()
        // Nothing to check until an operation is picked, and no form to fill.
        .expect(Locator.attr('data-policies-check'))
        .toBeDisabled()
        .expect(Locator.attr('data-operation-form'))
        .toBeAbsent()
      pick(s, 'demo.run')
        .expect(Locator.attr('data-policies-operation', 'demo.run'))
        .toHaveText(/Demo: Run/)
        .expect(Locator.attr('data-operation-form', 'demo.run'))
        .toExist()
    }),
  )

  it.effect('scene: Check dry-runs the picked operation with the form input, and the deciding rule is marked in the list', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PoliciesNoDeps, {})
      s.resolve(LoadPolicies, loaded([forcePush, paused])).resolve(LoadOperations, operations)
      pick(s, 'demo.run')
        .childEmit(
          OperationFormChild,
          'policies-input-demo.run',
          OperationFormEvents.Changed({ input: { command: 'git push origin main --force' }, error: '' }),
        )
        .click(Locator.attr('data-policies-check'))
        .expectExact(CheckPolicy.make({ tool: 'demo.run', input: { command: 'git push origin main --force' } }))
        .resolve(
          CheckPolicy,
          PoliciesMessage.Checked({
            decision: { tool: 'demo.run', denied: true, rule: forcePush.name, reason: 'Denied by policy “no force push”: rewrites shared history.' },
          }),
        )
        .expect(Locator.attr('data-policies-denied', 'true'))
        .toExist()
        .expect(Locator.attr('data-policies-verdict'))
        .toHaveText('Denied by “no force push”')
        .expect(Locator.attr('data-policies-why'))
        .toHaveText(/rewrites shared history/)
        // Tailscale's preview marks the line that decided: the rule's own row.
        .expect(Locator.attr('data-policy-hit', 'true'))
        .toHaveCount(1)
        .expect(Locator.attr('data-policy', forcePush.name))
        .toHaveAttribute('data-policy-hit', 'true')
        // A new question makes the old answer stale: an edit to the input clears it.
        .childEmit(OperationFormChild, 'policies-input-demo.run', OperationFormEvents.Changed({ input: { command: 'git status' }, error: '' }))
        .expect(Locator.attr('data-policies-decision'))
        .toBeAbsent()
        .expect(Locator.attr('data-policy-hit', 'true'))
        .toHaveCount(0)
    }),
  )

  it.effect('scene: an allowed call says so by the operation title', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PoliciesNoDeps, {})
      s.resolve(LoadPolicies, loaded([forcePush])).resolve(LoadOperations, operations)
      pick(s, 'demo.list')
        .click(Locator.attr('data-policies-check'))
        .expectExact(CheckPolicy.make({ tool: 'demo.list', input: {} }))
        .resolve(CheckPolicy, PoliciesMessage.Checked({ decision: { tool: 'demo.list', denied: false, rule: null, reason: null } }))
        .expect(Locator.attr('data-policies-denied', 'false'))
        .toExist()
        .expect(Locator.text('Allowed: no deny policy denies Demo: List.'))
        .toExist()
    }),
  )

  it.effect('scene: a field the form cannot read holds Check back and says why', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PoliciesNoDeps, {})
      s.resolve(LoadPolicies, loaded([forcePush])).resolve(LoadOperations, operations)
      pick(s, 'shell.run')
        .childEmit(OperationFormChild, 'policies-input-shell.run', OperationFormEvents.Changed({ input: {}, error: 'Timeout needs a number.' }))
        .expect(Locator.attr('data-policies-input-error'))
        .toHaveText('Timeout needs a number.')
        .expect(Locator.attr('data-policies-check'))
        .toBeDisabled()
    }),
  )

  it.effect('scene: the picker searches every operation by title or id', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PoliciesNoDeps, {})
      s.resolve(LoadPolicies, loaded([])).resolve(LoadOperations, operations)
      openPicker(s)
        .expect(Locator.attr('data-policies-operation-option'))
        .toHaveCount(3)
        .childEmit(Combobox, 'policies-operation', ComboboxEvents.RequestedInputValue({ inputValue: 'shell', reason: 'input-change' }))
        .expect(Locator.attr('data-policies-operation-option'))
        .toHaveCount(1)
        .childEmit(Combobox, 'policies-operation', ComboboxEvents.RequestedInputValue({ inputValue: 'demo run', reason: 'input-change' }))
        .expect(Locator.attr('data-policies-operation-option', 'demo.run'))
        .toExist()
        .expect(Locator.attr('data-policies-operation-option'))
        .toHaveCount(1)
    }),
  )

  it.effect('scene: Remove asks a person in the page dialog, then removes the saved rule with confirm', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(PoliciesNoDeps, {})
      s.resolve(LoadPolicies, loaded([forcePush, fromConfig]))
        .resolve(LoadOperations, operations)
        .click(Locator.attr('data-policy-remove', forcePush.name))
        // The press only asks: a no sends nothing and the row is as it was.
        .expectExact(AskRemovePolicy.make({ name: forcePush.name }))
        .resolve(AskRemovePolicy, PoliciesMessage.CancelledRemove())
        .expectNone()
        .expect(Locator.attr('data-policy-remove', forcePush.name))
        .toExist()
        .click(Locator.attr('data-policy-remove', forcePush.name))
        .resolve(AskRemovePolicy, PoliciesMessage.ClickedConfirmRemove({ name: forcePush.name }))
        .expectExact(RemovePolicy.make({ name: forcePush.name }))
        .resolve(RemovePolicy, PoliciesMessage.Removed({ name: forcePush.name }))
        .expect(Locator.attr('data-policy', forcePush.name))
        .toBeAbsent()
        // The rule that came from the configuration is not this panel's to take away.
        .expect(Locator.attr('data-policy', fromConfig.name))
        .toExist()
        .expect(Locator.attr('data-policies-notice'))
        .toHaveText(/Removed “no force push”: the deny policy stops applying now/)
    }),
  )

  it.effect('scene: two panels keep their own check, and a removal asked in one asks nothing in the other (writing plugins, rule 7)', () =>
    Effect.gen(function* () {
      const one = yield* HtmlScene.make(PoliciesNoDeps, {})
      const two = yield* HtmlScene.make(PoliciesNoDeps, {})
      const rows = loaded([forcePush])
      one.resolve(LoadPolicies, rows).resolve(LoadOperations, operations)
      pick(one, 'demo.run')
        .click(Locator.attr('data-policies-check'))
        .resolve(
          CheckPolicy,
          PoliciesMessage.Checked({ decision: { tool: 'demo.run', denied: true, rule: forcePush.name, reason: 'Denied by policy “no force push”.' } }),
        )
      two.resolve(LoadPolicies, rows).resolve(LoadOperations, operations).click(Locator.attr('data-policy-remove', forcePush.name))
      two.expectExact(AskRemovePolicy.make({ name: forcePush.name })).resolve(AskRemovePolicy, PoliciesMessage.CancelledRemove())
      one.expect(Locator.attr('data-policies-decision')).toExist()
      one.expectNone()
      // The second panel picked nothing: it holds no decision and no form; the removal it asked about was its own.
      two.expect(Locator.attr('data-policies-decision')).toBeAbsent()
      two.expect(Locator.attr('data-operation-form')).toBeAbsent()
      one.expect(Locator.attr('data-policy-remove', forcePush.name)).toExist()
    }),
  )
})
