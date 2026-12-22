import { assert, describe, it } from '@effect/vitest'
import { Command, Component } from '@effect/ui'
import { Effect, Schema } from 'effect'
import {
  pageSettingsPart,
  SettingsSectionsMessage,
  SettingsSectionsModel,
  SettingsSectionsPart,
  settingsSectionsList,
  shellSections,
} from '../src/settings-sections-part.ts'

const Check = Command.make('CheckSeam', { args: {} }, () => Effect.succeed(Component.noop))

/**
 * The mount seam of the Settings part (`@notrecode/web-plugin/settings-sections-part`): the shell holds the part through
 * it, with its Model, Messages, update and focusSearch, and lists the shell's own sections without the config plugin.
 */
describe('the Settings part seam', () => {
  it('lists the shell’s own sections and each registered plugin section', () => {
    assert.deepStrictEqual(
      shellSections.map(section => section.value),
      ['general'],
    )
    const listed = settingsSectionsList(
      {
        settingsSections: () => [{ id: 'profile', title: 'Profiles', group: 'harness', plugin: 'config' }],
        kinds: () => [],
      },
      { plugins: [], modified: [] },
      undefined,
    )
    assert.include(
      listed.map(section => section.value),
      'plugin:profile',
    )
  })

  it('starts from the URL filters and ignores a message before a part is provided', () => {
    const model = SettingsSectionsPart.init()
    assert.deepStrictEqual(SettingsSectionsPart.update(model, SettingsSectionsMessage.Filtered({ value: 'git' })).model, model)
    assert.strictEqual(Schema.is(SettingsSectionsModel)(model), true)
    assert.isFalse(Schema.is(SettingsSectionsMessage)({ _tag: 'Nope' }))
  })

  it('hands the shell the provided part’s init, update and focusSearch', () => {
    const seen: Array<string> = []
    pageSettingsPart.provide({
      init: () => ({ query: 'git', modified: true, origin: 'plugins', focused: '', pushed: false, shown: { section: '', plugin: '' } }),
      update: (model, message) => {
        seen.push(message._tag)
        return { model: { ...model, query: 'usage' }, commands: [], selected: 'plugin:usage' }
      },
      view: h => h.div,
      focusSearch: () => Check.make({}),
    })
    assert.strictEqual(SettingsSectionsPart.init().query, 'git')
    const next = SettingsSectionsPart.update(SettingsSectionsPart.init(), SettingsSectionsMessage.Filtered({ value: 'usage' }))
    assert.deepStrictEqual([next.model.query, next.selected, seen], ['usage', 'plugin:usage', ['Filtered']])
    assert.strictEqual(SettingsSectionsPart.focusSearch({})._tag, 'Effect')
  })
})
