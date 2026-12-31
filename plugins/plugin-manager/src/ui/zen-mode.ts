import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { Effect, Layer, Schema } from 'effect'
import { PresetLeaveResult, RevertedItem, presetsActive, presetsApply, presetsLeave } from '../contracts.ts'

/**
 * Settings › General › Zen mode: the one place on the page that turns zen on and off (plans/work/zen-mode.md ZM24). Turn
 * on applies the preset (`presets.apply`). Turn off previews what goes back (`presets.leave` without `confirm`, writing
 * nothing), asks in the page dialog with what goes back and what stays, and only the dialog's confirm calls
 * `presets.leave` with `confirm: true`. When the person changed values since, a second question offers to put them back
 * too; its cancel keeps them and still turns zen off. A failure says why and the next step under the button.
 */

const zen = 'zen'

export const ZenModeMessage = UiSchema.TaggedEnum({
  /** Whether zen is on: `presets.active` answered, or a write ended. */
  Loaded: { active: Schema.Boolean },
  ClickedOn: {},
  ClickedOff: {},
  Previewed: { result: PresetLeaveResult },
  /** The person said yes in the page dialog, keeping any changes made since. */
  LeaveConfirmed: {},
  /** The person said yes to putting their changes back too. */
  LeaveRestored: {},
  /** The person said no: nothing runs. */
  Declined: {},
  Failed: { message: Schema.String },
})

const unread = (error: unknown) => ZenModeMessage.Failed({ message: `Whether zen mode is on could not be read (${describeError(error)}).` })

/** `presets.active`: whether `zen` is on. */
export const readActive = KernelClient.use(client => client.invoke(presetsActive, { name: zen })).pipe(
  Effect.match({ onSuccess: active => ZenModeMessage.Loaded({ active: active.includes(zen) }), onFailure: unread }),
)

/** Applying or leaving a preset reloads the plugins, wherever it was done: the section reads again on each reload. */
export const liveActive = LiveRead.follow({ changes: changeEvents({ reloads: true }), read: readActive, failed: unread })

/** `presets.apply` with `confirm: true`: the person's press is the confirmation, the section says what it changes. */
export class TurnOnZen extends Command.Service<TurnOnZen>()('zen-mode/TurnOn', { args: {}, success: ZenModeMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(presetsApply, { name: zen, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => ZenModeMessage.Loaded({ active: true }),
            onFailure: error => ZenModeMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `presets.leave` without `confirm`: what going back would do, and writes nothing. */
export class PreviewLeave extends Command.Service<PreviewLeave>()('zen-mode/PreviewLeave', { args: {}, success: ZenModeMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(presetsLeave, { name: zen }).pipe(
          Effect.match({
            onSuccess: result => ZenModeMessage.Previewed({ result }),
            onFailure: error => ZenModeMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One item by its name: a plugin's id alone, anything else with its kind. */
const itemName = (item: RevertedItem): string => (item.kind === 'plugin' ? item.id : `${item.kind} ${item.id}`)

/** One item under its heading. */
const itemLine = (item: RevertedItem): string => `• ${itemName(item)}${item.reason === null ? '' : ` — ${item.reason}`}`

/** One line per item with a key changed since the preset: its name and the changed keys, never values. */
const editedLines = (items: ReadonlyArray<RevertedItem>): ReadonlyArray<string> =>
  items.flatMap(item => (item.edited === undefined || item.edited.length === 0 ? [] : [`• ${itemName(item)} — ${item.edited.join(', ')}`]))

/** What leaving does, grouped by what happens to each item; an empty group is not drawn. */
export const leaveWords = (items: ReadonlyArray<RevertedItem>): string => {
  const group = (heading: string, outcomes: ReadonlyArray<RevertedItem['outcome']>) => {
    const listed = items.filter(item => outcomes.includes(item.outcome))
    return listed.length === 0 ? [] : [[heading, ...listed.map(itemLine)].join('\n')]
  }
  const changed = editedLines(items)
  const groups = [
    ...group('Back to how it was before zen mode:', ['restored', 'patched']),
    ...group('Removed:', ['removed']),
    ...group('Stays as it is now:', ['kept']),
    ...(changed.length === 0 ? [] : [['You changed these since, they stay:', ...changed].join('\n')]),
  ]
  return groups.length === 0 ? 'Nothing else changes.' : groups.join('\n\n')
}

/** The page-dialog question a person answers before leaving: its yes is the only path to `presets.leave { confirm: true }`. */
export class AskLeave extends Command.Service<AskLeave>()('zen-mode/AskLeave', {
  args: { items: Schema.Array(RevertedItem) },
  success: ZenModeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ items }: { readonly items: ReadonlyArray<RevertedItem> }) =>
        askPerson<typeof ZenModeMessage.Type>(dialogs, {
          plugin: 'plugin-manager',
          title: 'Disable zen mode?',
          body: `This changes every device that uses this server. You can turn zen mode back on here, in Settings.\n\n${leaveWords(items)}`,
          confirmLabel: 'Disable',
          tone: 'primary',
          yes: ZenModeMessage.LeaveConfirmed(),
          no: ZenModeMessage.Declined(),
          busy: message => ZenModeMessage.Failed({ message }),
        }).pipe(
          Effect.flatMap(message => {
            const changed = editedLines(items)
            if (message._tag !== 'LeaveConfirmed' || changed.length === 0) return Effect.succeed(message)

            return askPerson<typeof ZenModeMessage.Type>(dialogs, {
              plugin: 'plugin-manager',
              title: 'Put your changes back too?',
              body: `${changed.join('\n')}\n\nCancel keeps them. Closing this still turns zen mode off.`,
              confirmLabel: 'Put them back',
              tone: 'primary',
              yes: ZenModeMessage.LeaveRestored(),
              no: ZenModeMessage.LeaveConfirmed(),
              busy: message => ZenModeMessage.Failed({ message }),
            })
          }),
        )
    }),
  )
}

/** `presets.leave` with `confirm: true`: puts back what zen set and switches off what it turned on from off. */
export class LeaveZen extends Command.Service<LeaveZen>()('zen-mode/LeaveZen', {
  args: { restore: Schema.optionalKey(Schema.Literals(['restored'])) },
  success: ZenModeMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ restore }: { readonly restore?: 'restored' | undefined }) =>
        client.invoke(presetsLeave, restore === undefined ? { name: zen, confirm: true } : { name: zen, confirm: true, restore }).pipe(
          Effect.match({
            onSuccess: () => ZenModeMessage.Loaded({ active: false }),
            onFailure: error => ZenModeMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  summary: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  actions: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap' }),
}

const Model = Schema.Struct({
  /** `null` until the first read answers: nothing claims on or off before the server says. */
  active: Schema.NullOr(Schema.Boolean),
  /** The write in flight, `''` for none: the button says what it is doing. */
  busy: Schema.Literals(['', 'on', 'off']),
  error: Schema.String,
})

export const zenModeComponent = Html.component({ name: 'ZenMode', model: Model, message: ZenModeMessage, events: IslandEvents }).make({
  init: $ => $.set({ active: null, busy: '', error: '' }),
  subscriptions: () => [Subscription.make('active', liveActive)],
  update: {
    Loaded: ($, { active }) => $.evolve({ active, busy: '', error: '' }),
    ClickedOn: $ => ($.model.busy !== '' ? $ : $.evolve({ busy: 'on', error: '' }).run(TurnOnZen.make())),
    ClickedOff: $ => ($.model.busy !== '' ? $ : $.evolve({ busy: 'off', error: '' }).run(PreviewLeave.make())),
    Previewed: ($, { result }) => $.evolve({ busy: '' }).run(AskLeave.make({ items: result.items })),
    Declined: $ => $.evolve({ busy: '' }),
    LeaveConfirmed: $ => ($.model.busy !== '' ? $ : $.evolve({ busy: 'off', error: '' }).run(LeaveZen.make())),
    LeaveRestored: $ => ($.model.busy !== '' ? $ : $.evolve({ busy: 'off', error: '' }).run(LeaveZen.make({ restore: 'restored' }))),
    Failed: ($, { message }) => $.evolve({ busy: '', error: message }),
  },
  view: (h, model) => {
    const on = model.active === true
    const idle = on ? 'Disable zen mode' : 'Enable zen mode'
    const busy = model.busy === 'on' ? 'Enabling…' : 'Disabling…'
    return h.section
      .attr('data-zen-mode', model.active === null ? 'unknown' : on ? 'on' : 'off')
      .attr('aria-label', 'Zen mode')
      .attr('aria-busy', String(model.busy !== ''))
      .class(styles.section)
      .children(
        model.active === null
          ? []
          : [
              h.p.class(styles.summary).children(on ? 'Zen mode is on' : 'Zen mode is off'),
              h.p
                .class(settingsNote)
                .children(
                  on
                    ? 'Disabling it reverts what zen mode set, on every device that uses this server. You see the list first.'
                    : 'Threads, New, Projects and Search in the phone’s bottom bar, Search as a full screen, and quieter defaults. It changes every device that uses this server.',
                ),
              h.div.class(classes(styles.actions, phoneTargets)).children(
                Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: on ? ZenModeMessage.ClickedOff() : ZenModeMessage.ClickedOn() })
                  .attr('data-action', on ? 'zen-off' : 'zen-on')
                  .class(on ? buttonClasses.secondarySm : buttonClasses.primarySm)
                  .children(model.busy === '' ? idle : busy),
              ),
            ],
        model.error === '' ? [] : h.p.class(inlineError).attr('role', 'alert').children(model.error),
      )
  },
})

export default {
  component: zenModeComponent.pipe(
    Component.provide([TurnOnZen.layer, PreviewLeave.layer, LeaveZen.layer, AskLeave.layer.pipe(Layer.provide(PageDialog.layer))]),
  ),
  events: IslandEvents,
} satisfies IslandModule
