import { assert, describe, it } from '@effect/vitest'
import { modelDisplayName, modelShortName } from '../src/ui/model-short-name.ts'

describe('the model chip’s short name in a tight pane', () => {
  it('drops the provider path, the maker’s prefix and the release date, and keeps what tells models apart', () => {
    assert.deepStrictEqual(
      [
        'anthropic/claude-sonnet-4-5-20250929',
        'claude-opus-4-1',
        'gpt-5.1-codex',
        'gemini-2.5-pro@20250605',
        'deepseek-chat',
        'o3-2025-04-16',
        'Choose model',
      ].map(modelShortName),
      ['sonnet-4-5', 'opus-4-1', 'gpt-5.1-codex', 'gemini-2.5-pro', 'deepseek-chat', 'o3', 'Choose model'],
    )
  })

  it('never shortens to one letter', () => {
    assert.strictEqual(modelShortName('claude-x'), 'claude-x')
    assert.strictEqual(modelShortName('vendor/a'), 'vendor/a')
  })
})

describe('the model’s name as words', () => {
  it('capitalises each word and joins a version’s numbers with dots', () => {
    assert.deepStrictEqual(
      ['scripted/claude-opus-4-6', 'anthropic/claude-sonnet-4-5-20250929', 'gpt-5.1-codex', 'deepseek-chat', 'o3-2025-04-16', 'Choose model'].map(
        modelDisplayName,
      ),
      ['Opus 4.6', 'Sonnet 4.5', 'Gpt 5.1 Codex', 'Deepseek Chat', 'O3', 'Choose model'],
    )
  })
})
