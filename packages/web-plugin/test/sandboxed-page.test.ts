import { describe, expect, it } from '@effect/vitest'
import { Option, Schema } from 'effect'
import { PageStateOn, PageStateSet, PageStateValues, SandboxedPage, type PageStatePort } from '../src/sandboxed-page.ts'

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

  it('puts the state script after the height reporter and before the page only with a port', () => {
    const port: PageStatePort = {
      attach: () => ({ receive: () => undefined, detach: () => undefined }),
      withoutScripts: () => undefined,
    }
    // oxlint-disable-next-line antislop/no-unknown-parameters -- the decoder entry: a mount's arguments have no type here, and this line decodes them
    const sourceOf = (args: unknown) => Schema.decodeUnknownSync(Schema.Struct({ source: Schema.String }))(args).source
    const bridged = SandboxedPage.drawn({ label: 'One', html: '<p>hi</p>', fit, state: port })
    expect(bridged.args).toMatchObject({ state: port })
    const source = sourceOf(bridged.args)
    const heightAt = source.indexOf("type:'notre.frame-height'")
    const scriptAt = source.indexOf(`<script>${SandboxedPage.stateScript}</script>`)
    const pageAt = source.indexOf('<p>hi</p>')
    expect(heightAt).toBeGreaterThan(-1)
    expect(scriptAt).toBeGreaterThan(heightAt)
    expect(pageAt).toBeGreaterThan(scriptAt)

    const plain = SandboxedPage.drawn({ label: 'One', html: '<p>hi</p>', fit })
    expect(plain.args).toMatchObject({ state: null })
    expect(sourceOf(plain.args)).not.toContain(SandboxedPage.stateScript)
    const file = SandboxedPage.drawnFile({ label: 'one.html', source: '<p>hi</p>' })
    expect(file.args).toMatchObject({ state: null })
    expect(sourceOf(file.args)).not.toContain(SandboxedPage.stateScript)
  })

  it('describes the frame messages, ignoring unknown fields and refusing a bad key or missing count', () => {
    const decodeOn = Schema.decodeUnknownOption(PageStateOn)
    expect(decodeOn({ type: 'notre.state-on', thread: 'other' })).toEqual(Option.some({ type: 'notre.state-on' }))

    const decodeSet = Schema.decodeUnknownOption(PageStateSet)
    expect(decodeSet({ type: 'notre.state-set', n: 1, key: 'done', value: true, pressed: true, at: 3, thread: 'other', page: 'other' })).toEqual(
      Option.some({ type: 'notre.state-set', n: 1, key: 'done', value: true, pressed: true, at: 3 }),
    )
    expect(decodeSet({ type: 'notre.state-set', n: 1, key: 'k'.repeat(201), value: true, pressed: true, at: 1 })).toEqual(Option.none())
    expect(decodeSet({ type: 'notre.state-set', key: 'done', value: true, pressed: true, at: 1 })).toEqual(Option.none())
    expect(decodeSet({ type: 'notre.state-set', n: 1, key: 'done', value: true, pressed: true })).toEqual(Option.none())
    expect(decodeSet({ type: 'notre.state-set', n: 1, key: 'done', value: {}, pressed: true, at: 1 })).toEqual(
      Option.some({ type: 'notre.state-set', n: 1, key: 'done', value: {}, pressed: true, at: 1 }),
    )

    const decodeValues = Schema.decodeUnknownOption(PageStateValues)
    expect(decodeValues({ type: 'notre.state-values', post: 4, seen: 2, values: { a: 1 }, extra: true })).toEqual(
      Option.some({ type: 'notre.state-values', post: 4, seen: 2, values: { a: 1 } }),
    )
    expect(decodeValues({ type: 'notre.state-values', seen: 2, values: { a: 1 } })).toEqual(Option.none())
  })
})
