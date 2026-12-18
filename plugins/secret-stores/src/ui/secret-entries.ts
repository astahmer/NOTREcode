/* oxlint-disable antislop/no-export-bag -- one entries seam: Settings › Secrets and the secret field picker share the schemas, the read, the form check and the row fragments, and a namespace class would only add a level between each island and its rows. */
import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Clock, Effect, Schema } from 'effect'

/**
 * What Settings › Secrets and the `secret:ALIAS` field picker share: the `secrets.list` row they both draw, the call that
 * reads it from this machine or a paired server, and the parts of a row that read the same in both. 1Password's and
 * Vercel's rule for both: a value is typed once into a password field and never drawn again.
 */

export const SecretPlace = Schema.Struct({ source: Schema.String, where: Schema.String })
type SecretPlace = typeof SecretPlace.Type

const SecretScope = Schema.Literals(['global', 'project', 'local'])

export const SecretEntry = Schema.Struct({
  alias: Schema.String,
  variable: Schema.String,
  state: Schema.Literals(['set', 'missing']),
  store: Schema.NullOr(Schema.String),
  scopes: Schema.Array(SecretScope),
  uses: Schema.Array(SecretPlace),
  createdAt: Schema.NullOr(Schema.Number),
  updatedAt: Schema.NullOr(Schema.Number),
  lastUsedAt: Schema.NullOr(Schema.Number),
})
export type SecretEntry = typeof SecretEntry.Type

export const SecretProblem = Schema.Struct({ source: Schema.String, problem: Schema.String, hint: Schema.String })

/** `secrets.list` is the `secrets` built-in's: only the fields drawn here are read, decoded once. */
const decodeReport = Schema.decodeUnknownEffect(Schema.Struct({ secrets: Schema.Array(SecretEntry), problems: Schema.Array(SecretProblem) }))

/** A value being typed: it lives in the model only until it is sent, and the form closes on the answer. */
export const SecretForm = Schema.Struct({
  alias: Schema.String,
  value: Schema.String,
  adding: Schema.Boolean,
  replace: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
})
export type SecretForm = typeof SecretForm.Type

type InvokeById<E> = (operation: string, input: Schema.Json) => Effect.Effect<Schema.Json, E>

/** One read on the machine the list comes from: this server for `''`, else a paired server through `web.serverInvoke`. */
export const onHost =
  <E>(invokeById: InvokeById<E>, host: string): InvokeById<E> =>
  (operation, input) =>
    host === '' ? invokeById(operation, input) : invokeById('web.serverInvoke', { server: host, operation, input })

/** The list and the time it was read: every "3d ago" is drawn against it, so a redraw never moves a time. */
export const readSecrets = <E>(invokeById: InvokeById<E>, project: string) =>
  Effect.all([Effect.flatMap(invokeById('secrets.list', project === '' ? {} : { project }), decodeReport), Clock.currentTimeMillis])

/** How long a revealed value stays on screen (dshfiles hides on blur; notrecode also on a timer). */
export const revealSeconds = 15

/** What `secrets.set` takes as an alias: letters, digits and underscores, not starting with a digit. */
export const aliasPattern = /^[A-Za-z_][A-Za-z0-9_]*$/u

export const formProblem = (form: SecretForm) =>
  !aliasPattern.test(form.alias)
    ? 'A name is letters, digits and underscores, not starting with a digit.'
    : form.value === ''
      ? 'Paste the value to store.'
      : null

const placeText = (place: SecretPlace) => `${place.source}: ${place.where}`

/** A config path as the setting a person knows: `plugins.builtin.decide.config.jev.credential` is `decide.jev.credential`. */
const settingText = (where: string) => where.replace(/^plugins\.[^.]+\.([^.]+)\.config\./u, '$1.')

/** Where an alias is used, in one line: the first place, and how many more the tooltip names. */
const usedText = (entry: SecretEntry) => {
  const first = entry.uses[0]
  if (first === undefined) return 'Not used by a setting'
  return entry.uses.length === 1 ? `Used by ${settingText(first.where)}` : `Used by ${settingText(first.where)} and ${entry.uses.length - 1} more`
}

/** A past time as GitHub's and Vercel's lists say it: `5m ago`, `2h ago`, `40d ago`, `3mo ago`, `2y ago`. */
const ago = (at: number, now: number) => {
  const minutes = Math.max(0, Math.floor((now - at) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  const days = Math.floor(hours / 24)
  if (days < 60) return `${days}d ago`
  return days < 730 ? `${Math.floor(days / 30)}mo ago` : `${Math.floor(days / 365)}y ago`
}

/** The exact time behind an `ago`, for its tooltip: `2026-12-05 11:55 UTC`. */
const exact = (at: number) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`

/**
 * When the key was stored, replaced and last resolved: `Created 3d ago · Updated 2h ago · Used 5m ago`. Created and
 * Updated are the stored key's (none for a value only the environment holds); a key never resolved says so.
 */
const timeParts = (entry: SecretEntry, now: number) => [
  ...(entry.createdAt === null ? [] : [{ label: `Created ${ago(entry.createdAt, now)}`, title: `Created ${exact(entry.createdAt)}` }]),
  ...(entry.updatedAt === null || entry.updatedAt === entry.createdAt
    ? []
    : [{ label: `Updated ${ago(entry.updatedAt, now)}`, title: `Updated ${exact(entry.updatedAt)}` }]),
  entry.lastUsedAt === null
    ? { label: 'Never used', title: 'Nothing resolved it since notrecode started recording' }
    : { label: `Used ${ago(entry.lastUsedAt, now)}`, title: `Last resolved ${exact(entry.lastUsedAt)}` },
]

/** The filter matches the alias, its variable, or a setting that uses it. */
export const matchesQuery = (entry: SecretEntry, query: string) => {
  const needle = query.trim().toLowerCase()
  return (
    needle === '' ||
    entry.alias.toLowerCase().includes(needle) ||
    entry.variable.toLowerCase().includes(needle) ||
    entry.uses.some(place => placeText(place).toLowerCase().includes(needle) || settingText(place.where).toLowerCase().includes(needle))
  )
}

export const entryStyles = {
  stack: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0 }),
  head: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, flexWrap: 'wrap' }),
  alias: css.class({ fontFamily: 'mono', fontWeight: 'semibold', fontSize: 'sm', overflowWrap: 'anywhere' }),
  meta: css.class({ color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  line: css.class({ color: 'fg-muted', fontSize: 'xs', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  used: css.class({ fontSize: 'sm', overflowWrap: 'anywhere' }),
  status: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.75, fontSize: 'xs', color: 'fg-muted' }),
  dot: css.class({
    width: '6px',
    height: '6px',
    flexShrink: 0,
    borderRadius: 'full',
    '&[data-tone="set"]': { backgroundColor: 'success' },
    '&[data-tone="missing"]': { backgroundColor: 'warning' },
  }),
  store: css.class({
    flexShrink: 0,
    paddingInline: 0.5,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
  }),
  form: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75, flex: '1 1 100%', gridColumn: '1 / -1' }),
  field: css.class({
    boxSizing: 'border-box',
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'sm',
  }),
  name: css.class({ flex: '0 1 200px' }),
  value: css.class({ flex: '1 1 200px' }),
  alert: css.class({ margin: 0, color: 'danger-ink', fontSize: 'sm' }),
  wide: css.class({ flex: '1 1 100%' }),
  icon: css.class({ width: '16px', height: '16px', flexShrink: 0 }),
}

/** The page's own 16 px outline icon, filled by `currentColor`. */
export const secretIcon = <M>(h: Html.H<M>, name: 'copy' | 'pencil' | 'trash' | 'eye' | 'folder' | 'monitor' | 'chevronDown' | 'plus' | 'search' | 'refresh') =>
  h.span.attr('aria-hidden', 'true').class(classes(iconMasks[name], entryStyles.icon))

export const statusMark = <M>(h: Html.H<M>, state: 'set' | 'missing') =>
  h.span
    .class(entryStyles.status)
    .children(h.span.attr('aria-hidden', 'true').attr('data-tone', state).class(entryStyles.dot), state === 'set' ? 'Set' : 'Missing')

/** The alias, whether it is set and the store that holds it: the first line of a row in both views. */
export const entryHead = <M>(h: Html.H<M>, entry: SecretEntry) =>
  h.span
    .class(entryStyles.head)
    .children(
      h.span.class(entryStyles.alias).children(entry.alias),
      statusMark(h, entry.state),
      entry.store === null ? [] : h.span.attr('data-tip', `Resolved from ${entry.store}`).class(entryStyles.store).children(entry.store),
    )

export const usesLine = <M>(h: Html.H<M>, entry: SecretEntry, className: string) =>
  h.span.attr('data-secret-uses', '').attr('data-tip', entry.uses.map(placeText).join('\n')).class(className).children(usedText(entry))

export const timesLine = <M>(h: Html.H<M>, entry: SecretEntry, now: number) =>
  h.span
    .attr('data-secret-times', '')
    .class(entryStyles.meta)
    .children(...timeParts(entry, now).flatMap((part, index) => [index === 0 ? [] : ' · ', h.span.attr('data-tip', part.title).children(part.label)]))

/** Vercel's and GitHub's secret forms: a name (when adding), the value as a password field, Save and Cancel. */
export const secretFormView = <M>(
  h: Html.H<M>,
  options: {
    readonly form: SecretForm
    readonly saving: boolean
    readonly onName: (alias: string) => M
    readonly onValue: (value: string) => M
    readonly onSubmit: M
    readonly onCancel: M
  },
) => {
  const form = options.form
  return h.form
    .attr('data-secret-form', form.adding ? '' : form.alias)
    .class(classes(entryStyles.form, phoneTargets))
    .on('submit', () => options.onSubmit, { preventDefault: true })
    .children(
      form.adding
        ? h.input
            .attr('data-secret-name', '')
            .attr('aria-label', 'Name')
            .attr('placeholder', 'NAME')
            .attr('autocomplete', 'off')
            .attr('spellcheck', 'false')
            .class(classes(entryStyles.field, entryStyles.name))
            .value(form.alias)
            .on('input', ({ value }) => options.onName(value))
        : [],
      h.input
        .attr('type', 'password')
        .attr('data-secret-value', '')
        .attr('aria-label', `Value of ${form.adding ? 'the new secret' : `secret:${form.alias}`}`)
        .attr('placeholder', 'Value')
        .attr('autocomplete', 'new-password')
        .class(classes(entryStyles.field, entryStyles.value))
        .value(form.value)
        .on('input', ({ value }) => options.onValue(value)),
      h.button
        .attr('type', 'submit')
        .attr('data-secret-save', form.alias)
        .class(buttonClasses.primarySm)
        .children(options.saving ? 'Saving…' : 'Save'),
      h.button.attr('type', 'button').attr('data-secret-cancel', form.alias).class(buttonClasses.ghostSm).on('click', options.onCancel).children('Cancel'),
      form.error === null ? [] : h.p.attr('role', 'alert').class(classes(entryStyles.alert, entryStyles.wide)).children(form.error),
    )
}
