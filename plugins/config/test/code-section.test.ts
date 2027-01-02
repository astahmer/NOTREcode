// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { EffectiveSetting, SettingInfo } from '@notrecode/config/contracts'
import { settingsSectionsList } from '@notrecode/web-plugin/settings-sections-part'
import { Effect, Schema } from 'effect'
import { codeSettingKeys, codeSettingKeysShown, codeSettingsSection } from '../src/ui-metadata.ts'
import { ConfigMessage, ConfigNoDeps } from '../src/ui/settings-form.ts'

const info = (key: string, jsonSchema: SettingInfo['jsonSchema']): SettingInfo => ({
  key,
  plugin: key.slice(0, key.indexOf('.')),
  description: '',
  path: key.split('.'),
  scopes: ['installation'],
  saves: 'profile',
  apply: 'live',
  secret: false,
  hasDefault: true,
  default: false,
  env: null,
  jsonSchema,
})

const setting = (key: string, value: Schema.Json): EffectiveSetting => ({
  key,
  plugin: key.slice(0, key.indexOf('.')),
  value,
  source: 'installation',
  default: false,
  hasDefault: true,
  modified: true,
  layers: [],
  apply: 'live',
  scopes: ['installation'],
  secret: false,
  description: '',
  note: null,
})

describe('Settings › Code', () => {
  it('is listed by settingsSectionsList as the config plugin’s Code section', () => {
    const listed = settingsSectionsList({ settingsSections: () => [codeSettingsSection], kinds: () => [] }, { plugins: [], modified: [] }, undefined)
    const code = listed.find(section => section.value === 'plugin:config.code')
    assert.isDefined(code)
    assert.deepStrictEqual(
      {
        label: code?.label,
        group: code?.group,
        category: code?.category,
        plugin: code?.plugin,
        description: code?.description,
        keywords: code?.keywords,
      },
      {
        label: 'Code',
        group: 'harness',
        category: 'general',
        plugin: 'config',
        description: 'Where threads work and what they remember.',
        keywords: 'worktree workspace branch prefix permission mode folder archive merge config',
      },
    )
  })

  it('lists the code settings in order and leaves out a key no loaded plugin has or whose plugin is off', () => {
    assert.deepStrictEqual(
      [...codeSettingKeys],
      [
        'workspace.workspacesDirectory',
        'workspace.branchPrefix',
        'workspace.autoWorkspace',
        'agent-loop.rememberModePerFolder',
        'threads.autoArchive',
        'threads.archiveAfterMerge',
      ],
    )
    assert.deepStrictEqual(
      codeSettingKeysShown(codeSettingKeys, [
        { key: 'workspace.workspacesDirectory', off: true },
        { key: 'workspace.autoWorkspace', off: true },
        { key: 'agent-loop.rememberModePerFolder', off: false },
        { key: 'threads.autoArchive', off: false },
      ]),
      ['agent-loop.rememberModePerFolder', 'threads.autoArchive'],
    )
  })

  it.effect('draws the listed keys with the shared form rows and leaves a disabled plugin’s keys out', () =>
    Effect.gen(function* () {
      const loaded = ConfigMessage.Loaded({
        plugins: [
          {
            id: 'workspace',
            title: 'Workspace',
            description: '',
            settings: [
              info('workspace.enabled', { type: 'boolean' }),
              info('workspace.workspacesDirectory', { type: 'string' }),
              info('workspace.autoWorkspace', { type: 'boolean' }),
            ],
          },
          {
            id: 'agent-loop',
            title: 'Agent loop',
            description: '',
            settings: [info('agent-loop.enabled', { type: 'boolean' }), info('agent-loop.rememberModePerFolder', { type: 'boolean' })],
          },
          {
            id: 'threads',
            title: 'Threads',
            description: '',
            settings: [info('threads.enabled', { type: 'boolean' }), info('threads.autoArchive', { type: 'boolean' })],
          },
        ],
        settings: [
          setting('workspace.enabled', false),
          setting('workspace.workspacesDirectory', '/tmp/ws'),
          setting('workspace.autoWorkspace', true),
          setting('agent-loop.enabled', true),
          setting('agent-loop.rememberModePerFolder', true),
          setting('threads.enabled', true),
          setting('threads.autoArchive', true),
        ],
        themes: [],
      })
      const scene = yield* HtmlScene.make(ConfigNoDeps, { plugin: '', query: '', modifiedOnly: false, keys: codeSettingKeys })
      scene.subscription('config:0', loaded)
      scene
        .expect(Locator.attr('data-key', 'workspace.workspacesDirectory'))
        .toBeAbsent()
        .expect(Locator.attr('data-key', 'workspace.autoWorkspace'))
        .toBeAbsent()
        .expect(Locator.attr('data-key', 'agent-loop.rememberModePerFolder'))
        .toExist()
        .expect(Locator.attr('data-key', 'threads.autoArchive'))
        .toExist()
    }),
  )
})
