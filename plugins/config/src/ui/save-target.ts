import type { Html } from '@effect/ui/html'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { Effect, Option, Schema } from 'effect'
import { inlineError } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import type { KernelClient } from '@notrecode/web-plugin/client'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { ProfileList } from './profiles.ts'

/**
 * "Saving to", shared by Settings and Plugins (portability R15; VS Code's User / Workspace target, VS Code and Chrome
 * profiles): where the next change goes, named before it is made. `auto` is the person's own profile (where a value
 * wins: machine settings stay on this machine), `installation` this machine for everything. With a built-in profile, or
 * none, this machine is the only target and `New profile` makes one of the person's own from it (R14).
 */
export const SaveTarget = Schema.Literals(['auto', 'installation'])
export type SaveTarget = typeof SaveTarget.Type
const decodeSaveTarget = Schema.decodeUnknownOption(SaveTarget)

/** The profile that applies here, and whether it is the person's own (a built-in one is never written). */
export const ProfileTarget = Schema.Struct({ name: Schema.String, own: Schema.Boolean })
export type ProfileTarget = typeof ProfileTarget.Type

/** `profiles.list`'s active profile; `null` when none applies or the config plugin's profiles are not served. */
const load = (client: KernelClient['Service']) =>
  client.invokeById('profiles.list', {}, { readOnly: true }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(ProfileList)),
    Effect.map((answer): ProfileTarget | null =>
      answer.active === null || answer.active.source === 'missing'
        ? null
        : { name: answer.active.name, own: answer.active.source === 'home' || answer.active.source === 'project' },
    ),
    Effect.orElseSucceed(() => null),
  )

/** A profile of the person's own, from the built-in one that applies (or empty), made the one that applies. */
const create = (client: KernelClient['Service'], options: { readonly name: string; readonly from: ProfileTarget | null }) =>
  client
    .invokeById('profiles.create', options.from === null ? { name: options.name } : { name: options.name, extends: options.from.name })
    .pipe(Effect.andThen(client.invokeById('profiles.use', { name: options.name })), Effect.asVoid)

const styles = {
  // `web.settingsChrome: crumb` (t3code's settings) shows no target line: the setting is written where it applies.
  row: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, '[data-settings-chrome="crumb"] &': { display: 'none' } }),
  label: css.class({ color: 'fg-muted', fontSize: 'sm' }),
  name: css.class({
    boxSizing: 'border-box',
    minHeight: '28px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontSize: 'sm',
    phone: { minHeight: 'tap' },
  }),
}

interface ViewOptions<M> {
  /** The element id prefix (`config`, `plugin`): two forms on one page keep distinct ids. */
  readonly id: string
  readonly saveTo: SaveTarget
  readonly profile: ProfileTarget | null
  /** The name typed into New profile; `null` while it is closed. */
  readonly draft: string | null
  readonly error: string
  readonly onPick: (target: SaveTarget) => M
  readonly onDraft: (name: string | null) => M
  readonly onCreate: M
}

const view = <M>(h: Html.H<M>, options: ViewOptions<M>) => {
  const own = options.profile?.own === true
  const choices = own
    ? [
        { value: 'auto', label: `${options.profile?.name ?? ''} profile` },
        { value: 'installation', label: 'This machine' },
      ]
    : [{ value: 'auto', label: 'This machine' }]
  const draft = options.draft
  return h.div
    .attr('id', `${options.id}-target`)
    .class(styles.row)
    .children(
      h.span.class(styles.label).attr('id', `${options.id}-save-to-label`).children('Saving to'),
      h.div.attr('id', `${options.id}-save-to`).children(
        PanelParts.segmented(h, {
          label: 'Saving to',
          value: own ? options.saveTo : 'auto',
          options: choices,
          onPick: value => options.onPick(Option.getOrElse(decodeSaveTarget(value), (): SaveTarget => 'auto')),
          marker: 'data-save-to',
        }),
      ),
      own
        ? []
        : draft === null
          ? h.button
              .attr('type', 'button')
              .attr('id', `${options.id}-new-profile`)
              .class(buttonClasses.ghostSm)
              .on('click', () => options.onDraft(''))
              .children('New profile')
          : [
              h.input
                .attr('id', `${options.id}-new-profile-name`)
                .attr('aria-label', 'Profile name')
                .attr('placeholder', 'Profile name')
                .class(styles.name)
                .value(draft)
                .on('input', ({ value }) => options.onDraft(value))
                .on('keydown', ({ key }: { readonly key: string }) =>
                  key === 'Enter' ? options.onCreate : key === 'Escape' ? options.onDraft(null) : undefined,
                ),
              h.button
                .attr('type', 'button')
                .attr('id', `${options.id}-new-profile-create`)
                .attr('disabled', draft.trim() === '' ? '' : undefined)
                .class(buttonClasses.primarySm)
                .on('click', () => options.onCreate)
                .children('Create and use'),
              h.button
                .attr('type', 'button')
                .attr('id', `${options.id}-new-profile-cancel`)
                .class(buttonClasses.ghostSm)
                .on('click', () => options.onDraft(null))
                .children('Cancel'),
            ],
      options.error === '' ? [] : h.span.class(inlineError).attr('role', 'alert').attr('id', `${options.id}-new-profile-error`).children(options.error),
    )
}

/** The `scope` a write takes: the person's own profile for `auto` (where it wins), this machine otherwise. */
const scopeOf = (options: { readonly saveTo: SaveTarget; readonly profile: ProfileTarget | null }) =>
  options.saveTo === 'installation' || options.profile?.own !== true ? null : options.saveTo

export class SaveTargets {
  static readonly load = load
  static readonly create = create
  static readonly view = view
  static readonly scopeOf = scopeOf
}
