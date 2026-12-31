// @vitest-environment happy-dom
import { pageLookNames, pagePartNames } from '@notrecode/runtime-contracts/page-parts'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Option } from 'effect'
import { HiddenParts } from '../src/hidden-parts.ts'
import { hiddenPartElements, hiddenPartsCss } from '../src/hidden-parts-css.ts'
import { PageLooks } from '../src/page-looks.ts'
import { pageLooksCss } from '../src/page-looks-css.ts'

const root = () => document.documentElement

describe('the hidden page parts (web.hiddenParts)', () => {
  it('has one rule for every part, matched only under its own name', () => {
    for (const part of pagePartNames) {
      assert.isNotEmpty(hiddenPartElements[part], `${part} names the elements it hides`)
      assert.include(hiddenPartsCss, `:root[data-hidden-parts~='${part}']`, `${part} has its rule`)
    }
  })

  it.effect('names the parts on the root, adds the stylesheet once, and an empty list takes every part back', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* HiddenParts.set(['activity-rail', 'tabs']), ['activity-rail', 'tabs'])
      assert.strictEqual(root().getAttribute('data-hidden-parts'), 'activity-rail tabs')
      yield* HiddenParts.set(['status-bar'])
      assert.strictEqual(root().getAttribute('data-hidden-parts'), 'status-bar')
      assert.lengthOf(document.querySelectorAll('#notre-hidden-parts'), 1, 'the second list reuses the stylesheet')
      assert.deepStrictEqual(HiddenParts.remembered(), ['status-bar'], 'this browser hides it again before the first read')
      assert.deepStrictEqual(yield* HiddenParts.set([]), [])
      assert.isNull(root().getAttribute('data-hidden-parts'))
      assert.deepStrictEqual(HiddenParts.remembered(), [])
    }),
  )

  it('reads a value it does not know as hiding nothing', () => {
    assert.isTrue(Option.isNone(HiddenParts.decode(undefined)))
    assert.isTrue(Option.isNone(HiddenParts.decode(['activity-rail', 'logo'])))
    assert.deepStrictEqual(HiddenParts.decode(['share']), Option.some(['share']))
  })
})

describe('the page looks (web.looks) and the idle composer line (web.composerPlaceholder)', () => {
  it('scopes every look rule under its own name, a media rule keeping its query outside', () => {
    for (const look of pageLookNames) assert.include(pageLooksCss, `:root[data-page-looks~='${look}'] `, `${look} has its rules`)
    assert.include(pageLooksCss, `@media (min-width: 768px) { :root[data-page-looks~='flat-composer'] [data-part='composer-bar']`)
    for (const line of pageLooksCss.split('\n')) assert.match(line, /^(@media[^{]+\{ )?:root\[data-page-looks~=/u)
  })

  it('keeps a comma inside :is() or :not() in its selector, so the scoped rule stays valid', () => {
    assert.include(pageLooksCss, ":root[data-page-looks~='quiet-prose'] [data-turn='agent'] :is(p, li) {")
    assert.notInclude(pageLooksCss, ":root[data-page-looks~='quiet-prose'] li)")
  })

  it("draws the tool row chevron on its ::before, since its ::after is the row's touch area on a phone", () => {
    const chevron = pageLooksCss.split('\n').filter(line => line.includes("content: '›'"))
    assert.lengthOf(chevron, 2)
    assert.include(chevron[0], "[data-part='call-line']::before")
    assert.include(chevron[1], "[data-part='tool-head']::before")
    for (const line of chevron) assert.include(line, 'order: 1')
    assert.notMatch(pageLooksCss, /call-line'\]::after/u, 'no look draws on the call row ::after')
  })

  it.effect('names the looks on the root and an empty list gives the page its own look back', () =>
    Effect.gen(function* () {
      assert.deepStrictEqual(yield* PageLooks.set(['call-chips']), ['call-chips'])
      assert.strictEqual(root().getAttribute('data-page-looks'), 'call-chips')
      assert.lengthOf(document.querySelectorAll('#notre-page-looks'), 1)
      assert.deepStrictEqual(PageLooks.remembered(), ['call-chips'])
      yield* PageLooks.set([])
      assert.isNull(root().getAttribute('data-page-looks'))
    }),
  )

  it.effect('puts the idle line on the root as a quoted value, and an empty line takes it back', () =>
    Effect.gen(function* () {
      yield* PageLooks.placeholder.set('Type / for commands')
      assert.isTrue(root().hasAttribute('data-composer-placeholder'))
      assert.strictEqual(root().style.getPropertyValue('--notre-composer-placeholder'), '"Type / for commands"')
      assert.strictEqual(PageLooks.placeholder.remembered(), 'Type / for commands')
      yield* PageLooks.placeholder.set('')
      assert.isFalse(root().hasAttribute('data-composer-placeholder'))
      assert.strictEqual(PageLooks.placeholder.remembered(), '')
    }),
  )

  it.effect('puts the new-thread heading on the root the same way, for the roomy-start look to draw', () =>
    Effect.gen(function* () {
      yield* PageLooks.newThreadHeading.set('What should we build?')
      assert.isTrue(root().hasAttribute('data-new-thread-heading'))
      assert.strictEqual(root().style.getPropertyValue('--notre-new-thread-heading'), '"What should we build?"')
      assert.include(pageLooksCss, "content: var(--notre-new-thread-heading, none)")
      yield* PageLooks.newThreadHeading.set('')
      assert.isFalse(root().hasAttribute('data-new-thread-heading'))
    }),
  )

  it.effect('puts the new-thread field line on the root, and the live-line look hides the running group and the timer', () =>
    Effect.gen(function* () {
      yield* PageLooks.newThreadPlaceholder.set('Describe a task or ask a question')
      assert.isTrue(root().hasAttribute('data-new-thread-placeholder'))
      assert.strictEqual(root().style.getPropertyValue('--notre-new-thread-placeholder'), '"Describe a task or ask a question"')
      yield* PageLooks.newThreadPlaceholder.set('')
      assert.isFalse(root().hasAttribute('data-new-thread-placeholder'))
      assert.include(pageLooksCss, ":root[data-page-looks~='live-line'] [data-part='calls-head'][data-status='running'] { display: none !important; }")
      assert.include(pageLooksCss, ":root[data-page-looks~='live-line'] [data-running-tool] { display: none !important; }")
      assert.include(pageLooksCss, "[data-ui-item='core:send']:not(:has(#interrupt)) { display: none; }")
    }),
  )
})
