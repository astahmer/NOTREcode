// @vitest-environment happy-dom
import { Select, SelectEvents } from '@effect/ui-kit'
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { describe, it } from '@effect/vitest'
import { SelectField, SelectFieldEvents } from '@notrecode/web-plugin/select-field'
import { Effect } from 'effect'

/** The page's one select (owner round 3: no native select): ui-kit's Select with its own open state and one event. */
describe('the select field', () => {
  it.effect('names its trigger like the native select it replaces, opens, and reports a pick', () =>
    Effect.gen(function* () {
      const options = [
        { value: 'recent', label: 'Newest' },
        { value: 'title', label: 'Title' },
      ]
      const s = yield* HtmlScene.make(SelectField, { id: 'thread-sort', label: 'Sort threads', value: 'recent', options })
      s.expect(Locator.attr('id', 'thread-sort')).toHaveAttribute('aria-label', 'Sort threads')
      s.expect(Locator.attr('id', 'thread-sort')).toHaveText('Newest')
      s.childEmit(Select, 'select', SelectEvents.RequestedOpen({ reason: 'trigger-press' }))
      s.expect(Locator.attr('data-value', 'title')).toExist()
      s.childEmit(Select, 'select', SelectEvents.Picked({ value: 'title', reason: 'item-press' })).emitted(SelectFieldEvents.Changed({ value: 'title' }))
    }),
  )

  it.effect('leads with the icon it names and tips an option with its title', () =>
    Effect.gen(function* () {
      const options = [
        { value: '/srv/app', label: 'app', title: '/srv/app' },
        { value: '/srv/docs', label: 'docs', title: '/srv/docs' },
      ]
      const s = yield* HtmlScene.make(SelectField, { id: 'folder', label: 'Project folder', icon: 'folder', value: '/srv/app', options })
      s.expect(Locator.inside(Locator.attr('id', 'folder'), Locator.attr('data-select-icon', 'folder'))).toExist()
      s.childEmit(Select, 'select', SelectEvents.RequestedOpen({ reason: 'trigger-press' }))
      s.expect(Locator.attr('data-value', '/srv/docs')).toHaveAttribute('data-tip', '/srv/docs')
    }),
  )

  it.effect('names its trigger after an option valued with the empty string', () =>
    Effect.gen(function* () {
      const options = [
        { value: '', label: 'This machine' },
        { value: 'build-box', label: 'build-box' },
      ]
      const s = yield* HtmlScene.make(SelectField, { id: 'machine', label: 'Machine', value: '', options })
      s.expect(Locator.attr('id', 'machine')).toHaveText('This machine')
    }),
  )
})
