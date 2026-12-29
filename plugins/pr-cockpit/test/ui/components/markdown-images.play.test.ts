import '../../support/no-network.ts'
import { Html } from '@effect/ui/html'
import { HtmlPlay } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { afterEach, beforeEach, describe, expect, it, vi } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeFakeKernelClient } from '../../support/ui/fake-kernel-client.ts'
import { Markdown, parseMarkdown } from '../../../src/ui/components/markdown.ts'

const target = makePullRequestTarget(7)

const root = { dataset: { scheme: 'light' } }
const schemeObservers = new Set<() => void>()
const setScheme = (scheme: 'light' | 'dark') => {
  root.dataset.scheme = scheme
  for (const tell of schemeObservers) {
    tell()
  }
}

const Text = Html.component({
  name: 'Text',
  props: Schema.Struct({ body: Schema.String }),
  model: Schema.Struct({ shown: Schema.Boolean }),
  message: Schema.TaggedStruct('Closed', {}),
}).make({
  init: $ => $.set({ shown: true }),
  update: $ => $.set({ shown: false }),
  view: (h, model) =>
    h.div.children(
      h.button.on('click', { _tag: 'Closed' }).children('Close'),
      model.shown &&
        Markdown(h, {
          document: parseMarkdown(h.props.body),
          baseUrl: 'https://github.com/octo-org/octo-repo/pull/7',
          pullRequest: target,
          imageText: { _tag: 'Description' },
        }),
    ),
})

const play = (body: string) => HtmlPlay.make(Text, { body }).pipe(Effect.provide(makeFakeKernelClient([]).layer))
const link = Locator.tag('a')

describe('images in Markdown', () => {
  beforeEach(() => {
    vi.stubGlobal('document', { documentElement: root })
    vi.stubGlobal(
      'MutationObserver',
      class {
        readonly tell: () => void
        constructor(tell: () => void) {
          this.tell = tell
        }
        observe() {
          schemeObservers.add(this.tell)
        }
        disconnect() {
          schemeObservers.delete(this.tell)
        }
      },
    )
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it.effect('gives the browser no address to load, only a text and a link to the original', () =>
    Effect.gen(function* () {
      const p = yield* play('![Coverage](https://example.com/a.png) <img src="b.png" onerror="alert(1)" style="position:fixed">')
      yield* p.expect(Locator.tag('img')).toBeAbsent()
      yield* p.expect(Locator.attr('href', 'https://example.com/a.png')).toHaveText('Coverage')
      yield* p.expect(link).toHaveCount(2)
      for (const attribute of ['src', 'srcset', 'onerror', 'style']) {
        yield* p.expect(Locator.attr(attribute)).toBeAbsent()
      }
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
  )

  it.effect('picks the picture made for NOTREcode’s theme, and follows its change until it leaves', () =>
    Effect.gen(function* () {
      setScheme('dark')
      const p = yield* play(
        '<picture><source media="(prefers-color-scheme: dark)" srcset="https://example.com/dark.png"><img alt="Logo" src="https://example.com/light.png"></picture>',
      )
      yield* p.expect(link).toHaveAttribute('href', 'https://example.com/dark.png')
      setScheme('light')
      yield* p.expect(link).toHaveAttribute('href', 'https://example.com/light.png')
      expect(schemeObservers.size).toBe(1)
      yield* p.click('Close')
      expect(schemeObservers.size).toBe(0)
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
  )

  it.effect('adds no link of its own inside its author’s', () =>
    Effect.gen(function* () {
      const p = yield* play('[![Build](https://example.com/a.png)](https://example.com/build)')
      yield* p.expect(link).toHaveCount(1)
      yield* p.expect(link).toHaveAttribute('href', 'https://example.com/build')
    }).pipe(Effect.scoped, Effect.provide(TestHost.layer())),
  )
})
