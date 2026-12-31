import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { InstructionDocument } from '../src/contracts.ts'
import { Effect } from 'effect'
import { InstructionsMessage, InstructionsNoDeps, LoadInfo } from '../src/ui/instructions.ts'
import Island, { Instructions } from '../src/ui/instructions.ts'
import { instructionsBuiltin } from '../src/builtin.ts'
import * as instructionsUi from '../src/ui-metadata.ts'

/**
 * Instructions (`plans/work/ui-parity.md` §4.11): the AGENTS.md, CLAUDE.md and rule files that apply to this project, in the
 * order they load, with their scope, why each one applied and its size (`instructions.resolve`). Fixed data here, real
 * files on disk in `islands.system.test.ts`.
 */

const doc = (path: string, over: Partial<InstructionDocument> = {}): InstructionDocument => ({
  path,
  scope: 'project',
  content: '# Rules\n\nUse pnpm.\n',
  reason: { _tag: 'Ancestor', directory: '/work/notrecode', cwd: '/work/notrecode' },
  hash: 'abc123',
  ...over,
})

const inRow = (index: number, locator: Locator.Locator) => Locator.inside(Locator.attr('data-instruction', String(index)), locator)
const loaded = (documents: ReadonlyArray<InstructionDocument>) =>
  InstructionsMessage.Loaded({ project: '/work/notrecode', workspaceRoot: '/work/notrecode', documents: [...documents] })

const button = (name: string) => HtmlLocator.role('button', { name })

describe('Instructions on Effect UI', () => {
  it.effect('scene: without a project it says why it has nothing to resolve', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(InstructionsNoDeps, {})
      s.resolve(LoadInfo, InstructionsMessage.Loaded({ project: null, workspaceRoot: '', documents: [] }))
        .expect(Locator.text('No project open: instruction files belong to a folder.'))
        .toExist()
        .expect(Locator.attr('data-instruction-list'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a failed resolve shows why as an alert, and no empty state claims there is nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(InstructionsNoDeps, {})
      s.resolve(LoadInfo, InstructionsMessage.Failed({ message: 'InstructionsError: the file is not readable — check its permissions' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('InstructionsError: the file is not readable — check its permissions')
        .expect(Locator.text('No instruction file applies here.'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: the documents are numbered in load order, each with its scope, why and size', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(InstructionsNoDeps, {})
      s.resolve(
        LoadInfo,
        loaded([
          doc('/home/me/.config/notrecode/AGENTS.md', { scope: 'global', reason: { _tag: 'GlobalRoot', root: '/home/me/.config/notrecode' } }),
          doc('/work/notrecode/AGENTS.md'),
        ]),
      )
        .expect(Locator.attr('data-workspace-root', '/work/notrecode'))
        .toExist()
        .expect(inRow(1, Locator.text('global')))
        .toExist()
        .expect(inRow(1, Locator.text('global root')))
        .toExist()
        .expect(inRow(1, Locator.text('19 B')))
        .toExist()
        .expect(inRow(2, Locator.text('/work/notrecode/AGENTS.md')))
        .toExist()
        .expect(inRow(2, Locator.text('project')))
        .toExist()
        .expect(inRow(2, Locator.text('in the workspace at /work/notrecode')))
        .toExist()
        .expect(Locator.text('2 files apply here.'))
        .toExist()
    }),
  )

  it.effect('scene: an applyTo document says the pattern and path that selected it, and imported ones name their importer', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(InstructionsNoDeps, {})
      s.resolve(
        LoadInfo,
        loaded([
          doc('/work/notrecode/.claude/rules/typescript.md', {
            scope: 'project',
            applyTo: ['**/*.ts'],
            matched: { pattern: '**/*.ts', path: 'src/app.ts' },
          }),
          doc('/work/notrecode/docs/RULES.md', { scope: 'directory', reason: { _tag: 'Imported', by: '/work/notrecode/AGENTS.md', depth: 1 } }),
        ]),
      )
        .expect(inRow(1, Locator.text('applies to **/*.ts (src/app.ts)')))
        .toExist()
        .expect(inRow(2, Locator.text('imported by /work/notrecode/AGENTS.md (depth 1)')))
        .toExist()
    }),
  )

  it.effect('scene: with no file applying it says so, and Check again reads the project again', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(InstructionsNoDeps, {})
      s.resolve(LoadInfo, loaded([]))
        .expect(Locator.text('No instruction file applies here.'))
        .toExist()
        .click(button('Check again'))
        .expectExact(LoadInfo)
        .resolve(LoadInfo, loaded([doc('/work/notrecode/AGENTS.md')]))
        .expect(Locator.attr('data-instruction', '1'))
        .toExist()
    }),
  )

  it.effect('story: Check again reads the project and keeps the workspace root it was told', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(InstructionsNoDeps, {})
      s.resolve(LoadInfo, loaded([]))
      assert.strictEqual(s.model.project, '/work/notrecode')
      s.send(InstructionsMessage.ClickedReload()).expectExact(LoadInfo)
      s.resolve(LoadInfo, loaded([doc('/work/notrecode/AGENTS.md')]))
      assert.strictEqual(s.model.documents.length, 1)
      assert.strictEqual(s.model.documents[0]?.path, '/work/notrecode/AGENTS.md')
    }),
  )
})

describe('the Instructions panel is the instructions plugin’s own panel, and Settings keeps only its configuration', () => {
  it('is listed by the plugin as a rail panel drawn by its island, and contributes no Settings section of its own', () => {
    assert.deepInclude(instructionsUi.instructionsPanel, { _tag: 'PanelKind', plugin: 'instructions', id: 'instructions', rail: true, opensIn: 'main' })
    assert.deepStrictEqual(instructionsUi.instructionsPanel.source, { _tag: 'Island', module: '@notrecode/instructions/ui/instructions' })
    assert.deepStrictEqual(Object.keys(instructionsUi), ['instructionsPanel', 'instructionsInitCommand'], 'the files list is no Settings section any more')
    assert.strictEqual(Island.component, Instructions)
  })

  it('exposes the instruction options as the built-in config, so Settings › Instructions lists that form', () => {
    assert.deepStrictEqual(Object.keys(instructionsBuiltin.config.fields), ['nativeRules', 'globalRules', 'environment'])
  })

  it.effect('draws the shared panel page: the Instructions header above its files', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(InstructionsNoDeps, {})
      s.resolve(LoadInfo, loaded([doc('/work/notrecode/AGENTS.md')]))
        .expect(Locator.attr('data-panel-header', ''))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-panel-header', ''), Locator.text('Instructions')))
        .toExist()
        .expect(Locator.attr('data-instruction-list', ''))
        .toExist()
    }),
  )

  // Writing-plugins rule 7: the Settings dialog and a Settings tab are two instances; each keeps its own read.
  it.effect('two instances keep their own state: a failed read in one leaves the other’s answer alone', () =>
    Effect.gen(function* () {
      const first = yield* HtmlScene.make(InstructionsNoDeps, {})
      const second = yield* HtmlScene.make(InstructionsNoDeps, {})
      first.resolve(LoadInfo, InstructionsMessage.Failed({ message: 'boom' }))
      second.resolve(LoadInfo, loaded([]))
      first.expect(HtmlLocator.role('alert')).toHaveText('boom')
      second.expect(Locator.attr('data-instructions-empty', '')).toExist().expect(HtmlLocator.role('alert')).toBeAbsent()
    }),
  )
})
