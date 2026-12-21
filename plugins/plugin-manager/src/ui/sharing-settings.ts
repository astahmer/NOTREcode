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
import { type SharingSet, sharingStart, sharingStatus, SharingStatus, sharingStop } from '../contracts.ts'

/**
 * Settings › People & sharing › Sharing (multiplayer M36): whether this installation is solo or shared, in the one
 * sentence `notre status` and `notre sharing status` print too, so a person never wonders why Members or Share is missing.
 * On a solo home it offers the first Share without a thread to start from: Turn on sharing (`sharing.start`) is the only
 * write; the thread header's Share and the palette's "Share this thread" then open the real Share. Turn on for a team
 * (M42) writes the `team` profile with it. A shared home offers the way back, Switch back to solo (`sharing.stop`), and
 * while something is still shared with someone it lists each thing instead, the same list the server refuses with.
 * Both homes list each mode's own set (M55), the one `notre sharing status` prints, so what solo leaves off and what team
 * turns on is read here rather than guessed, with each switch the person wrote themselves marked: neither mode overrides it.
 */

export const SharingSettingsMessage = UiSchema.TaggedEnum({
  /** The server's answer, read or written by Turn on sharing. */
  Loaded: { status: SharingStatus },
  ClickedStart: {},
  ClickedTeam: {},
  ClickedStop: {},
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

/** Turn on sharing, or Turn on for a team (`team`): the person's press, answered with the status that now holds. */
export class TurnOnSharing extends Command.Service<TurnOnSharing>()('sharing-settings/Start', {
  args: { team: Schema.Boolean },
  success: SharingSettingsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ team }) =>
        client.invoke(sharingStart, team ? { team } : {}).pipe(
          Effect.match({
            onSuccess: answer => SharingSettingsMessage.Loaded({ status: answer.status }),
            onFailure: error => SharingSettingsMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Switch back to solo: answered with the solo status, or with the server's refusal, which names what is still shared. */
export class SwitchToSolo extends Command.Service<SwitchToSolo>()('sharing-settings/Stop', { args: {}, success: SharingSettingsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(sharingStop, {}).pipe(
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
  sets: css.class({ display: 'flex', flexDirection: 'column', gap: 1, marginTop: 1 }),
  set: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, minWidth: 0 }),
  setTitle: css.class({ margin: 0, fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted' }),
  setList: css.class({ display: 'flex', flexWrap: 'wrap', columnGap: 1.5, rowGap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  setPlugin: css.class({ fontSize: 'sm', color: 'fg', overflowWrap: 'anywhere' }),
}

/** The solo set is the `minimal` profile's (M61): naming it here matches `notre sharing status` and the terminal. */
const setTitles = { solo: 'Solo (minimal) leaves off', team: 'Team turns on' } as const

/** What a person's own switch keeps, said where the mode would otherwise have decided. */
const yoursNote = { on: ', stays on: you switched it on', off: ', stays off: you switched it off' } as const

/**
 * Each mode's set, declared once in the runtime (`profileSets`, D136): solo leaves the people plugins off, team turns its
 * list on. A plugin the person switched themselves carries `data-yours` and says which way it stays.
 */
const profileSetsView = (h: Html.H<typeof SharingSettingsMessage.Type>, sets: ReadonlyArray<SharingSet>) =>
  sets.length === 0
    ? []
    : h.div
        .class(styles.sets)
        .attr('data-sharing-settings', 'sets')
        .children(
          ...sets.map(set =>
            h.div
              .key(set.profile)
              .class(styles.set)
              .attr('data-sharing-set', set.profile)
              .children(
                h.p.class(styles.setTitle).attr('id', `sharing-set-${set.profile}`).children(setTitles[set.profile]),
                h.ul
                  .class(styles.setList)
                  .attr('aria-labelledby', `sharing-set-${set.profile}`)
                  .children(
                    ...set.plugins.map(plugin =>
                      h.li
                        .key(plugin.id)
                        .class(styles.setPlugin)
                        .attr('data-plugin', plugin.id)
                        .attr('data-yours', plugin.yours)
                        .children(plugin.yours === undefined ? plugin.name : `${plugin.name}${yoursNote[plugin.yours]}`),
                    ),
                  ),
              ),
          ),
        )

const Model = Schema.Struct({
  /** `null` until the first read answers: nothing claims solo or shared before the server says. */
  status: Schema.NullOr(SharingStatus),
  /** The press in flight, `''` for none: one write at a time, and the pressed button says what it is doing. */
  busy: Schema.Literals(['', 'start', 'team', 'stop']),
  error: Schema.String,
})

/**
 * The way back to solo on a home that shares: Switch back to solo with what it unloads and what stays, or, while
 * something is still shared with someone, that list instead and the button disabled, so the press never meets a refusal
 * the page already knew about.
 */
const backToSolo = (h: Html.H<typeof SharingSettingsMessage.Type>, status: SharingStatus, busy: string) => {
  const held = status.holds.length > 0
  return [
    held
      ? h.div
          .attr('data-sharing-settings', 'holds')
          .children(
            h.p.class(styles.lead).attr('id', 'sharing-holds').children('Switching back to solo waits until nothing here is shared with someone else:'),
            h.ul
              .class(styles.list)
              .children(
                ...status.holds.map(hold => h.li.key(`${hold.kind}:${hold.id}`).class(styles.description).attr('data-hold', hold.kind).children(hold.label)),
              ),
          )
      : h.p
          .class(settingsNote)
          .attr('data-sharing-settings', 'solo-note')
          .children(
            'Back to solo turns off what sharing, the team profile and a team join turned on. A plugin you switched on yourself stays on, and threads, runs and accounts stay.',
          ),
    h.div.class(classes(styles.actions, phoneTargets)).children(
      Button(h, { props: { type: 'button', disabled: held || busy !== '' }, onPress: SharingSettingsMessage.ClickedStop() })
        .attr('data-sharing-settings', 'stop')
        .attr('aria-describedby', held ? 'sharing-holds' : undefined)
        .class(buttonClasses.secondarySm)
        .children(busy === 'stop' ? 'Switching back…' : 'Switch back to solo'),
    ),
  ]
}

export const sharingSettingsComponent = Html.component({ name: 'SharingSettings', model: Model, message: SharingSettingsMessage, events: IslandEvents }).make({
  init: $ => $.set({ status: null, busy: '', error: '' }).run(LoadSharing.make()),
  update: {
    Loaded: ($, { status }) => $.evolve({ status, busy: '', error: '' }),
    ClickedStart: $ => ($.model.busy !== '' ? $ : $.evolve({ busy: 'start', error: '' }).run(TurnOnSharing.make({ team: false }))),
    ClickedTeam: $ => ($.model.busy !== '' ? $ : $.evolve({ busy: 'team', error: '' }).run(TurnOnSharing.make({ team: true }))),
    ClickedStop: $ => ($.model.busy !== '' || ($.model.status?.holds.length ?? 0) > 0 ? $ : $.evolve({ busy: 'stop', error: '' }).run(SwitchToSolo.make())),
    Failed: ($, { message }) => $.evolve({ busy: '', error: message }),
  },
  view: (h, model) => {
    const status = model.status
    return h.section
      .attr('data-sharing-settings', 'section')
      .attr('aria-label', 'Sharing')
      .attr('aria-busy', String(model.busy !== ''))
      .class(styles.section)
      .children(
        status === null
          ? []
          : h.p
              .class(styles.summary)
              .attr('data-sharing-settings', 'summary')
              .attr('data-sharing', status.on ? 'shared' : 'solo')
              .attr('data-sharing-mode', status.mode)
              .children(status.summary),
        // The profile by name (M61): `minimal` on a solo home that selected none, so the way back says where it lands.
        status === null || status.profile === null
          ? []
          : h.p.class(settingsNote).attr('data-sharing-settings', 'profile').children(`Profile: ${status.profile}`),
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
              h.p
                .class(settingsNote)
                .children(
                  'Nothing is shared until you invite someone. For a team, the team profile also turns on presence and multiplayer. Switch back to solo here while nothing is shared.',
                ),
              h.div.class(classes(styles.actions, phoneTargets)).children(
                Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: SharingSettingsMessage.ClickedStart() })
                  .attr('data-sharing-settings', 'start')
                  .class(buttonClasses.primarySm)
                  .children(model.busy === 'start' ? 'Turning on…' : 'Turn on sharing'),
                Button(h, { props: { type: 'button', disabled: model.busy !== '' }, onPress: SharingSettingsMessage.ClickedTeam() })
                  .attr('data-sharing-settings', 'team')
                  .class(buttonClasses.secondarySm)
                  .children(model.busy === 'team' ? 'Turning on…' : 'Turn on for a team'),
              ),
            ],
        status?.on === true
          ? [
              h.p
                .class(settingsNote)
                .attr('data-sharing-settings', 'next')
                .children('Invite someone from a thread’s Share, in its header or with “Share this thread” in the command palette.'),
              ...backToSolo(h, status, model.busy),
            ]
          : [],
        status === null ? [] : profileSetsView(h, status.sets ?? []),
        model.error === '' ? [] : h.p.class(inlineError).attr('role', 'alert').attr('data-sharing-settings', 'error').children(model.error),
      )
  },
})

export default {
  component: sharingSettingsComponent.pipe(Component.provide([LoadSharing.layer, TurnOnSharing.layer, SwitchToSolo.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
