import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, inlineError, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Schema } from 'effect'
import { sharingStart, sharingStatus, SharingStatus } from '../contracts.ts'

/**
 * Settings › People & sharing › Sharing (multiplayer M36): whether this installation is solo or shared, in the one
 * sentence `notre status` and `notre sharing status` print too, so a person never wonders why Members or Share is missing.
 * On a solo home it offers the first Share without a thread to start from: Turn on sharing (`sharing.start`) is the only
 * write; the thread header's Share and the palette's "Share this thread" then open the real Share.
 */

export const SharingSettingsMessage = UiSchema.TaggedEnum({
  /** The server's answer, read or written by Turn on sharing. */
  Loaded: { status: SharingStatus },
  ClickedStart: {},
  Failed: { message: Schema.String },
})

/** `sharing.status`: solo or shared, why, and what the first Share would load. */
export class LoadSharing extends Command.Service<LoadSharing>()('sharing-settings/Load', { args: {}, success: SharingSettingsMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(sharingStatus, {}).pipe(
          Effect.match({
            onSuccess: status => SharingSettingsMessage.Loaded({ status }),
            onFailure: error => SharingSettingsMessage.Failed({ message: `Whether this installation shares could not be read (${describeError(error)}).` }),
          }),
        )
    }),
  )
}

/** Turn on sharing: the person's press, answered with the status that now holds. */
export class TurnOnSharing extends Command.Service<TurnOnSharing>()('sharing-settings/Start', { args: {}, success: SharingSettingsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(sharingStart, {}).pipe(
          Effect.match({
            onSuccess: answer => SharingSettingsMessage.Loaded({ status: answer.status }),
            onFailure: error => SharingSettingsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5 }),
  summary: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  lead: css.class({ margin: 0, fontSize: 'sm', color: 'fg' }),
  list: css.class({ display: 'flex', flexDirection: 'column', gap: 1, margin: 0, padding: 0, listStyle: 'none' }),
  row: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  name: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  description: css.class({ fontSize: 'xs', color: 'fg-muted', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', gap: 1, flexWrap: 'wrap' }),
}

const Model = Schema.Struct({
  /** `null` until the first read answers: nothing claims solo or shared before the server says. */
  status: Schema.NullOr(SharingStatus),
  busy: Schema.Boolean,
  error: Schema.String,
})

export const sharingSettingsComponent = Html.component({ name: 'SharingSettings', model: Model, message: SharingSettingsMessage, events: IslandEvents }).make({
  init: $ => $.set({ status: null, busy: false, error: '' }).run(LoadSharing.make()),
  update: {
    Loaded: ($, { status }) => $.evolve({ status, busy: false, error: '' }),
    ClickedStart: $ => ($.model.busy ? $ : $.evolve({ busy: true, error: '' }).run(TurnOnSharing.make())),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) => {
    const status = model.status
    return h.section
      .attr('data-sharing-settings', 'section')
      .attr('aria-label', 'Sharing')
      .attr('aria-busy', String(model.busy))
      .class(styles.section)
      .children(
        status === null
          ? []
          : h.p
              .class(styles.summary)
              .attr('data-sharing-settings', 'summary')
              .attr('data-sharing', status.on ? 'shared' : 'solo')
              .children(status.summary),
        status === null || status.on
          ? []
          : [
              h.p.class(styles.lead).children('Sharing turns on what a second person needs:'),
              h.ul
                .class(styles.list)
                .attr('data-sharing-settings', 'adds')
                .children(
                  ...status.adds.map(add =>
                    h.li
                      .key(add.id)
                      .class(styles.row)
                      .attr('data-plugin', add.id)
                      .children(h.span.class(styles.name).children(add.name), h.span.class(styles.description).children(add.description)),
                  ),
                ),
              h.p.class(settingsNote).children('Nothing is shared until you invite someone. Settings › Plugins turns each one off again.'),
              h.div.class(classes(styles.actions, phoneTargets)).children(
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: SharingSettingsMessage.ClickedStart() })
                  .attr('data-sharing-settings', 'start')
                  .class(buttonClasses.primarySm)
                  .children(model.busy ? 'Turning on…' : 'Turn on sharing'),
              ),
            ],
        status?.on === true
          ? h.p
              .class(settingsNote)
              .attr('data-sharing-settings', 'next')
              .children('Invite someone from a thread’s Share, in its header or with “Share this thread” in the command palette.')
          : [],
        model.error === '' ? [] : h.p.class(inlineError).attr('role', 'alert').attr('data-sharing-settings', 'error').children(model.error),
      )
  },
})

export default {
  component: sharingSettingsComponent.pipe(Component.provide([LoadSharing.layer, TurnOnSharing.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
