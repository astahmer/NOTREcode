import { assert, describe, it } from '@effect/vitest'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { catalogEntries } from '../src/exposures.ts'

const agentLine = (spec: RenderSpec, maxSteps: number | null) =>
  (
    renderOutput({
      spec,
      output: {
        id: 'default',
        description: 'The default coding agent.',
        isDefault: true,
        model: null,
        approvalMode: 'inherit',
        maxSteps,
        systemPrompt: 'You are a coding agent.',
        tools: [],
      },
    })?.lines ?? []
  )
    .map(line => line.text)
    .join('\n')

describe('the agent-loop exposures', () => {
  it('shows an unset maxSteps as no cap instead of hiding it', () => {
    const entry = catalogEntries.find(each => each._tag === 'Tool' && each.operation === 'agents.get')
    if (entry?._tag !== 'Tool' || entry.render === undefined) return assert.fail('agents.get has a render spec')
    assert.include(agentLine(entry.render, null), 'maxSteps no cap')
    assert.include(agentLine(entry.render, 30), 'maxSteps 30')
  })
})
