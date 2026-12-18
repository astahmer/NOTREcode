import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { secretsRemove, secretsReveal, secretsSet } from '@notrecode/runtime-contracts/secret-backends'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { classes, phoneTargets } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { Menu, type MenuParts } from '@notrecode/web-plugin/menu'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { toasts } from '@notrecode/web-plugin/toast'
import { Effect, Redacted, Schema } from 'effect'
import {
  entryHead,
  entryStyles,
  formProblem,
  matchesQuery,
  onHost,
  readSecrets,
  revealSeconds,
  SecretEntry,
  SecretForm,
  secretFormView,
  secretIcon,
  SecretProblem,
  timesLine,
  usesLine,
} from './secret-entries.ts'

/**
 * The Secrets panel (Settings › Secrets links here): dshfiles' secret-catalog table over `secrets.list`. Name (sortable) with the variable, scope and
 * store under it, where it is used and when, a masked value revealed on demand, and copy, edit and delete per row; above
 * it the machine (this one or a paired server), the project folder, the scope (All, Project, Global, Local) and a
 * filter. Reveal and Copy call `secrets.reveal`, which only the owner, as a person, reaches; a revealed value hides
 * itself after `revealSeconds`, on Escape, or on the next reveal, and Copy never draws it. Add is GitHub's split
 * "Add secret ▾", whose chevron offers a provider's conventional variable (`models.providers`).
 */

const Folder = Schema.Struct({ path: Schema.String, name: Schema.String })
type Folder = typeof Folder.Type

/** A provider that reads a key, and the variable it conventionally reads it from. */
const Provider = Schema.Struct({ id: Schema.String, label: Schema.String, keyVariable: Schema.String })
type Provider = typeof Provider.Type

const ScopeFilter = Schema.Literals(['all', 'global', 'project', 'local'])
type ScopeFilter = typeof ScopeFilter.Type

const MenuId = Schema.Literals(['', 'host', 'project', 'add', 'provider'])
type MenuId = typeof MenuId.Type

const decodeServers = Schema.decodeUnknownEffect(Schema.Struct({ servers: Schema.Array(Schema.Struct({ name: Schema.String })) }))
const decodeProjects = Schema.decodeUnknownEffect(Schema.Struct({ projects: Schema.Array(Folder) }))
const decodeInfo = Schema.decodeUnknownEffect(Schema.Struct({ project: Schema.NullOr(Schema.String) }))
const decodeProviders = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, keyVariable: Schema.optionalKey(Schema.NullOr(Schema.String)) })),
)

export const SecretsMessage = UiSchema.TaggedEnum({
  Loaded: { entries: Schema.Array(SecretEntry), problems: Schema.Array(SecretProblem), now: Schema.Number },
  Failed: { error: Schema.String },
  Refreshed: {},
  HostsLoaded: { hosts: Schema.Array(Schema.String) },
  /** The folders registered there, and the server's own project (`''` for none). */
  ProjectsLoaded: { projects: Schema.Array(Folder), current: Schema.String },
  MenuToggled: { menu: MenuId },
  ProvidersLoaded: { providers: Schema.Array(Provider) },
  /** Add for a provider… picked one: a new secret named after its variable, or that row's form when it exists. */
  AddingFor: { alias: Schema.String },
  HostPicked: { host: Schema.String },
  ProjectPicked: { project: Schema.String },
  Scoped: { scope: ScopeFilter },
  Sorted: {},
  Filtered: { query: Schema.String },
  Cleared: {},
  /** A removal was asked for: the row draws the question until a person confirms it or keeps the key. */
  Asked: { alias: Schema.String },
  Kept: {},
  Confirmed: { alias: Schema.String },
  Removed: {},
  Denied: { error: Schema.String },
  /** A form opened: `alias` empty adds a new secret, else it sets (or, `replace`, replaces) that row's value. */
  Opened: { alias: Schema.String, replace: Schema.Boolean },
  Named: { alias: Schema.String },
  Typed: { value: Schema.String },
  FormClosed: {},
  Submitted: {},
  Stored: { alias: Schema.String },
  Refused: { error: Schema.String },
  RevealAsked: { alias: Schema.String },
  Revealed: { alias: Schema.String, seq: Schema.Number },
  Hidden: { seq: Schema.Number },
  CopyAsked: { alias: Schema.String },
  Copied: { alias: Schema.String },
})
type SecretsMessage = typeof SecretsMessage.Type

/**
 * Revealed values by reveal, outside the model and the message log: the model is what WebMCP and DevTools read, so a
 * value lives here and in its DOM node only, and leaves when its reveal hides. Reveal numbers are unique per page, so
 * two Secrets sections never read each other's.
 */
const onScreen = new Map<number, Redacted.Redacted<string>>()
const reveals = { last: 0 }

export class ReadSecrets extends Command.Service<ReadSecrets>()('secrets-settings/ReadSecrets', {
  args: { host: Schema.String, project: Schema.String },
  success: SecretsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ host, project }: { readonly host: string; readonly project: string }) =>
        readSecrets(onHost(client.invokeById, host), project).pipe(
          Effect.match({
            onSuccess: ([report, now]) => SecretsMessage.Loaded({ entries: report.secrets, problems: report.problems, now }),
            onFailure: error => SecretsMessage.Failed({ error: describeError(error) }),
          }),
        )
    }),
  )
}

/** The paired servers; no web-app plugin, or no server paired, leaves this machine the only one. */
export class LoadHosts extends Command.Service<LoadHosts>()('secrets-settings/LoadHosts', { args: {}, success: SecretsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invokeById('web.servers', {}).pipe(
          Effect.flatMap(decodeServers),
          Effect.map(answer => answer.servers.map(server => server.name)),
          Effect.orElseSucceed((): ReadonlyArray<string> => []),
          Effect.map(hosts => SecretsMessage.HostsLoaded({ hosts })),
        )
    }),
  )
}

export class LoadProjects extends Command.Service<LoadProjects>()('secrets-settings/LoadProjects', {
  args: { host: Schema.String },
  success: SecretsMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ host }: { readonly host: string }) => {
        const call = onHost(client.invokeById, host)
        return Effect.all(
          [
            call('projects.list', {}).pipe(
              Effect.flatMap(decodeProjects),
              Effect.map(answer => answer.projects.map(folder => ({ path: folder.path, name: folder.name }))),
              Effect.orElseSucceed((): ReadonlyArray<Folder> => []),
            ),
            call('runtime.info', {}).pipe(
              Effect.flatMap(decodeInfo),
              Effect.map(info => info.project ?? ''),
              Effect.orElseSucceed(() => ''),
            ),
          ],
          { concurrency: 'unbounded' },
        ).pipe(Effect.map(([projects, current]) => SecretsMessage.ProjectsLoaded({ projects, current })))
      }
    }),
  )
}

/** No models plugin: no provider to offer, and a plain Add secret still works. */
export class LoadProviders extends Command.Service<LoadProviders>()('secrets-settings/LoadProviders', { args: {}, success: SecretsMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invokeById('models.providers', {}).pipe(
          Effect.flatMap(decodeProviders),
          Effect.map(providers =>
            providers.flatMap(each => (typeof each.keyVariable === 'string' ? [{ id: each.id, label: each.label, keyVariable: each.keyVariable }] : [])),
          ),
          Effect.orElseSucceed((): ReadonlyArray<Provider> => []),
          Effect.map(providers => SecretsMessage.ProvidersLoaded({ providers })),
        )
    }),
  )
}

export class ForgetSecret extends Command.Service<ForgetSecret>()('secrets-settings/ForgetSecret', {
  args: { alias: Schema.String },
  success: SecretsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ alias }: { readonly alias: string }) =>
        client.invoke(secretsRemove, { alias, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => SecretsMessage.Removed(),
            onFailure: error => SecretsMessage.Denied({ error: describeError(error) }),
          }),
        )
    }),
  )
}

export class StoreSecret extends Command.Service<StoreSecret>()('secrets-settings/StoreSecret', {
  args: { alias: Schema.String, value: Schema.String, replace: Schema.Boolean },
  success: SecretsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly alias: string; readonly value: string; readonly replace: boolean }) => {
        const base = { alias: input.alias, value: Redacted.make(input.value) }
        return client.invoke(secretsSet, input.replace ? { ...base, replace: true } : base).pipe(
          Effect.match({
            onSuccess: () => SecretsMessage.Stored({ alias: input.alias }),
            onFailure: error => SecretsMessage.Refused({ error: describeError(error) }),
          }),
        )
      }
    }),
  )
}

export class RevealSecret extends Command.Service<RevealSecret>()('secrets-settings/RevealSecret', {
  args: { alias: Schema.String },
  success: SecretsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ alias }: { readonly alias: string }) =>
        client.invoke(secretsReveal, { alias }).pipe(
          Effect.match({
            onSuccess: revealed => {
              reveals.last += 1
              onScreen.set(reveals.last, revealed.value)
              return SecretsMessage.Revealed({ alias, seq: reveals.last })
            },
            onFailure: error => SecretsMessage.Denied({ error: describeError(error) }),
          }),
        )
    }),
  )
}

export class HideSecret extends Command.Service<HideSecret>()('secrets-settings/HideSecret', {
  args: { seq: Schema.Number },
  success: SecretsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ seq }: { readonly seq: number }) => Effect.as(Effect.sleep(`${revealSeconds} seconds`), SecretsMessage.Hidden({ seq }))),
  )
}

/** Copy reveals the value straight onto the clipboard: it is never drawn, and never kept. */
export class CopySecret extends Command.Service<CopySecret>()('secrets-settings/CopySecret', {
  args: { alias: Schema.String },
  success: SecretsMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ alias }: { readonly alias: string }) =>
        client.invoke(secretsReveal, { alias }).pipe(
          Effect.flatMap(revealed => copyText(Redacted.value(revealed.value))),
          Effect.match({
            onSuccess: copied => {
              if (!copied) return SecretsMessage.Denied({ error: 'This page cannot write the clipboard. Reveal the value and copy it by hand.' })
              toasts.show({ message: `Copied the value of secret:${alias}` })
              return SecretsMessage.Copied({ alias })
            },
            onFailure: error => SecretsMessage.Denied({ error: describeError(error) }),
          }),
        )
    }),
  )
}

const SecretsModel = Schema.Struct({
  entries: Schema.NullOr(Schema.Array(SecretEntry)),
  problems: Schema.Array(SecretProblem),
  now: Schema.Number,
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /** The filter typed above the list; matches the alias, its variable and where it is used. */
  query: Schema.String,
  form: Schema.NullOr(SecretForm),
  /** The alias whose removal is being asked about: nothing is deleted until a person confirms it. */
  pending: Schema.NullOr(Schema.String),
  /** The paired server the list is read from; `''` is this machine. Reveal, copy and edits work here only. */
  host: Schema.String,
  hosts: Schema.Array(Schema.String),
  /** The project folder whose config layer is read; `''` is the server's own. */
  project: Schema.String,
  projects: Schema.Array(Folder),
  /** The project the server itself runs in, read with the folders; `''` when it has none. */
  current: Schema.String,
  menu: MenuId,
  /** The providers Add for a provider… offers, read when the Add menu first opens; `null` until then. */
  providers: Schema.NullOr(Schema.Array(Provider)),
  scope: ScopeFilter,
  descending: Schema.Boolean,
  /** The alias on screen and its reveal: only that reveal's timer hides it. The value is in `onScreen`, never here. */
  revealed: Schema.NullOr(Schema.Struct({ alias: Schema.String, seq: Schema.Number })),
  revealing: Schema.NullOr(Schema.String),
})
type SecretsModel = typeof SecretsModel.Type

const scopeLabels: ReadonlyArray<readonly [ScopeFilter, string]> = [
  ['all', 'All'],
  ['project', 'Project'],
  ['global', 'Global'],
  ['local', 'Local'],
]

const scopeLabel = (scope: ScopeFilter) => scopeLabels.find(([each]) => each === scope)?.[1] ?? scope

const baseName = (folder: string) =>
  folder
    .replace(/[\\/]+$/u, '')
    .split(/[\\/]/u)
    .pop() ?? folder

const shownOf = (model: SecretsModel) => {
  const kept = (model.entries ?? []).filter(entry => matchesQuery(entry, model.query) && (model.scope === 'all' || entry.scopes.includes(model.scope)))
  return model.descending ? kept.toReversed() : kept
}

const forget = (model: SecretsModel) => {
  if (model.revealed !== null) onScreen.delete(model.revealed.seq)
}

const styles = {
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 1, color: 'fg' }),
  toolbar: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 0.75 }),
  menuWrap: css.class({ position: 'relative', display: 'flex', flex: '1 1 160px', minWidth: 0 }),
  menuTrigger: css.class({ width: '100%', justifyContent: 'flex-start', textAlign: 'start' }),
  menuLabel: css.class({ flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }),
  menuPanel: css.class({
    position: 'absolute',
    top: 'calc(100% + 4px)',
    left: 0,
    zIndex: '20',
    minWidth: '100%',
    maxWidth: 'min(420px, 90vw)',
    maxHeight: '280px',
    overflowY: 'auto',
    margin: 0,
    padding: 0.5,
    listStyle: 'none',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
  }),
  option: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    minHeight: '32px',
    paddingBlock: 0.5,
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[aria-selected="true"]': { backgroundColor: 'bg-active' },
  }),
  segmented: css.class({
    display: 'inline-flex',
    flexShrink: 0,
    gap: 0.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    overflow: 'hidden',
  }),
  segment: css.class({
    minHeight: '32px',
    minWidth: '32px',
    paddingInline: 1.25,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontSize: 'sm',
    cursor: 'pointer',
    '&[aria-pressed="true"]': { backgroundColor: 'bg-active', color: 'fg', fontWeight: 'semibold' },
  }),
  filter: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: '100%',
    boxSizing: 'border-box',
    minHeight: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    color: 'fg-muted',
  }),
  filterInput: css.class({
    flex: '1 1 auto',
    minWidth: 0,
    minHeight: '32px',
    border: 'none',
    backgroundColor: 'transparent',
    color: 'fg',
    outline: 'none',
  }),
  table: css.class({ borderWidth: '1px', borderStyle: 'solid', borderColor: 'border' }),
  headerRow: css.class({
    display: 'flex',
    alignItems: 'center',
    columnGap: 1.5,
    height: '36px',
    paddingInline: 1.5,
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'sm',
    fontWeight: 'medium',
  }),
  // A pane too tight for the columns keeps only Name in the header: each row folds to two lines under it.
  headerExtra: css.class({ phone: { display: 'none' }, paneTable: { display: 'none' } }),
  sort: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    padding: 0,
    border: 'none',
    backgroundColor: 'transparent',
    color: 'inherit',
    cursor: 'pointer',
  }),
  list: css.class({ listStyle: 'none', margin: 0, padding: 0 }),
  row: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    rowGap: 0.75,
    columnGap: 1.5,
    paddingBlock: 1,
    paddingInline: 1.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    // Vercel's and 1Password's narrow lists: name and actions on the first line, where it is used and the value under it.
    paneTable: { display: 'grid', gridTemplateColumns: 'minmax(0, 1fr) auto', gridTemplateAreas: '"name actions" "used value"', rowGap: 0.25 },
  }),
  nameColumn: css.class({ flex: '3 1 166px', minWidth: 0, paneTable: { gridArea: 'name' } }),
  usedColumn: css.class({ flex: '2 1 190px', minWidth: 0, paneTable: { gridArea: 'used' } }),
  valueColumn: css.class({ flex: '0 0 136px', minWidth: 0, paneTable: { gridArea: 'value', justifySelf: 'end' } }),
  actionsColumn: css.class({
    display: 'flex',
    gap: 0.25,
    justifyContent: 'flex-end',
    marginLeft: 'auto',
    flex: '0 0 auto',
    paneTable: { gridArea: 'actions' },
  }),
  mask: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    maxWidth: '100%',
    minHeight: '32px',
    paddingInline: 1,
    border: 'none',
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
  }),
  dots: css.class({ fontFamily: 'mono', $raw: { letterSpacing: '0.2em' }, fontSize: 'xs' }),
  revealed: css.class({
    display: 'block',
    maxWidth: '100%',
    paddingBlock: 0.5,
    paddingInline: 1,
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
    wordBreak: 'break-all',
    userSelect: 'all',
  }),
  question: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, flex: '1 1 100%', gridColumn: '1 / -1' }),
  questionText: css.class({ margin: 0, flex: '1 1 240px', fontSize: 'sm' }),
  empty: css.class({ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 1, margin: 0, padding: 1.5, color: 'fg-muted', fontSize: 'sm' }),
  adding: css.class({ paddingBlock: 1, paddingInline: 1.5 }),
  split: css.class({ position: 'relative', display: 'inline-flex', alignSelf: 'flex-start' }),
  splitMain: css.class({ borderTopRightRadius: 0, borderBottomRightRadius: 0 }),
  splitMore: css.class({ $raw: { marginLeft: '-1px' }, borderTopLeftRadius: 0, borderBottomLeftRadius: 0 }),
  providerVariable: css.class({ fontFamily: 'mono', color: 'fg-muted', fontSize: 'xs', whiteSpace: 'nowrap' }),
  muted: css.class({ padding: 1, color: 'fg-muted', fontSize: 'sm' }),
}

const SecretsDef = Html.component({ name: 'SecretsSettings', model: SecretsModel, message: SecretsMessage, events: IslandEvents })

const reading = (model: SecretsModel) => ReadSecrets.make({ host: model.host, project: model.project })

/** An icon-only row action; a disabled one keeps its name and says why in its tooltip (dshfiles' blocked hint). */
const iconAction = SecretsDef.fragment(
  (
    h,
    options: {
      readonly icon: 'copy' | 'pencil' | 'trash' | 'refresh'
      readonly label: string
      readonly why: string | undefined
      readonly marker: readonly [string, string]
      readonly message: SecretsMessage
    },
  ) =>
    h.button
      .attr('type', 'button')
      .attr(options.marker[0], options.marker[1])
      .attr('aria-label', options.label)
      .attr('data-tip', options.why ?? options.label)
      .attr('disabled', options.why === undefined ? undefined : '')
      .class(buttonClasses.iconSm)
      .on('click', options.message)
      .children(secretIcon(h, options.icon)),
)

/** A toolbar menu (dshfiles' machine select and folder picker): a trigger, and the choices under it while open. */
const toolbarMenu = SecretsDef.fragment(
  (
    h,
    model: SecretsModel,
    options: {
      readonly id: 'host' | 'project'
      readonly icon: 'monitor' | 'folder'
      readonly label: string
      readonly title: string
      readonly current: string
      readonly text: string
      readonly choices: ReadonlyArray<{ readonly value: string; readonly label: string; readonly title?: string }>
      readonly pick: (value: string) => SecretsMessage
    },
  ) =>
    h.div.class(styles.menuWrap).children(
      h.button
        .attr('type', 'button')
        .attr(`data-secrets-${options.id}`, options.current)
        .attr('aria-haspopup', 'listbox')
        .attr('aria-expanded', String(model.menu === options.id))
        .attr('aria-label', options.label)
        .attr('data-tip', options.title)
        .class(classes(buttonClasses.secondarySm, styles.menuTrigger))
        .on('click', SecretsMessage.MenuToggled({ menu: options.id }))
        .children(secretIcon(h, options.icon), h.span.class(styles.menuLabel).children(options.text), secretIcon(h, 'chevronDown')),
      model.menu !== options.id
        ? []
        : h.ul
            .attr('role', 'listbox')
            .attr('aria-label', options.label)
            .class(styles.menuPanel)
            .children(
              ...options.choices.map(choice =>
                h.li.key(choice.value).children(
                  h.button
                    .attr('type', 'button')
                    .attr('role', 'option')
                    .attr('aria-selected', String(choice.value === options.current))
                    .attr(`data-secrets-${options.id}-option`, choice.value)
                    .attr('data-tip', choice.title ?? choice.label)
                    .class(styles.option)
                    .on('click', options.pick(choice.value))
                    .children(h.span.class(styles.menuLabel).children(choice.label)),
                ),
              ),
            ),
    ),
)

const toolbar = SecretsDef.fragment((h, model: SecretsModel) => {
  const folder = model.projects.find(each => each.path === model.project)
  const serverOwn = model.current === '' ? '' : `${baseName(model.current)} (server’s)`
  return h.div.class(classes(styles.toolbar, phoneTargets)).children(
    toolbarMenu(h, model, {
      id: 'host',
      icon: 'monitor',
      label: 'Machine',
      title: 'The machine whose secrets are listed: this one, or a paired server',
      current: model.host,
      text: model.host === '' ? 'This machine' : model.host,
      choices: [{ value: '', label: 'This machine' }, ...model.hosts.map(host => ({ value: host, label: host }))],
      pick: host => SecretsMessage.HostPicked({ host }),
    }),
    toolbarMenu(h, model, {
      id: 'project',
      icon: 'folder',
      label: 'Project folder',
      title: folder?.path ?? 'The project whose config layer is read',
      current: model.project,
      text: folder?.name ?? (model.project !== '' ? model.project : serverOwn === '' ? 'Choose a project folder…' : serverOwn),
      choices: [
        {
          value: '',
          label: serverOwn === '' ? 'No project' : serverOwn,
          title: model.current === '' ? 'Global and local secrets only' : model.current,
        },
        ...model.projects.filter(each => each.path !== model.current).map(each => ({ value: each.path, label: each.name, title: each.path })),
      ],
      pick: project => SecretsMessage.ProjectPicked({ project }),
    }),
    h.div
      .attr('role', 'group')
      .attr('aria-label', 'Scope')
      .class(styles.segmented)
      .children(
        ...scopeLabels.map(([scope, label]) =>
          h.button
            .key(scope)
            .attr('type', 'button')
            .attr('data-secrets-scope', scope)
            .attr('aria-pressed', String(model.scope === scope))
            .class(styles.segment)
            .on('click', SecretsMessage.Scoped({ scope }))
            .children(label),
        ),
      ),
    iconAction(h, {
      icon: 'refresh',
      label: model.busy ? 'Refreshing…' : 'Refresh',
      why: undefined,
      marker: ['data-secrets-refresh', ''],
      message: SecretsMessage.Refreshed(),
    }),
  )
})

const valueCell = SecretsDef.fragment((h, model: SecretsModel, entry: SecretEntry) => {
  const revealed = model.revealed?.alias === entry.alias ? model.revealed : null
  if (revealed !== null) {
    const value = onScreen.get(revealed.seq)
    return h.code
      .attr('data-secret-revealed', entry.alias)
      .attr('data-webmcp-sensitive', '')
      .attr('tabindex', '0')
      .attr('aria-label', `Value of secret:${entry.alias}`)
      .attr('data-tip', `Hides in ${revealSeconds} s, or press Escape`)
      .class(styles.revealed)
      .on('keydown', ({ key }) => (key === 'Escape' ? SecretsMessage.Hidden({ seq: revealed.seq }) : undefined))
      .on('blur', SecretsMessage.Hidden({ seq: revealed.seq }))
      .children(value === undefined ? '' : Redacted.value(value))
  }
  if (entry.state === 'missing')
    return h.button
      .attr('type', 'button')
      .attr('data-secret-set', entry.alias)
      .attr('aria-label', `Set secret:${entry.alias}`)
      .class(buttonClasses.secondarySm)
      .on('click', SecretsMessage.Opened({ alias: entry.alias, replace: false }))
      .children('Set value…')
  if (model.revealing === entry.alias) return h.span.attr('role', 'status').class(entryStyles.meta).children('Revealing…')
  const dots = h.span.attr('aria-hidden', 'true').class(styles.dots).children('••••••••••')
  if (model.host !== '')
    return h.span.attr('data-tip', 'Reveal works on this machine only').attr('aria-label', 'Hidden value').class(styles.mask).children(dots)
  return h.button
    .attr('type', 'button')
    .attr('data-secret-reveal', entry.alias)
    .attr('aria-label', `Reveal secret:${entry.alias}`)
    .attr('data-tip', `Reveal for ${revealSeconds} s`)
    .class(styles.mask)
    .on('click', SecretsMessage.RevealAsked({ alias: entry.alias }))
    .children(dots, secretIcon(h, 'eye'))
})

const actionsCell = SecretsDef.fragment((h, model: SecretsModel, entry: SecretEntry) => {
  const remote = model.host === '' ? undefined : 'Copy, edit and delete work on this machine only'
  return h.div.class(styles.actionsColumn).children(
    iconAction(h, {
      icon: 'copy',
      label: `Copy the value of secret:${entry.alias}`,
      why: remote ?? (entry.state === 'missing' ? 'Nothing to copy: no value is set' : undefined),
      marker: ['data-secret-copy', entry.alias],
      message: SecretsMessage.CopyAsked({ alias: entry.alias }),
    }),
    iconAction(h, {
      icon: 'pencil',
      label: entry.state === 'missing' ? `Set secret:${entry.alias}` : `Replace secret:${entry.alias}`,
      why: remote,
      marker: ['data-secret-replace', entry.alias],
      message: SecretsMessage.Opened({ alias: entry.alias, replace: entry.state === 'set' }),
    }),
    iconAction(h, {
      icon: 'trash',
      label: entry.store === null ? `Remove secret:${entry.alias}` : `Remove secret:${entry.alias} from ${entry.store}`,
      why: remote ?? (entry.store === null ? 'Nothing is stored for it' : undefined),
      marker: ['data-secret-remove', entry.alias],
      message: SecretsMessage.Asked({ alias: entry.alias }),
    }),
  )
})

const removeQuestion = SecretsDef.fragment((h, entry: SecretEntry) =>
  h.div
    .attr('data-secret-remove-confirm', entry.alias)
    .class(styles.question)
    .children(
      h.p
        .class(styles.questionText)
        .children(`Remove the stored key for secret:${entry.alias} from ${entry.store ?? 'its store'}? A config that writes it will read it as missing.`),
      h.button
        .attr('type', 'button')
        .attr('data-secret-remove-confirmed', entry.alias)
        .attr('aria-label', `Confirm removing secret:${entry.alias}`)
        .class(buttonClasses.danger)
        .on('click', SecretsMessage.Confirmed({ alias: entry.alias }))
        .children('Remove it'),
      h.button
        .attr('type', 'button')
        .attr('data-secret-keep', entry.alias)
        .attr('aria-label', `Keep secret:${entry.alias}`)
        .class(buttonClasses.ghostSm)
        .on('click', SecretsMessage.Kept())
        .children('Keep'),
    ),
)

const formOf = SecretsDef.fragment((h, model: SecretsModel, form: SecretForm) =>
  secretFormView(h, {
    form,
    saving: model.busy,
    onName: alias => SecretsMessage.Named({ alias }),
    onValue: value => SecretsMessage.Typed({ value }),
    onSubmit: SecretsMessage.Submitted(),
    onCancel: SecretsMessage.FormClosed(),
  }),
)

const secretRow = SecretsDef.fragment((h, model: SecretsModel, entry: SecretEntry) => {
  const form = model.form
  const meta = [entry.variable, ...entry.scopes].join(' · ')
  return h.li
    .key(entry.alias)
    .attr('data-secret-alias', entry.alias)
    .attr('data-secret-store', entry.store ?? '')
    .attr('data-secret-state', entry.state)
    .attr('data-secret-scopes', entry.scopes.join(' '))
    .class(classes(styles.row, phoneTargets))
    .children(
      h.div
        .class(classes(styles.nameColumn, entryStyles.stack))
        .children(entryHead(h, entry), h.span.attr('data-secret-meta', '').attr('data-tip', meta).class(entryStyles.line).children(meta)),
      h.div.class(classes(styles.usedColumn, entryStyles.stack)).children(usesLine(h, entry, entryStyles.used), timesLine(h, entry, model.now)),
      h.div.class(styles.valueColumn).children(valueCell(h, model, entry)),
      model.pending === entry.alias ? removeQuestion(h, entry) : actionsCell(h, model, entry),
      form !== null && !form.adding && form.alias === entry.alias ? formOf(h, model, form) : [],
    )
})

const secretTable = SecretsDef.fragment((h, model: SecretsModel, shown: ReadonlyArray<SecretEntry>) =>
  h.div.class(styles.table).children(
    h.div
      .attr('aria-hidden', 'true')
      .class(styles.headerRow)
      .children(
        h.div.class(styles.nameColumn).children(
          h.button
            .attr('type', 'button')
            .attr('data-secrets-sort', model.descending ? 'descending' : 'ascending')
            .attr('aria-label', `Sort by name, ${model.descending ? 'Z to A' : 'A to Z'}`)
            .class(styles.sort)
            .on('click', SecretsMessage.Sorted())
            .children('Name', h.span.attr('data-sort-glyph', model.descending ? 'down' : 'up').children(model.descending ? '↓' : '↑')),
        ),
        h.div.class(classes(styles.usedColumn, styles.headerExtra)).children('Used by'),
        h.div.class(classes(styles.valueColumn, styles.headerExtra)).children('Value'),
      ),
    h.ul
      .attr('aria-label', 'Secrets')
      .class(styles.list)
      .children(...shown.map(entry => secretRow(h, model, entry))),
  ),
)

const emptyView = SecretsDef.fragment((h, model: SecretsModel, entries: ReadonlyArray<SecretEntry>) => {
  if (entries.length === 0 && model.problems.length === 0)
    return h.div
      .attr('data-secrets-empty', '')
      .class(classes(styles.table, styles.empty))
      .children(
        model.host === '' ? 'No secret yet. Add one, then use secret:NAME wherever a setting asks for a key.' : `${model.host} references no secret.`,
        model.host === ''
          ? h.button
              .attr('type', 'button')
              .class(buttonClasses.secondarySm)
              .on('click', SecretsMessage.Opened({ alias: '', replace: false }))
              .children('Add secret')
          : [],
      )
  const query = model.query.trim()
  return h.div
    .attr('data-secrets-empty', 'filtered')
    .class(classes(styles.table, styles.empty))
    .children(
      query === '' ? `No ${scopeLabel(model.scope).toLowerCase()} secret.` : `No secret matches “${query}”.`,
      h.button
        .attr('type', 'button')
        .attr('data-secrets-clear', '')
        .class(buttonClasses.secondarySm)
        .on('click', SecretsMessage.Cleared())
        .children('Clear filters'),
    )
})

/** The Add menu's first row: it swaps the list for the providers instead of closing. */
const providerStep = 'provider'

/** GitHub's split "Add secret ▾": the button adds a blank secret, the chevron offers Add for a provider… */
const addMenu = SecretsDef.fragment((h, model: SecretsModel) => {
  const providers = (model.providers ?? []).toSorted((left, right) => left.label.localeCompare(right.label))
  const items =
    model.menu === 'provider'
      ? providers.map(provider => ({ value: provider.keyVariable, label: provider.label }))
      : [{ value: providerStep, label: 'Add for a provider…' }]
  return h.div.class(classes(styles.split, phoneTargets)).children(
    h.button
      .attr('type', 'button')
      .attr('data-secrets-add', '')
      .class(classes(buttonClasses.secondarySm, styles.splitMain))
      .on('click', SecretsMessage.Opened({ alias: '', replace: false }))
      .children(secretIcon(h, 'plus'), 'Add secret'),
    Menu(h, {
      key: 'secrets-add',
      props: { open: model.menu === 'add' || model.menu === 'provider', id: 'secrets-add', items, side: 'top', align: 'end' },
      onEmit: {
        Picked: ({ value }) => (value === providerStep ? SecretsMessage.MenuToggled({ menu: 'provider' }) : SecretsMessage.AddingFor({ alias: value })),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: () => undefined,
        RequestedOpen: () => SecretsMessage.MenuToggled({ menu: 'add' }),
        RequestedClose: () => SecretsMessage.MenuToggled({ menu: '' }),
      },
      view: (menu: MenuParts) =>
        h.span.children(
          menu
            .trigger({ element: h.button })
            .attr('type', 'button')
            .attr('data-secrets-add-menu', '')
            .attr('aria-label', 'More ways to add a secret')
            .attr('data-tip', 'More ways to add a secret')
            .class(classes(buttonClasses.secondarySm, styles.splitMore))
            .children(secretIcon(h, 'chevronDown')),
          menu.positioner(h.div.class(headerChip.positioner)).children(
            model.menu === 'provider'
              ? menu
                  .popup(h.div.class(headerChip.popup))
                  .attr('aria-label', 'Add for a provider')
                  .children(
                    ...providers.map(provider =>
                      menu
                        .item({ element: h.div.key(provider.id), value: provider.keyVariable })
                        .attr('data-secrets-provider-option', provider.id)
                        .attr('data-tip', `New secret ${provider.keyVariable}`)
                        .class(headerChip.entry)
                        .children(
                          h.span.class(styles.menuLabel).children(provider.label),
                          h.span.class(styles.providerVariable).children(provider.keyVariable),
                        ),
                    ),
                    model.providers === null
                      ? h.div.attr('role', 'status').class(styles.muted).children('Loading providers…')
                      : providers.length === 0
                        ? h.div.class(styles.muted).children('No provider reads a key here.')
                        : [],
                  )
              : menu
                  .popup(h.div.class(headerChip.popup))
                  .attr('aria-label', 'Add secret')
                  .children(
                    menu
                      .item({ element: h.div, value: providerStep, closeOnClick: false })
                      .attr('data-secrets-add-provider', '')
                      .class(headerChip.entry)
                      .children(h.span.class(styles.menuLabel).children('Add for a provider…')),
                  ),
          ),
        ),
    }),
  )
})

const initial: SecretsModel = {
  entries: null,
  problems: [],
  now: 0,
  busy: true,
  error: null,
  query: '',
  form: null,
  pending: null,
  host: '',
  hosts: [],
  project: '',
  projects: [],
  current: '',
  menu: '',
  providers: null,
  scope: 'all',
  descending: false,
  revealed: null,
  revealing: null,
}

export const SecretsSettingsNoDeps = SecretsDef.make({
  init: $ => $.set(initial).run(ReadSecrets.make({ host: '', project: '' }), LoadHosts.make({}), LoadProjects.make({ host: '' })),
  update: {
    Loaded: ($, { entries, problems, now }) => $.evolve({ entries: [...entries], problems: [...problems], now, busy: false, error: null }),
    Failed: ($, { error }) => $.evolve({ busy: false, error }),
    Refreshed: $ => ($.model.busy ? $.evolve({}) : $.evolve({ busy: true, error: null }).run(reading($.model))),
    HostsLoaded: ($, { hosts }) => $.evolve({ hosts: [...hosts] }),
    ProjectsLoaded: ($, { projects, current }) => $.evolve({ projects: [...projects], current }),
    MenuToggled: ($, { menu }) => {
      const next = $.evolve({ menu: $.model.menu === menu ? '' : menu })
      return menu === 'add' && $.model.providers === null ? next.run(LoadProviders.make({})) : next
    },
    ProvidersLoaded: ($, { providers }) => $.evolve({ providers: [...providers] }),
    AddingFor: ($, { alias }) => {
      const entry = ($.model.entries ?? []).find(each => each.alias === alias)
      const form: SecretForm =
        entry === undefined
          ? { alias, value: '', adding: true, replace: false, error: null }
          : { alias, value: '', adding: false, replace: entry.state === 'set', error: null }
      return $.evolve({ menu: '', pending: null, form })
    },
    HostPicked: ($, { host }) => {
      forget($.model)
      const next: SecretsModel = {
        ...$.model,
        host,
        project: '',
        projects: [],
        current: '',
        menu: '',
        busy: true,
        error: null,
        revealed: null,
        form: null,
        pending: null,
      }
      return $.set(next).run(reading(next), LoadProjects.make({ host }))
    },
    ProjectPicked: ($, { project }) => {
      const next: SecretsModel = { ...$.model, project, menu: '', busy: true, error: null }
      return $.set(next).run(reading(next))
    },
    Scoped: ($, { scope }) => $.evolve({ scope }),
    Sorted: $ => $.evolve({ descending: !$.model.descending }),
    Filtered: ($, { query }) => $.evolve({ query }),
    Cleared: $ => $.evolve({ query: '', scope: 'all' }),
    Asked: ($, { alias }) => $.evolve({ pending: alias, form: null }),
    Kept: $ => $.evolve({ pending: null }),
    Confirmed: ($, { alias }) => $.evolve({ pending: null, busy: true, error: null }).run(ForgetSecret.make({ alias })),
    Removed: $ => $.evolve({ busy: true, error: null }).run(reading($.model)),
    Denied: ($, { error }) => $.evolve({ busy: false, revealing: null, error }),
    Opened: ($, { alias, replace }) => $.evolve({ pending: null, form: { alias, value: '', adding: alias === '', replace, error: null } }),
    Named: ($, { alias }) => ($.model.form === null ? $.evolve({}) : $.evolve({ form: { ...$.model.form, alias: alias.toUpperCase(), error: null } })),
    Typed: ($, { value }) => ($.model.form === null ? $.evolve({}) : $.evolve({ form: { ...$.model.form, value, error: null } })),
    FormClosed: $ => $.evolve({ form: null }),
    Submitted: $ => {
      const form = $.model.form
      if (form === null) return $.evolve({})
      const problem = formProblem(form)
      if (problem !== null) return $.evolve({ form: { ...form, error: problem } })
      return $.evolve({ busy: true, error: null }).run(StoreSecret.make({ alias: form.alias, value: form.value, replace: form.replace }))
    },
    Stored: $ => $.evolve({ form: null, busy: true, error: null }).run(reading($.model)),
    Refused: ($, { error }) => $.evolve({ busy: false, form: $.model.form === null ? null : { ...$.model.form, error } }),
    RevealAsked: ($, { alias }) =>
      $.model.host !== '' || $.model.revealing !== null
        ? $.evolve({})
        : $.evolve({ revealing: alias, revealed: null, error: null }).run(RevealSecret.make({ alias })),
    Revealed: ($, { alias, seq }) => {
      forget($.model)
      return $.evolve({ revealing: null, revealed: { alias, seq } }).run(HideSecret.make({ seq }))
    },
    Hidden: ($, { seq }) => {
      if ($.model.revealed?.seq !== seq) return $.evolve({})
      onScreen.delete(seq)
      return $.evolve({ revealed: null })
    },
    CopyAsked: ($, { alias }) => ($.model.host !== '' ? $.evolve({}) : $.evolve({ error: null }).run(CopySecret.make({ alias }))),
    Copied: $ => $.evolve({}),
  },
  view: (h, model) => {
    const entries = model.entries
    const shown = entries === null ? [] : shownOf(model)
    const form = model.form
    const adding = form !== null && form.adding
    return h.section
      .attr('data-secrets-settings', entries === null ? 'loading' : 'loaded')
      .attr('aria-label', 'Secrets')
      .attr('aria-busy', String(model.busy))
      .class(styles.section)
      .on('keydown', ({ key }) => {
        if (key !== 'Escape') return undefined
        if (model.menu !== '') return SecretsMessage.MenuToggled({ menu: '' })
        return model.revealed !== null ? SecretsMessage.Hidden({ seq: model.revealed.seq }) : undefined
      })
      .children(
        PanelParts.header(h, { title: 'Secrets', count: entries === null ? undefined : entries.length }),
        toolbar(h, model),
        h.label.class(classes(styles.filter, phoneTargets)).children(
          secretIcon(h, 'search'),
          h.input
            .attr('type', 'search')
            .attr('data-secrets-filter', '')
            .attr('aria-label', 'Filter secrets')
            .attr('placeholder', 'Filter by name, variable or setting')
            .class(styles.filterInput)
            .value(model.query)
            .on('input', ({ value }) => SecretsMessage.Filtered({ query: value })),
        ),
        model.error === null ? [] : h.p.attr('role', 'alert').class(entryStyles.alert).children(model.error),
        ...model.problems.map(problem =>
          h.p
            .key(problem.source)
            .attr('role', 'alert')
            .attr('data-secret-problem', problem.source)
            .class(entryStyles.alert)
            .children(`${problem.source} could not be read: ${problem.problem}. ${problem.hint}`),
        ),
        entries === null
          ? model.busy
            ? h.p.attr('role', 'status').class(classes(styles.table, styles.empty)).children('Loading secrets…')
            : []
          : shown.length === 0
            ? emptyView(h, model, entries)
            : secretTable(h, model, shown),
        adding ? h.div.class(classes(styles.table, styles.adding)).children(formOf(h, model, form)) : [],
        model.host !== '' || adding ? [] : addMenu(h, model),
      )
  },
})

export const SecretsSettings = SecretsSettingsNoDeps.pipe(
  Component.provide([
    ReadSecrets.layer,
    LoadHosts.layer,
    LoadProjects.layer,
    LoadProviders.layer,
    ForgetSecret.layer,
    StoreSecret.layer,
    RevealSecret.layer,
    HideSecret.layer,
    CopySecret.layer,
  ]),
)

export default { component: SecretsSettings, events: IslandEvents } satisfies IslandModule
