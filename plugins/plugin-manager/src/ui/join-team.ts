import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { panelClasses, PanelParts } from '@notrecode/web-plugin/panel'
import { Effect, Schema } from 'effect'
import { pluginsEnable, sharingStart, sharingStatus } from '../contracts.ts'

/**
 * "Join with a code" from the command palette (multiplayer M39, D105): the one form that joins a team from any page, on
 * a solo home too. D100 left it out because a solo home has no team plugin to join with; this form brings it. Join turns
 * sharing on (`sharing.start`) when only one person uses the installation, loads the team plugin when it is off, then
 * runs `team.join` with what the teammate's link carries. Nothing is written before Join is pressed.
 *
 * It lives in the plugin manager, which is always loaded and owns the two switches it may need; the team plugin's own
 * operations are called by id, since this plugin does not depend on it.
 */

/** What a teammate's link joins with: the owner's address and a single-use code, or the link alone (an open team). */
export type JoinTarget = { readonly url: string; readonly code: string } | { readonly link: string }

/**
 * The invite link a teammate sends (`notre://<owner>/team/<id>?at=<url>#code=<code>`) read into `team.join`'s input. A
 * link without a code is still a link: an open team takes it alone, and an invite-only owner answers with what to ask
 * for. Anything else gets the sentence that says what to paste.
 */
export const joinTargetOf = (text: string): JoinTarget | { readonly hint: string } => {
  const value = text.trim()
  if (!value.startsWith('notre://') || !value.includes('/team/'))
    return { hint: 'Paste the whole invite link your teammate sent: it starts with `notre://` and names a team.' }
  const hash = value.indexOf('#')
  const body = hash === -1 ? value : value.slice(0, hash)
  const query = body.indexOf('?')
  const named = new URLSearchParams(query === -1 ? '' : body.slice(query + 1))
  const url = named.get('at') ?? ''
  if (url === '') return { hint: 'That link carries no address: paste the whole line, which has `?at=<the owner’s url>` in it.' }
  const code = (hash === -1 ? null : new URLSearchParams(value.slice(hash + 1)).get('code')) ?? named.get('code') ?? ''
  return code === '' ? { link: body } : { url, code }
}

/** The part of `team.join`'s answer this form reads: the team it landed in. */
const Joined = Schema.Struct({ roster: Schema.Struct({ team: Schema.String, name: Schema.String }) })

/**
 * The whole join, in the order a solo home needs it: sharing first (a team is a second person), then the team plugin,
 * then the join itself, then the pick, so the Team panel opens on the team just joined (D105). `served` says whether the
 * page already serves `team.join`, so a home that has the team plugin writes no config. The team plugin requires
 * federation and `plugins.enable` refuses it while federation is off, so federation is switched on first: a no-op where
 * it already runs.
 */
export const joinTeam = (client: Pick<KernelClient['Service'], 'invoke' | 'invokeById'>, target: JoinTarget, served: boolean) =>
  Effect.gen(function* () {
    const status = yield* client.invoke(sharingStatus, {})
    if (!status.on) yield* client.invoke(sharingStart, {})
    if (!served) {
      yield* client.invoke(pluginsEnable, { id: 'federation' })
      yield* client.invoke(pluginsEnable, { id: 'team' })
    }
    const answer = yield* client.invokeById('team.join', target)
    const joined = yield* Schema.decodeUnknownEffect(Joined)(answer)
    // The pick is a convenience: a refused one leaves the person in the team, which is what they asked for.
    yield* client.invokeById('team.pick', { team: joined.roster.team }).pipe(Effect.ignore)
    return { team: joined.roster.team, name: joined.roster.name, started: !status.on, enabled: !served }
  })

export const JoinTeamMessage = UiSchema.TaggedEnum({
  Typed: { text: Schema.String },
  ClickedJoin: {},
  Joined: { team: Schema.String, name: Schema.String, started: Schema.Boolean, enabled: Schema.Boolean },
  ClickedOpen: {},
  Failed: { message: Schema.String },
})

/** Join: every step `joinTeam` takes, as one command, so a failure anywhere says why and changes nothing after it. */
export class JoinTeam extends Command.Service<JoinTeam>()('join-team/Join', {
  args: { url: Schema.String, code: Schema.String, link: Schema.String },
  success: JoinTeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ url, code, link }: { readonly url: string; readonly code: string; readonly link: string }) =>
        joinTeam(client, link === '' ? { url, code } : { link }, pageOperations.serves(['team.join'])).pipe(
          Effect.match({ onSuccess: joined => JoinTeamMessage.Joined(joined), onFailure: error => JoinTeamMessage.Failed({ message: describeError(error) }) }),
        )
    }),
  )
}

const styles = {
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, minWidth: 0 }),
  label: css.class({ fontSize: 'sm', fontWeight: 'medium', color: 'fg' }),
  row: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, phone: { flexDirection: 'column', alignItems: 'stretch' } }),
  link: css.class({
    boxSizing: 'border-box',
    flex: '1 1 0',
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '0', borderColor: 'accent' },
    phone: { minHeight: '44px', fontSize: 'base' },
  }),
  done: css.class({ display: 'flex', flexDirection: 'column', gap: 1, alignItems: 'flex-start' }),
}

const Model = Schema.Struct({
  link: Schema.String,
  busy: Schema.Boolean,
  error: Schema.String,
  /** The team just joined, `''` before: the form gives way to the way into its panel. */
  joined: Schema.String,
  notice: Schema.String,
})

export const joinTeamComponent = Html.component({ name: 'JoinTeam', model: Model, message: JoinTeamMessage, events: IslandEvents }).make({
  init: $ => $.set({ link: '', busy: false, error: '', joined: '', notice: '' }),
  update: {
    Typed: ($, { text }) => $.evolve({ link: text, error: '' }),
    ClickedJoin: $ => {
      if ($.model.busy) return $
      const target = joinTargetOf($.model.link)
      if ('hint' in target) return $.evolve({ error: target.hint })
      return $.evolve({ busy: true, error: '' }).run(
        JoinTeam.make('link' in target ? { url: '', code: '', link: target.link } : { url: target.url, code: target.code, link: '' }),
      )
    },
    Joined: ($, { team, name, started, enabled }) =>
      $.evolve({
        busy: false,
        link: '',
        joined: team,
        notice: [`Joined ${name}.`, started ? 'Sharing is on.' : '', enabled ? 'Federation and the Team plugin are on.' : '']
          .filter(part => part !== '')
          .join(' '),
      }),
    ClickedOpen: $ => $.emit(IslandEvents.OpenPanel({ kind: 'team', params: {} })),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
  },
  view: (h, model) =>
    h.section
      .attr('id', 'join-team')
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.busy))
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, { title: 'Join a team', subtitle: 'With the invite link a teammate sent you.' }),
        model.joined === ''
          ? h.div.class(styles.form).children(
              h.label.attr('for', 'join-team-link').class(styles.label).children('Invite link'),
              h.div.class(styles.row).children(
                h.input
                  .attr('id', 'join-team-link')
                  .attr('data-join-team', 'link')
                  .attr('type', 'url')
                  .attr('autocomplete', 'off')
                  .attr('placeholder', 'notre://…/team/…?at=https://…#code=…')
                  .value(model.link)
                  .on('input', ({ value }) => JoinTeamMessage.Typed({ text: value }))
                  .class(styles.link),
                Button(h, { props: { type: 'button', disabled: model.busy || model.link.trim() === '' }, onPress: JoinTeamMessage.ClickedJoin() })
                  .attr('data-join-team', 'join')
                  .class(buttonClasses.primarySm)
                  .children(model.busy ? 'Joining…' : 'Join'),
              ),
              h.p
                .class(settingsNote)
                .attr('data-join-team', 'note')
                .children(
                  'On an installation only you use, Join turns sharing on and loads federation and the Team plugin first. Nothing changes before you press it.',
                ),
            )
          : h.div
              .class(styles.done)
              .attr('data-join-team', 'done')
              .children(
                h.p.attr('role', 'status').class(settingsNote).children(model.notice),
                Button(h, { props: { type: 'button' }, onPress: JoinTeamMessage.ClickedOpen() })
                  .attr('data-join-team', 'open')
                  .class(buttonClasses.secondarySm)
                  .children('Open Team'),
              ),
        model.error === '' ? [] : PanelParts.error(h, { message: model.error, id: 'join-team-error' }),
      ),
})

export default {
  component: joinTeamComponent.pipe(Component.provide([JoinTeam.layer], { local: true })),
  events: IslandEvents,
} satisfies IslandModule
