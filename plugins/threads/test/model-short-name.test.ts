import { assert, describe, it } from '@effect/vitest'
import { agentShortName, modelShortName } from '@notrecode/web-plugin/model-short-name'

describe('a thread row names its model short', () => {
  it('drops the runtime and the maker, and reads the version as one', () => {
    assert.strictEqual(modelShortName('claude-code/claude-opus-5-5'), 'Opus 5.5')
    assert.strictEqual(modelShortName('anthropic/claude-sonnet-5-5'), 'Sonnet 5.5')
    assert.strictEqual(modelShortName('claude-opus-5-5'), 'Opus 5.5')
    assert.strictEqual(modelShortName('claude-code/opus'), 'Opus')
    assert.strictEqual(modelShortName('deepseek-v4-1-flash-1017'), 'V4.1 Flash')
    assert.strictEqual(modelShortName('openai/gpt-5.5-codex'), 'GPT 5.5 Codex')
    assert.strictEqual(modelShortName('scripted/default'), 'Default')
    assert.strictEqual(modelShortName('claude'), 'Claude')
  })
  it('names an agent runtime by its product name', () => {
    assert.strictEqual(agentShortName('claude-code'), 'Claude Code')
    assert.strictEqual(agentShortName('something'), 'something')
  })
})
