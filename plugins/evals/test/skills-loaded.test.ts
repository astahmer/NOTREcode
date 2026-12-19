import { assert, describe, it } from '@effect/vitest'
import { skillsLoadedOf } from '../src/skills-loaded.ts'

describe('skillsLoadedOf', () => {
  it('reads the skills a turn loaded from its skills.get tool calls, in order, each once, and skips a call that failed', () => {
    const lines = [
      '{"type":"system","subtype":"init"}',
      '{"type":"tool_call","callId":"c1","operationId":"skills.list","input":{}}',
      '{"type":"tool_call","callId":"c2","operationId":"skills.get","input":{"name":"changelog"}}',
      '{"type":"tool_call","callId":"c3","operationId":"shell.run","input":{"command":"ls"}}',
      '{"type":"tool_call","callId":"c4","operationId":"skills.get","input":{"name":"release"}}',
      '{"type":"tool_call","callId":"c5","operationId":"skills.get","input":{"name":"changelog","files":true}}',
      '{"type":"tool_call","callId":"c6","operationId":"skills.get","input":{"name":"missing"}}',
      '{"type":"tool_result","callId":"c6","is_error":true}',
      'not json',
    ]
    assert.deepStrictEqual(skillsLoadedOf(lines), ['changelog', 'release'])
  })
})
