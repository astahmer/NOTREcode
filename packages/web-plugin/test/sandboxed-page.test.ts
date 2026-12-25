import { describe, expect, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { SandboxedPage } from '../src/sandboxed-page.ts'

const fit = { min: 48, max: 320 }
const reported = (height: number) => ({ type: 'notre.frame-height', height })

describe('a sandboxed page sizes its frame', () => {
  it('is drawn with no network, the tokens of the app, and a script that reports its height', () => {
    const { args } = SandboxedPage.drawn({ label: 'One', html: '<p>hi</p>', fit })
    expect(args).toMatchObject({ label: 'One', fit })
    const { source } = Schema.decodeUnknownSync(Schema.Struct({ source: Schema.String }))(args)
    for (const part of ["default-src 'none'", '--notre-color-bg:', ':where(body)', "type:'notre.frame-height'", '<p>hi</p>']) expect(source).toContain(part)
  })

  it('takes the reported height between the bounds', () => {
    expect(SandboxedPage.fittedHeight({ data: reported(120), fit })).toEqual(Option.some(120))
    expect(SandboxedPage.fittedHeight({ data: reported(4), fit })).toEqual(Option.some(48))
    expect(SandboxedPage.fittedHeight({ data: reported(9000), fit })).toEqual(Option.some(320))
  })

  it('ignores any other message, and every height when the frame fills its box', () => {
    expect(SandboxedPage.fittedHeight({ data: { type: 'notre.call', height: 120 }, fit })).toEqual(Option.none())
    expect(SandboxedPage.fittedHeight({ data: 'notre.frame-height', fit })).toEqual(Option.none())
    expect(SandboxedPage.fittedHeight({ data: reported(120), fit: null })).toEqual(Option.none())
  })
})
