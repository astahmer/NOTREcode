// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { Checkbox, CheckboxEvents, RadioGroup, RadioGroupEvents } from '@effect/ui-kit'
import { describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import type { ActionValue, BindingValue, ComponentValue, Json, Value } from '../src/lang/types.ts'
import { previewOf } from '../src/ui/preview.ts'

/**
 * The input and choice components through `previewOf`: every press is logged as one JSON line on `data-notreui-log`,
 * so each test reads what a control would send. Bindings are not written back by the preview, so a test that needs a
 * bound value passes it in the binding.
 */

const c = (name: string, ...args: ReadonlyArray<Value>): ComponentValue => ({ _tag: 'Component', name, args })
const action = (name: string): ActionValue => ({ _tag: 'Action', ast: { k: 'call', name, args: [] } })
const bound = (name: string, value: Json): BindingValue => ({ _tag: 'Binding', name, scope: 'card', value })

const preview = Locator.attr('data-notreui-preview')
const log = (...entries: ReadonlyArray<object>) => entries.map(entry => JSON.stringify(entry)).join('\n')
const reply = (text: string) => ({ act: null, fallback: text, label: text })
const button = (name: string) => Locator.inside(preview, Locator.text(name))

const scene = (root: Value, options: { readonly locked?: boolean; readonly answered?: ReadonlyArray<string> } = {}) =>
  HtmlScene.make(previewOf(root, options), {})

describe('notreui input and choice components', () => {
  it.effect('a choice replies its title, or runs its action with the title as fallback', () =>
    Effect.gen(function* () {
      const s = yield* scene(c('Choice', 'Ship it?', ['Yes', c('Option', 'Later', 'after review', null, action('defer'))]))
      s.expect(Locator.attr('aria-label', 'Ship it?'))
        .toExist()
        .click(button('Yes'))
        .click(button('Later'))
        .expect(preview)
        .toHaveAttribute('data-notreui-log', log(reply('Yes'), { act: 'defer', fallback: 'Later', label: 'Later' }))
    }),
  )

  it.effect('an answered, locked choice keeps its pick marked and every option disabled', () =>
    Effect.gen(function* () {
      const s = yield* scene(c('Choice', ['Yes', 'No']), { locked: true, answered: ['No'] })
      s.expect(Locator.attr('aria-pressed', 'true'))
        .toHaveText(/No/u)
        .expect(Locator.inside(preview, Locator.tag('button')))
        .toHaveCount(2)
        .expect(Locator.attr('aria-pressed', 'true'))
        .toBeDisabled()
        .expect(Locator.attr('aria-pressed', 'false'))
        .toBeDisabled()
    }),
  )

  it.effect('a multi choice toggles cards and Send replies the picks', () =>
    Effect.gen(function* () {
      const s = yield* scene(c('Choice', 'Toppings', ['Ham', 'Olives', 'Basil'], { multi: true }))
      s.expect(button('Send'))
        .toBeDisabled()
        .click(button('Basil'))
        .click(button('Ham'))
        .click(button('Send'))
        .expect(preview)
        .toHaveAttribute('data-notreui-log', log(reply('Ham, Basil')))
    }),
  )

  it.effect('suggestions reply their own text; buttons and actions run their action', () =>
    Effect.gen(function* () {
      const s = yield* scene([c('Suggestions', ['Tell me more']), c('Actions', [c('Button', 'Retry', action('retry')), c('Button', 'Plain')])])
      s.click(button('Tell me more'))
        .click(button('Retry'))
        .click(button('Plain'))
        .expect(preview)
        .toHaveAttribute('data-notreui-log', log(reply('Tell me more'), { act: 'retry', fallback: 'Retry', label: 'Retry' }, reply('Plain')))
    }),
  )

  it.effect('a button says what a press would do: the reply it sends as its tip, the host it opens beside its label', () =>
    Effect.gen(function* () {
      const call = (name: string, ...args: ReadonlyArray<string>): ActionValue => ({
        _tag: 'Action',
        ast: { k: 'call', name, args: args.map(value => ({ k: 'lit', v: value })) },
      })
      const s = yield* scene(
        c('Actions', [
          c('Button', 'Book', call('reply', 'Book 3 seats for Friday')),
          c('Button', 'Docs', call('open', 'https://user@Docs.Example.com:8443/booking?x=1')),
          c('Button', 'Yes'),
        ]),
      )
      s.expect(Locator.attr('data-tip', 'Sends: Book 3 seats for Friday'))
        .toHaveText('Book')
        .expect(Locator.inside(button('Docs'), Locator.attr('data-notreui-host')))
        .toHaveText('docs.example.com')
        .expect(Locator.attr('data-tip', 'Opens https://user@Docs.Example.com:8443/booking?x=1'))
        .toExist()
        .expect(Locator.attr('data-tip'))
        .toHaveCount(2)
    }),
  )

  it.effect('a bound input writes through bind; an unbound one keeps a draft and Enter replies it', () =>
    Effect.gen(function* () {
      const s = yield* scene([c('Input', 'Name', bound('name', '')), c('Input', 'Note', 'Say hi')])
      s.type(Locator.attr('id', 'notreui-root-0'), 'Ada')
        .type(Locator.attr('placeholder', 'Say hi'), 'hello')
        .expect(Locator.attr('placeholder', 'Say hi'))
        .toHaveValue('hello')
        .keydown(Locator.attr('placeholder', 'Say hi'), 'Enter')
        .expect(preview)
        .toHaveAttribute('data-notreui-log', log({ bind: 'name', scope: 'card', value: 'Ada' }, reply('hello')))
    }),
  )

  it.effect('select, segmented, toggle, stepper and slider log their bind', () =>
    Effect.gen(function* () {
      const s = yield* scene([
        c('Select', 'Size', ['S', 'M', 'L'], bound('size', '')),
        c('Segmented', 'View', ['Grid', 'List'], bound('view', 'Grid')),
        c('Toggle', 'Notify', bound('notify', false)),
        c('Stepper', 'Seats', bound('seats', 2), 1, 3),
        c('Slider', 'Volume', bound('volume', 10), 0, 100, 5),
      ])
      s.change(Locator.tag('select'), 'M')
        .click(button('List'))
        .click(Locator.attr('role', 'switch'))
        .click(Locator.attr('aria-label', 'Increase Seats'))
        .change(Locator.attr('type', 'range'), '40')
        .expect(preview)
        .toHaveAttribute(
          'data-notreui-log',
          log(
            { bind: 'size', scope: 'card', value: 'M' },
            { bind: 'view', scope: 'card', value: 'List' },
            { bind: 'notify', scope: 'card', value: true },
            { bind: 'seats', scope: 'card', value: 3 },
            { bind: 'volume', scope: 'card', value: 40 },
          ),
        )
        .expect(Locator.attr('aria-pressed', 'true'))
        .toHaveText('Grid')
    }),
  )

  it.effect('unbound toggle, checkbox, radio and checklist keep their state in the card', () =>
    Effect.gen(function* () {
      const s = yield* scene([
        c('Toggle', 'Dark', true),
        c('Checkbox', 'Agree'),
        c('Radio', 'Plan', ['Free', 'Pro']),
        c('Checklist', 'Steps', ['Plan', 'Build']),
      ])
      s.expect(Locator.attr('role', 'switch'))
        .toHaveAttribute('aria-checked', 'true')
        .click(Locator.attr('role', 'switch'))
        .expect(Locator.attr('role', 'switch'))
        .toHaveAttribute('aria-checked', 'false')
        .childEmit(Checkbox, 'root/1', CheckboxEvents.Toggled({ checked: true }))
        .expect(Locator.attr('role', 'checkbox'))
        .toHaveCount(3)
        .childEmit(RadioGroup, 'root/2', RadioGroupEvents.Picked({ value: 'Pro' }))
        .expect(Locator.attr('aria-checked', 'true'))
        .toHaveCount(2)
        .childEmit(Checkbox, 'root/3/1', CheckboxEvents.Toggled({ checked: true }))
        .expect(Locator.text('1 of 2'))
        .toExist()
        .expect(Locator.attr('role', 'progressbar'))
        .toHaveAttribute('aria-valuenow', '1')
        .expect(preview)
        .toHaveAttribute('data-notreui-log', '')
    }),
  )

  it.effect('a form blocks Submit while a required field is empty and shows why under the field', () =>
    Effect.gen(function* () {
      const s = yield* scene(c('Form', 'Sign up', [c('Input', 'Email', bound('email', ''), { required: true }), c('Submit', 'Join', action('join'))]))
      s.expect(button('Join'))
        .toHaveAttribute('aria-disabled', 'true')
        .expect(Locator.text('This field is required.'))
        .toBeAbsent()
        .click(button('Join'))
        .expect(Locator.text('This field is required.'))
        .toExist()
        .expect(Locator.attr('aria-invalid', 'true'))
        .toHaveAttribute('aria-describedby', /-error$/u)
        .expect(preview)
        .toHaveAttribute('data-notreui-log', '')
    }),
  )

  it.effect('a form with a bad email shows the message; a valid one submits its action', () =>
    Effect.gen(function* () {
      const bad = yield* scene(c('Form', [c('Input', 'Email', bound('email', 'nope'), { type: 'email' }), c('Submit', 'Join', action('join'))]))
      bad.click(button('Join')).expect(Locator.text('Enter a valid email.')).toExist().expect(preview).toHaveAttribute('data-notreui-log', '')
      const good = yield* scene(
        c('Form', [c('Input', 'Email', bound('email', 'a@b.co'), { type: 'email', required: true }), c('Submit', 'Join', action('join'))]),
      )
      good
        .click(button('Join'))
        .expect(preview)
        .toHaveAttribute('data-notreui-log', log({ act: 'join', fallback: 'Join', label: 'Join' }))
    }),
  )

  it.effect('a wizard blocks Next on a bad field, goes back and forth, and the last step submits', () =>
    Effect.gen(function* () {
      const wizard = (name: string) =>
        c(
          'Wizard',
          'Setup',
          [c('Step', 'Who', [c('Input', 'Name', bound('name', name), { required: true })]), c('Step', 'Done', ['All set'])],
          action('finish'),
        )
      const blocked = yield* scene(wizard(''))
      blocked.click(button('Next')).expect(Locator.text('This field is required.')).toExist().expect(Locator.attr('aria-current', 'step')).toHaveText(/Who/u)
      const s = yield* scene(wizard('Ada'))
      s.click(button('Next'))
        .expect(Locator.attr('aria-current', 'step'))
        .toHaveText(/Done/u)
        .expect(Locator.text('All set'))
        .toExist()
        .click(button('Previous'))
        .expect(Locator.attr('aria-current', 'step'))
        .toHaveText(/Who/u)
        .click(button('Next'))
        .click(button('Send'))
        .expect(preview)
        .toHaveAttribute('data-notreui-log', log({ act: 'finish', fallback: null, label: null }))
    }),
  )

  it.effect('a locked card disables every control', () =>
    Effect.gen(function* () {
      const s = yield* scene(
        [
          c('Input', 'Name', bound('name', 'Ada')),
          c('TextArea', 'Bio', bound('bio', '')),
          c('Select', 'Size', ['S', 'M'], bound('size', 'S')),
          c('Toggle', 'Notify', bound('notify', true)),
          c('Slider', 'Volume', bound('volume', 3)),
          c('Stepper', 'Seats', bound('seats', 2), 0, 5),
          c('Suggestions', ['More']),
          c('Button', 'Go', action('go')),
          c('Button', 'Start over', action('reset')),
        ],
        { locked: true },
      )
      s.expect(Locator.attr('id', 'notreui-root-0'))
        .toBeDisabled()
        .expect(Locator.tag('textarea'))
        .toBeDisabled()
        .expect(Locator.tag('select'))
        .toBeDisabled()
        .expect(Locator.attr('role', 'switch'))
        .toBeDisabled()
        .expect(Locator.attr('type', 'range'))
        .toBeDisabled()
        .expect(Locator.attr('aria-label', 'Increase Seats'))
        .toBeDisabled()
        .expect(button('More'))
        .toBeDisabled()
        .expect(button('Go'))
        .toBeDisabled()
        // A reset stays pressable on an answered card, as upstream.
        .expect(button('Start over'))
        .toBeDisabled(false)
    }),
  )

  it.effect('a password is masked and never sent as a reply', () =>
    Effect.gen(function* () {
      const s = yield* scene([c('Input', 'Password', 'secret', { type: 'password' }), c('Input', 'Token', bound('token', 'hunter2'), { type: 'password' })])
      s.expect(Locator.attr('placeholder', 'secret'))
        .toHaveAttribute('type', 'password')
        .type(Locator.attr('placeholder', 'secret'), 'hunter2')
        .keydown(Locator.attr('placeholder', 'secret'), 'Enter')
        .expectIgnored()
        .expect(Locator.attr('data-notreui-secret', 'token'))
        .toHaveAttribute('autocomplete', 'off')
        .expect(preview)
        .toHaveAttribute('data-notreui-log', '')
    }),
  )
})
