import { describe, expect, it } from '@effect/vitest'
import { Option } from 'effect'
import { fittedHeight, sandboxedPage } from '../src/sandboxed-page.ts'

describe('a sandboxed page sizes its frame', () => {
  it('reports its own height to the frame that holds it', () => {
    expect(sandboxedPage('<p>hi</p>')).toContain("type:'notre.frame-height'")
  })

  it('takes the reported height between the bounds', () => {
    expect(fittedHeight({ data: { type: 'notre.frame-height', height: 120 }, min: 48, max: 320 })).toEqual(Option.some(120))
    expect(fittedHeight({ data: { type: 'notre.frame-height', height: 4 }, min: 48, max: 320 })).toEqual(Option.some(48))
    expect(fittedHeight({ data: { type: 'notre.frame-height', height: 9000 }, min: 48, max: 320 })).toEqual(Option.some(320))
  })

  it('ignores any other message', () => {
    expect(fittedHeight({ data: { type: 'notre.call', height: 120 }, min: 48, max: 320 })).toEqual(Option.none())
    expect(fittedHeight({ data: 'notre.frame-height', min: 48, max: 320 })).toEqual(Option.none())
  })
})
