import { describe, expect, it } from '@effect/vitest'
import { deviceAgentToolActivity, deviceAgentToolRowLabels } from '../../src/domain/device-agent-presentation.ts'
import { deviceAgentToolViews } from '../../src/ui-contributions/agent-tools.ts'

describe('agent device tool rows', () => {
  it('contributes one row sentence for each device tool', () => {
    expect(deviceAgentToolViews.map(entry => entry._tag)).toEqual(['ToolView', 'ToolView', 'ToolView', 'ToolView'])
    const views = deviceAgentToolViews.filter(entry => entry._tag === 'ToolView')
    expect(views.map(view => view.tool).toSorted()).toEqual(Object.keys(deviceAgentToolRowLabels).toSorted())
    expect(
      Object.entries(deviceAgentToolRowLabels).every(([tool, label]) =>
        views.some(view => view.tool === tool && view.label === label && view.activity === deviceAgentToolActivity),
      ),
    ).toBe(true)
  })
})
