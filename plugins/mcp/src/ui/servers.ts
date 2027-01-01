import { Command, Component, Mount, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button, Popover } from '@effect/ui-kit'
import { secretsList } from '@notrecode/runtime-contracts/secrets'
import {
  ServerConfig,
  ServerConfigReport,
  type ServerProblem,
  ServerStatus,
  mcpServersAdd,
  mcpServersConfig,
  mcpServersDisable,
  mcpServersEnable,
  mcpServersList,
  mcpServersSignIn,
  mcpServersRefresh,
  mcpServersRemove,
  mcpSignInCallbackPath,
  mcpSignInChannel,
  McpSignInAnswer,
} from '../contracts/servers.ts'
import { Effect, Layer, Option, Schema, Stream } from 'effect'
import { classes, inlineError, phoneTargets, settingsNote, settingsPanel, srOnly, truncate } from '@notrecode/web-plugin/design'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandParams, type IslandModule } from '@notrecode/web-plugin'
import { describeError } from '@notrecode/web-plugin/errors'
import { openLink } from '@notrecode/web-plugin/open-link'
import { PageAddress } from '@notrecode/web-plugin/page-address'
import { KernelClient } from '@notrecode/web-plugin/client'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { PanelParts, panelIcons } from '@notrecode/web-plugin/panel'
import { switchControl } from '@notrecode/web-plugin/switch'
import { type FormField, ServerForm, ServerModel } from './server-model.ts'
import { mcpServersSettingsSection } from '../ui-metadata.ts'

/**
 * MCP servers, as dshfiles' quick panel draws them (`<dshfiles>/plugins/@dshfiles/mcp-servers/src/mcp-quick-panel.tsx`,
 * owner round 35 item 7, `plugins/mcp/README.md`): a header with what is connected, a search,
 * the servers failed first (a 32 px transport glyph, the name, one status line, the fix that matches, a ⋯ that opens the
 * details with Edit and Remove), and a footer with Refresh, Manage and Add server.
 *
 * One component, two places (golden rule 15): Settings › MCP servers draws it in the page, and the composer's
 * `/mcp-servers` hangs it above the message box (`thread.composer.popover`), where the slot's `anchor` param names the
 * composer card the kit's Popover places it against. Add and Edit replace the list in place, Raycast's push, so the draft
 * under the popover never moves: a form whose credentials are `secret:` references only, whose Save and connect says what
 * it runs, and whose answer is the connection's result, tools or error. Removal asks the page dialog first.
 */

export const McpServersMessage = UiSchema.TaggedEnum({
  Loaded: { servers: Schema.Array(ServerStatus) },
  Refreshed: { servers: Schema.Array(ServerStatus) },
  ClickedReconnect: { name: Schema.String },
  ClickedSwitch: { name: Schema.String, enabled: Schema.Boolean },
  Switched: { server: ServerStatus },
  ClickedRefresh: {},
  ClickedRemove: { name: Schema.String },
  CancelledRemove: {},
  ConfirmedRemove: { name: Schema.String },
  Removed: { name: Schema.String },
  Failed: { message: Schema.String },
  Searched: { value: Schema.String },
  ToggledDetails: { name: Schema.String },
  /** Sign in, the CLI's `notre mcp sign-in <name>` from the page: mcp.servers.signIn, then the provider's page in a tab. */
  ClickedSignIn: { name: Schema.String },
  SignInStarted: { name: Schema.String, url: Schema.String, state: Schema.String },
  SignInOpened: {},
  /** The sign-in came back and the server no longer asks for one: the rows are what the pool reports now. */
  SignedIn: { name: Schema.String, servers: Schema.Array(ServerStatus) },
  SignInFailed: { name: Schema.String, message: Schema.String },
  ClickedAdd: {},
  ClickedEdit: { name: Schema.String },
  LoadedConfig: { report: ServerConfigReport },
  ChangedField: { field: Schema.Literals(['name', 'commandLine', 'cwd', 'url']), value: Schema.String },
  ChoseTransport: { transport: Schema.Literals(['stdio', 'http']) },
  ChangedRow: { index: Schema.Int, name: Schema.String, reference: Schema.String },
  AddedRow: {},
  RemovedRow: { index: Schema.Int },
  ClickedSave: {},
  Saved: { server: ServerStatus },
  ClickedBack: {},
  ClickedManage: {},
  /** The popover asked to close (Escape, a press outside, ✕). */
  Dismissed: {},
  GotAnchor: { anchor: Schema.String },
  GotAliases: { aliases: Schema.Array(Schema.String) },
})
type McpServersMessage = typeof McpServersMessage.Type

const answered = <A>(onSuccess: (answer: A) => McpServersMessage) =>
  Effect.match({ onSuccess, onFailure: (error: unknown) => McpServersMessage.Failed({ message: describeError(error) }) })

/** `mcp.servers.list`: the configured servers, connected or not, with the operations their tools registered. */
export class LoadServers extends Command.Service<LoadServers>()('mcp-servers-island/LoadServers', {
  args: {},
  success: McpServersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => client.invoke(mcpServersList, {}).pipe(answered(servers => McpServersMessage.Loaded({ servers })))
    }),
  )
}

/** `mcp.servers.refresh` on one server: reconnect it and register its tools again; it answers every server's state. */
export class ReconnectServer extends Command.Service<ReconnectServer>()('mcp-servers-island/ReconnectServer', {
  args: { name: Schema.String },
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(mcpServersRefresh, { name }).pipe(answered(servers => McpServersMessage.Refreshed({ servers })))
    }),
  )
}

/** `mcp.servers.enable` / `mcp.servers.disable`: the switch, whose answer is how the server stands now. */
export class SwitchServer extends Command.Service<SwitchServer>()('mcp-servers-island/SwitchServer', {
  args: { name: Schema.String, enabled: Schema.Boolean },
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly name: string; readonly enabled: boolean }) =>
        client
          .invoke(input.enabled ? mcpServersEnable : mcpServersDisable, { name: input.name })
          .pipe(answered((server: ServerStatus) => McpServersMessage.Switched({ server })))
    }),
  )
}

/** `mcp.servers.refresh` with no name: every server, the connected ones included. */
export class RefreshServers extends Command.Service<RefreshServers>()('mcp-servers-island/RefreshServers', {
  args: {},
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => client.invoke(mcpServersRefresh, {}).pipe(answered(servers => McpServersMessage.Refreshed({ servers })))
    }),
  )
}

/**
 * The runtime's own callback for the provider to come back to: on the server this page names in its meta tag (a dev page
 * is served by Vite, the runtime elsewhere), else this page's origin, which `notre serve` shares with the runtime.
 */
const signInCallbackUrl = (): string => {
  const server = typeof document === 'undefined' ? '' : (document.querySelector('meta[name="notrecode-server"]')?.getAttribute('content') ?? '')
  return server !== '' && URL.canParse(mcpSignInCallbackPath, server) ? new URL(mcpSignInCallbackPath, server).href : PageAddress.of(mcpSignInCallbackPath)
}

/**
 * `mcp.servers.signIn`, what `notre mcp sign-in <name>` runs first, with this server's own callback as the redirect: the
 * provider's page comes back to `<server>/mcp/oauth/callback`, which finishes the sign-in (mcp.servers.signInComplete).
 */
export class StartSignIn extends Command.Service<StartSignIn>()('mcp-servers-island/StartSignIn', {
  args: { name: Schema.String },
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(mcpServersSignIn, { name, redirectUri: signInCallbackUrl() }).pipe(
          Effect.match({
            onSuccess: started => McpServersMessage.SignInStarted({ name, url: started.authorizationUrl, state: started.state }),
            onFailure: error => McpServersMessage.SignInFailed({ name, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The provider's sign-in page in a new tab, as a pressed link opens it; the details keep the link when a browser blocks it. */
export const OpenSignInPage = Command.make('mcp-servers-island/OpenSignInPage', { args: { url: Schema.String } }, ({ url }) =>
  Effect.sync(() => {
    openLink(url)
    return McpServersMessage.SignInOpened()
  }),
)

type Heard = { readonly _tag: 'Answer'; readonly failure: string | null } | { readonly _tag: 'Back' }

/** The next sign of the sign-in tab: its callback page's note (same origin), or this page shown again (another browser). */
const nextReturn = (state: string) =>
  Effect.callback<Heard>(resume => {
    const channel = typeof BroadcastChannel === 'undefined' ? null : new BroadcastChannel(mcpSignInChannel)
    const back = () => {
      if (globalThis.document?.visibilityState !== 'hidden') resume(Effect.succeed<Heard>({ _tag: 'Back' }))
    }
    if (channel !== null)
      channel.onmessage = (event: MessageEvent) => {
        const answer = Schema.decodeUnknownOption(McpSignInAnswer)(event.data)
        if (Option.isSome(answer) && answer.value.state === state) resume(Effect.succeed<Heard>({ _tag: 'Answer', failure: answer.value.failure }))
      }
    globalThis.addEventListener('focus', back)
    globalThis.document?.addEventListener('visibilitychange', back)
    return Effect.sync(() => {
      channel?.close()
      globalThis.removeEventListener('focus', back)
      globalThis.document?.removeEventListener('visibilitychange', back)
    })
  })

const signInMinutes = 10

/**
 * Waits for the sign-in tab, never on a clock: each time its callback answers, the server's kernel changes (a finished
 * sign-in reloads it with the server's tools, whatever browser the tab was in) or this page is shown again, reads
 * `mcp.servers.list`; the row is done once the server no longer asks for a sign-in. Ten minutes is how long
 * mcp.servers.signIn keeps the sign-in waiting.
 */
export class AwaitSignIn extends Command.Service<AwaitSignIn>()('mcp-servers-island/AwaitSignIn', {
  args: { name: Schema.String, state: Schema.String },
  success: McpServersMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name, state }: { readonly name: string; readonly state: string }) =>
        Effect.gen(function* () {
          while (true) {
            const reloaded = client.generations.pipe(Stream.drop(1), Stream.take(1), Stream.runDrain, Effect.as<Heard>({ _tag: 'Back' }))
            const heard = yield* Effect.raceFirst(nextReturn(state), reloaded)
            if (heard._tag === 'Answer' && heard.failure !== null) return McpServersMessage.SignInFailed({ name, message: heard.failure })
            const servers = yield* client.invoke(mcpServersList, {})
            const row = servers.find(server => server.name === name)
            if (heard._tag === 'Answer' || row === undefined || row.problem?.fix !== 'sign-in') return McpServersMessage.SignedIn({ name, servers })
          }
        }).pipe(
          Effect.timeoutOption(`${signInMinutes} minutes`),
          Effect.match({
            onSuccess: answer =>
              Option.getOrElse(answer, () =>
                McpServersMessage.SignInFailed({ name, message: `The sign-in to ${name} was not finished in ${signInMinutes} minutes — press Sign in again.` }),
              ),
            onFailure: error => McpServersMessage.SignInFailed({ name, message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Remove asks a person first, in the page dialog: their yes is the only path to `RemoveServer`. */
export class AskRemoveServer extends Command.Service<AskRemoveServer>()('mcp-servers-island/AskRemoveServer', {
  args: { name: Schema.String },
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ name }: { readonly name: string }) =>
        askPerson<McpServersMessage>(dialogs, {
          plugin: 'mcp',
          title: 'Remove this MCP server?',
          body: `${name}: its tools leave every agent, and a sign-in it holds is forgotten. Add it again to bring it back.`,
          confirmLabel: 'Remove',
          tone: 'danger',
          yes: McpServersMessage.ConfirmedRemove({ name }),
          no: McpServersMessage.CancelledRemove(),
          busy: message => McpServersMessage.Failed({ message }),
        })
    }),
  )
}

/** `mcp.servers.remove`, only after the question was answered yes: the operation refuses a call without `confirm: true`. */
export class RemoveServer extends Command.Service<RemoveServer>()('mcp-servers-island/RemoveServer', {
  args: { name: Schema.String },
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(mcpServersRemove, { name, confirm: true }).pipe(answered(() => McpServersMessage.Removed({ name })))
    }),
  )
}

/** `mcp.servers.config` for one server: what Edit starts from, its credentials as references only. */
export class LoadConfig extends Command.Service<LoadConfig>()('mcp-servers-island/LoadConfig', {
  args: { name: Schema.String },
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ name }: { readonly name: string }) =>
        client.invoke(mcpServersConfig, { name }).pipe(
          Effect.match({
            onSuccess: reports =>
              reports[0] === undefined
                ? McpServersMessage.Failed({ message: `${name} is no longer configured: refresh the list.` })
                : McpServersMessage.LoadedConfig({ report: reports[0] }),
            onFailure: error => McpServersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** `mcp.servers.add`, which saves and connects in one step: its answer is the connection, tools or error. */
export class SaveServer extends Command.Service<SaveServer>()('mcp-servers-island/SaveServer', {
  args: { server: ServerConfig, replace: Schema.Boolean },
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly server: ServerConfig; readonly replace: boolean }) =>
        client.invoke(mcpServersAdd, input).pipe(
          Effect.match({
            onSuccess: server => McpServersMessage.Saved({ server }),
            onFailure: error => McpServersMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The composer card the popover hangs from (`thread.composer.popover`'s `anchor`); Settings passes none. */
export class ReadAnchor extends Command.Service<ReadAnchor>()('mcp-servers-island/ReadAnchor', {
  args: {},
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* Effect.serviceOption(IslandParams)

      return () => Effect.succeed(McpServersMessage.GotAnchor({ anchor: params._tag === 'Some' ? (params.value.anchor ?? '') : '' }))
    }),
  )
}

/** The installation's secret aliases (`secrets.list`, names only), offered as the references a row may pick. */
export class LoadAliases extends Command.Service<LoadAliases>()('mcp-servers-island/LoadAliases', {
  args: {},
  success: McpServersMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(secretsList, {}).pipe(
          Effect.match({
            onSuccess: report => McpServersMessage.GotAliases({ aliases: report.secrets.map(secret => secret.alias) }),
            // Without the list a person types the reference: the field still takes `secret:ALIAS`.
            onFailure: () => McpServersMessage.GotAliases({ aliases: [] }),
          }),
        )
    }),
  )
}

const FormIssue = Schema.Struct({ field: Schema.Literals(['name', 'commandLine', 'cwd', 'url', 'rows']), message: Schema.String })

const McpServersModel = Schema.Struct({
  servers: Schema.Array(ServerStatus),
  /** The first `mcp.servers.list` has not answered: the list is unknown, so the view says it is reading. */
  loading: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
  busy: Schema.Boolean,
  search: Schema.String,
  /** The server whose details are open, `''` for none. */
  expanded: Schema.String,
  /** The server a Retry is reconnecting, `''` for none: its button says so while the rest of the list waits. */
  retrying: Schema.String,
  /**
   * A sign-in under way from this page: `url` is `''` until mcp.servers.signIn answers, `failure` says why it stopped and
   * what to do next. One at a time: the provider's page is open in one tab.
   */
  signIn: Schema.NullOr(Schema.Struct({ name: Schema.String, url: Schema.String, failure: Schema.String })),
  screen: Schema.Literals(['list', 'form', 'result']),
  form: ServerForm,
  issues: Schema.Array(FormIssue),
  /** What Save and connect answered, on the result screen. */
  saved: Schema.NullOr(ServerStatus),
  /** A removal question is open in the page dialog: a press on it is not a press outside the popover. */
  asking: Schema.Boolean,
  /** The composer card's id when the view hangs above the message box; `''` drawn in Settings. */
  anchor: Schema.String,
  aliases: Schema.Array(Schema.String),
})
type McpServersModel = typeof McpServersModel.Type
type ServerRow = typeof ServerStatus.Type

const styles = {
  /** dshfiles' popup: 420 px wide, as tall as the room above the card allows, 8 px corners, a quiet border. */
  popup: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    width: 'min(420px, calc(100vw - 24px))',
    maxHeight: 'min(70vh, 36rem, var(--available-height, 36rem))',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    // A phone's popover is a bottom sheet, as the model picker's is: the whole width, over the home bar.
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      bottom: 0,
      width: 'auto',
      maxHeight: '85dvh',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      $raw: { paddingBottom: 'env(safe-area-inset-bottom)' },
    },
  }),
  layer: css.class({ position: 'fixed', inset: 0, pointerEvents: 'none', phone: { backgroundColor: 'backdrop', pointerEvents: 'auto' } }),
  /** The Settings section's frame: the same parts, with the page's border. */
  inline: css.class({
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
  }),
  header: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1.5,
    paddingBlock: 1.25,
    paddingInline: 2,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  heading: css.class({ display: 'flex', alignItems: 'baseline', gap: 1, minWidth: 0 }),
  title: css.class({ flex: 'none', margin: 0, fontSize: 'sm', fontWeight: 'semibold' }),
  facts: css.class({ color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  searchBox: css.class({ padding: 1, borderBottomWidth: '1px', borderBottomStyle: 'solid', borderBottomColor: 'border' }),
  search: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg-muted',
    _focusWithin: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
    phone: { minHeight: 'tap' },
  }),
  searchInput: css.class({ flex: '1 1 auto', minWidth: 0, borderWidth: 0, outline: 'none', backgroundColor: 'transparent', color: 'fg', fontSize: 'sm' }),
  // A shadow at an edge while more lies past it (scroll shadows): a cut row reads as more to scroll, not as clipped.
  body: css.class({
    flex: '1 1 auto',
    minHeight: 0,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    $raw: {
      background:
        'linear-gradient(var(--notre-color-bg-raised) 30%, transparent) center top / 100% 24px no-repeat local, linear-gradient(transparent, var(--notre-color-bg-raised) 70%) center bottom / 100% 24px no-repeat local, radial-gradient(farthest-side at 50% 0, rgb(0 0 0 / 0.12), transparent) center top / 100% 8px no-repeat scroll, radial-gradient(farthest-side at 50% 100%, rgb(0 0 0 / 0.12), transparent) center bottom / 100% 8px no-repeat scroll',
    },
  }),
  list: css.class({ margin: 0, paddingBlock: 0, paddingInline: 1.5, listStyle: 'none' }),
  row: css.class({ paddingBlock: 0.75, '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' } }),
  rowHead: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0 }),
  /** The row's own button: glyph, name, status and a chevron that turns as it opens (Raycast's row, VS Code's tree). */
  opener: css.class({
    display: 'flex',
    flex: '1 1 auto',
    alignItems: 'center',
    gap: 1.5,
    minWidth: 0,
    paddingBlock: 0.5,
    paddingInline: 0.5,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > span:first-child': { flex: 'none', color: 'fg-subtle', transitionProperty: 'transform', transitionDuration: 'fast' },
    '&[aria-expanded="true"] > span:first-child': { transform: 'rotate(90deg)' },
    phone: { minHeight: 'tap' },
  }),
  glyph: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '32px',
    height: '32px',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
  }),
  who: css.class({ display: 'flex', flex: '1 1 auto', flexDirection: 'column', minWidth: 0 }),
  name: css.class({ margin: 0, fontSize: 'sm', fontWeight: 'medium', minWidth: 0 }),
  status: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, margin: 0, minWidth: 0, color: 'fg-muted', fontSize: 'xs' }),
  dot: css.class({
    width: '6px',
    height: '6px',
    flex: 'none',
    borderRadius: 'full',
    backgroundColor: 'fg-subtle',
    '&[data-state="connected"]': { backgroundColor: 'success' },
    '&[data-state="failed"]': { backgroundColor: 'danger' },
    '&[data-state="off"]': { backgroundColor: 'transparent', borderWidth: '1px', borderStyle: 'solid', borderColor: 'fg-subtle' },
  }),
  failure: css.class({ color: 'danger-ink' }),
  actions: css.class({ display: 'flex', flex: 'none', alignItems: 'center', gap: 0.5 }),
  /**
   * An opened server: under its row on a desktop, indented to its name; on a phone it covers the sheet as a pushed
   * screen with its own Back bar, so the row it came from stays one Back away.
   */
  details: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.25,
    marginTop: 0.75,
    paddingBottom: 0.5,
    scrollMarginBlock: '8px',
    $raw: { paddingLeft: '44px' },
    phone: {
      position: 'absolute',
      inset: 0,
      zIndex: 1,
      marginTop: 0,
      paddingInline: 2,
      paddingBottom: 2,
      overflowY: 'auto',
      backgroundColor: 'bg-raised',
      paddingLeft: 2,
    },
  }),
  /** The pushed screen's head, on a phone only: Back, the name and how it stands. */
  detailsBar: css.class({
    display: 'none',
    phone: {
      display: 'flex',
      alignItems: 'center',
      gap: 1,
      minHeight: '52px',
      $raw: { marginInline: '-16px' },
      paddingInline: 1,
      borderBottomWidth: '1px',
      borderBottomStyle: 'solid',
      borderBottomColor: 'border',
    },
  }),
  /** What it runs or its address on one line, cut, the whole of it in the tip: a long path never leads the screen. */
  targetLine: css.class({
    minWidth: 0,
    color: 'fg-muted',
    fontFamily: 'mono',
    fontSize: 'xs',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    borderRadius: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { whiteSpace: 'normal', overflowWrap: 'anywhere' },
  }),
  problem: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 }),
  phoneFix: css.class({ display: 'none', phone: { display: 'flex' } }),
  problemText: css.class({ margin: 0, color: 'fg', fontSize: 'sm', overflowWrap: 'anywhere' }),
  /** The raw message, read once and only on demand (VS Code's Show Output, one step away). */
  technical: css.class({
    color: 'fg-muted',
    fontSize: 'xs',
    '& > summary': {
      cursor: 'pointer',
      width: 'fit-content',
      borderRadius: 'sm',
      _hover: { color: 'fg' },
      phone: { minHeight: 'tap', display: 'flex', alignItems: 'center' },
    },
    '&[open] > summary': { marginBottom: 0.5 },
  }),
  factList: css.class({
    display: 'grid',
    gridTemplateColumns: 'max-content minmax(0, 1fr)',
    columnGap: 2,
    rowGap: 0.75,
    alignItems: 'baseline',
    margin: 0,
    fontSize: 'xs',
    '& > dt': { color: 'fg-muted' },
    '& > dd': { margin: 0, minWidth: 0 },
  }),
  detailsFoot: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1 }),
  remove: css.class({ '&:not(:disabled)': { color: 'danger-ink' } }),
  error: css.class({ margin: 0, color: 'danger-ink', fontSize: 'xs', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  inlineActions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  empty: css.class({ margin: 0, paddingBlock: 3, paddingInline: 2, textAlign: 'center', color: 'fg-muted', fontSize: 'sm' }),
  footer: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    padding: 1.25,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  footerEnd: css.class({ display: 'flex', alignItems: 'center', gap: 0.5 }),
  messages: css.class({ paddingInline: 2, paddingTop: 1 }),
  form: css.class({ display: 'flex', flexDirection: 'column', gap: 1.5, padding: 2 }),
  field: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, fontSize: 'xs', color: 'fg-muted' }),
  /** The reference rows: a group with its legend as a label, not the browser's boxed fieldset. */
  fieldset: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    margin: 0,
    padding: 0,
    borderWidth: 0,
    fontSize: 'xs',
    color: 'fg-muted',
  }),
  legend: css.class({ padding: 0, marginBottom: 0.5 }),
  input: css.class({
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'sm',
    backgroundColor: 'bg',
    color: 'fg',
    fontSize: 'sm',
    '&[aria-invalid="true"]': { borderColor: 'danger' },
    phone: { minHeight: 'tap', fontSize: 'md' },
  }),
  mono: css.class({ fontFamily: 'mono', fontSize: 'xs' }),
  refRow: css.class({ display: 'grid', gridTemplateColumns: 'minmax(0, 2fr) minmax(0, 3fr) auto', gap: 0.5, alignItems: 'center' }),
  runs: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', overflowWrap: 'anywhere' }),
  code: css.class({ fontFamily: 'mono', color: 'fg' }),
  result: css.class({ display: 'flex', flexDirection: 'column', gap: 1.25, padding: 2 }),
  resultTitle: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, margin: 0, fontSize: 'sm', fontWeight: 'medium' }),
  tools: css.class({ display: 'flex', flexWrap: 'wrap', gap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  tool: css.class({ paddingInline: 0.75, borderRadius: 'sm', backgroundColor: 'bg-muted', color: 'fg-muted', fontFamily: 'mono', fontSize: 'xs' }),
  icons: {
    terminal: iconMasks.terminal,
    globe: iconMasks.globe,
    search: iconMasks.search,
    close: iconMasks.close,
    refresh: iconMasks.refresh,
    settings: iconMasks.settings,
    plus: iconMasks.plus,
    trash: iconMasks.trash,
    chevron: iconMasks.chevron,
    back: iconMasks.arrowLeft,
  },
}

const McpServersDef = Html.component({ name: 'McpServers', model: McpServersModel, message: McpServersMessage, events: IslandEvents })

type H = Parameters<Parameters<typeof McpServersDef.fragment>[0]>[0]

const icon = (h: H, name: keyof typeof styles.icons) => h.span.class(styles.icons[name]).attr('aria-hidden', 'true')

const ghostIcon = (
  h: H,
  options: { readonly label: string; readonly icon: keyof typeof styles.icons; readonly press: McpServersMessage; readonly disabled?: boolean },
) =>
  Button(h, { props: { type: 'button', disabled: options.disabled ?? false }, onPress: options.press })
    .class(classes(buttonClasses.ghost, phoneTargets))
    .attr('aria-label', options.label)
    .attr('data-tip', options.label)
    .children(icon(h, options.icon))

/** The one button a problem calls for, named for its fix (Cursor's red dot and short word, dshfiles' one state action). */
const fixLabels = { retry: 'Retry', 'sign-in': 'Sign in', edit: 'Edit' } satisfies Readonly<Record<ServerProblem['fix'], string>>

const fixPress = (row: ServerRow, fix: ServerProblem['fix']): McpServersMessage => {
  if (fix === 'retry') return McpServersMessage.ClickedReconnect({ name: row.name })
  if (fix === 'edit') return McpServersMessage.ClickedEdit({ name: row.name })
  return McpServersMessage.ClickedSignIn({ name: row.name })
}

/** A sign-in still waiting on its tab (not stopped by a failure). */
const signingIn = (model: McpServersModel) => model.signIn !== null && model.signIn.failure === ''

const fixWord = (model: McpServersModel, row: ServerRow, fix: ServerProblem['fix']) => {
  if (model.retrying === row.name) return 'Retrying…'
  if (fix === 'sign-in' && signingIn(model) && model.signIn?.name === row.name) return 'Signing in…'
  return fixLabels[fix]
}

/** Nothing for a server that works or is off: only a person's problem earns a button beside the switch. */
const fixOf = (h: H, model: McpServersModel, row: ServerRow) =>
  row.source === 'project' || !row.enabled || row.state === 'connected' || row.problem === null
    ? []
    : Button(h, {
        props: { type: 'button', disabled: model.busy || (row.problem.fix === 'sign-in' && signingIn(model)) },
        onPress: fixPress(row, row.problem.fix),
      })
        .attr('data-mcp-action', 'fix')
        .attr('data-mcp-fix', row.problem.fix)
        .attr('aria-label', `${fixLabels[row.problem.fix]} ${row.name}`)
        .class(classes(buttonClasses.secondarySm, phoneTargets))
        .children(fixWord(model, row, row.problem.fix))

/** An opened server scrolls into the popover's view: its foot never hangs past the edge (r38-img10). */
export const RevealDetails = Mount.make('McpRevealDetails', { args: {} }, (element: Element) =>
  Effect.sync(() => {
    element.scrollIntoView?.({ block: 'nearest' })
    // A phone's pushed screen takes the keys at its Back; under its row on a desktop, the row's button keeps them.
    const back = element.querySelector('[data-mcp-action="close-details"]')
    if (back instanceof HTMLElement && back.offsetParent !== null) back.focus()
    return Component.noop
  }),
)

/**
 * Where a sign-in stands, under the server's problem (`gh auth login`'s steps on a page): what Sign in does, then
 * waiting on the provider's tab with its link kept (a blocked tab), then why it stopped and the step after. The CLI
 * command stays as the way that needs no browser on this machine.
 */
const signInView = (h: H, model: McpServersModel, row: ServerRow) => {
  const mine = model.signIn !== null && model.signIn.name === row.name ? model.signIn : null
  const command = h.code.class(styles.code).children(`notre mcp sign-in ${row.name}`)
  if (mine === null)
    return h.p.attr('data-mcp-signin', 'idle').class(styles.problemText).children('Sign in opens its sign-in page in your browser. From a terminal: ', command)
  if (mine.failure !== '')
    return h.div
      .class(styles.problem)
      .children(
        h.p.attr('data-mcp-signin', 'failed').attr('role', 'alert').class(inlineError).children(mine.failure),
        h.p.class(styles.problemText).children('Press Sign in to retry, or from a terminal: ', command),
      )
  if (mine.url === '') return h.p.attr('data-mcp-signin', 'starting').attr('role', 'status').class(styles.problemText).children('Starting the sign-in…')
  return h.p
    .attr('data-mcp-signin', 'waiting')
    .attr('role', 'status')
    .class(styles.problemText)
    .children(
      'Finish the sign-in in the page that opened; this row updates when you come back. No page? ',
      h.a.attr('href', mine.url).attr('target', '_blank').attr('rel', 'noopener').attr('data-mcp-signin-link', '').children('Open the sign-in page'),
    )
}

/**
 * What an opened server shows, once (owner round 38 item 8): the problem and what fixes it, the raw message folded under
 * Technical details, what it runs or its address, its tools by name, and Edit then Remove at the foot. On a desktop it
 * opens under its row (Flash's inline expand: the list stays in view); on a phone it covers the sheet with a Back (Sol's
 * drill-in), the same markup laid out by the phone condition.
 */
const detailsView = McpServersDef.fragment((h, model: McpServersModel, row: ServerRow) => {
  const problem = row.enabled && row.state !== 'connected' ? row.problem : null
  const tools = ServerModel.toolNames(row)
  return h.div
    .attr('id', `mcp-server-details-${row.name}`)
    .attr('data-mcp-details', row.name)
    .class(styles.details)
    .onMount(RevealDetails({}))
    .children(
      h.div.class(styles.detailsBar).children(
        Button(h, { props: { type: 'button' }, onPress: McpServersMessage.ToggledDetails({ name: row.name }) })
          .attr('data-mcp-action', 'close-details')
          .attr('aria-label', 'Back to the servers')
          .class(classes(buttonClasses.ghost, phoneTargets))
          .children(icon(h, 'back')),
        h.span.class(classes(styles.name, truncate)).children(row.name),
        h.span.class(classes(styles.facts, truncate)).children(ServerModel.statusLine(row)),
      ),
      problem === null
        ? []
        : h.div.class(styles.problem).children(
            // On a phone the row is under this screen: its fix comes along.
            h.div.class(styles.phoneFix).children(fixOf(h, model, row)),
            problem.fix === 'sign-in' ? signInView(h, model, row) : [],
            h.details
              .class(styles.technical)
              .children(h.summary.children('Technical details'), h.pre.attr('data-mcp-error', '').class(styles.error).children(problem.detail)),
          ),
      h.dl.class(styles.factList).children(
        // What the agent gets first (Sol, round 38), then what it runs.
        h.dt.children('Tools'),
        h.dd
          .attr('data-mcp-tools', '')
          .children(
            tools.length === 0
              ? h.span.class(styles.facts).children(row.state === 'connected' ? 'No tools' : 'Unknown until it connects')
              : h.ul.class(styles.tools).children(...tools.map(tool => h.li.key(tool).class(styles.tool).children(tool))),
          ),
        h.dt.children(row.transport === 'stdio' ? 'Runs' : 'Address'),
        // Readable without a pointer (council round 2): focusable with the whole text as its name and tip; a phone wraps it.
        h.dd.class(styles.targetLine).attr('tabindex', '0').attr('aria-label', row.target).attr('data-tip', row.target).children(row.target),
        row.serverInfo === null ? [] : [h.dt.children('Server'), h.dd.children(`${row.serverInfo.name} ${row.serverInfo.version}`)],
      ),
      row.source === 'project'
        ? []
        : h.div.class(styles.detailsFoot).children(
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: McpServersMessage.ClickedEdit({ name: row.name }) })
              .attr('data-mcp-action', 'edit')
              .class(classes(buttonClasses.secondarySm, phoneTargets))
              .children('Edit'),
            Button(h, { props: { type: 'button', disabled: model.busy }, onPress: McpServersMessage.ClickedRemove({ name: row.name }) })
              .attr('data-mcp-action', 'remove')
              .class(classes(buttonClasses.ghost, styles.remove, phoneTargets))
              .children('Remove'),
          ),
    )
})

/** One server: the row itself opens it (its glyph, name and status line), then the fix when it has a problem, then its switch. */
const serverRow = McpServersDef.fragment((h, model: McpServersModel, row: ServerRow) => {
  const open = model.expanded === row.name
  const failing = row.enabled && row.state !== 'connected'
  return h.li
    .key(row.name)
    .class(styles.row)
    .attr('data-mcp-server', row.name)
    .attr('data-mcp-source', row.source)
    .attr('data-mcp-state', row.state)
    .attr('data-open', String(open))
    .children(
      h.div.class(styles.rowHead).children(
        Button(h, { props: { type: 'button' }, onPress: McpServersMessage.ToggledDetails({ name: row.name }) })
          .attr('data-mcp-action', 'details')
          .attr('aria-expanded', String(open))
          .attr('aria-controls', `mcp-server-details-${row.name}`)
          .class(styles.opener)
          .children(
            // VS Code's tree: the disclosure at the row's start, so the end holds only the fix and the switch.
            icon(h, 'chevron'),
            h.span
              .class(styles.glyph)
              .attr('data-mcp-transport', row.transport)
              .children(icon(h, row.transport === 'stdio' ? 'terminal' : 'globe')),
            h.span.class(styles.who).children(
              h.span.class(classes(styles.name, truncate)).children(row.name),
              h.span
                .class(styles.status)
                .attr('data-mcp-status', '')
                .children(
                  h.span
                    .class(styles.dot)
                    .attr('data-state', row.enabled ? row.state : 'off')
                    .attr('aria-hidden', 'true'),
                  h.span.class(classes(truncate, failing && styles.failure)).children(ServerModel.statusLine(row)),
                ),
            ),
          ),
        h.div.class(styles.actions).children(
          fixOf(h, model, row),
          // dshfiles' enable switch: off keeps the configuration and takes the tools away; the tip names the command.
          row.source === 'project'
            ? []
            : h.span
                .attr('data-mcp-switch', row.name)
                .attr('data-tip', `notre mcp ${row.enabled ? 'disable' : 'enable'} ${row.name}`)
                .children(
                  switchControl(h, {
                    id: `mcp-switch-${row.name}`,
                    label: `${row.name} ${row.enabled ? 'on' : 'off'}`,
                    checked: row.enabled,
                    disabled: model.busy,
                    showLabel: false,
                    onToggle: McpServersMessage.ClickedSwitch({ name: row.name, enabled: !row.enabled }),
                  }),
                ),
        ),
      ),
      open ? detailsView(h, model, row) : [],
    )
})

/**
 * The rows, or the state that stands in for them: a read in flight, a failed read and an empty list are three states,
 * and only the last one claims there is no server.
 */
const listView = McpServersDef.fragment((h, model: McpServersModel) => {
  const shown = ServerModel.matching(ServerModel.sorted(model.servers), model.search)
  if (shown.length > 0)
    return h.ul
      .attr('data-mcp-list', '')
      .class(styles.list)
      .children(...shown.map(row => serverRow(h, model, row)))
  if (model.error !== '' && model.servers.length === 0) return []
  if (model.loading) return PanelParts.loading(h, { label: 'Reading the MCP servers…', marker: 'data-mcp-loading' })
  if (model.servers.length > 0) return h.p.attr('data-mcp-nomatch', '').class(styles.empty).children(`No server matches “${model.search.trim()}”.`)
  return PanelParts.empty(h, { icon: panelIcons.bolt, title: 'No MCP server yet', text: 'Add one to give agents its tools.', marker: 'data-mcp-empty' })
})

const messages = McpServersDef.fragment((h, model: McpServersModel) =>
  h.div
    .class(model.error === '' && model.notice === '' ? srOnly : styles.messages)
    .children(
      model.error === ''
        ? h.p.attr('id', 'mcp-servers-error')
        : h.p.attr('id', 'mcp-servers-error').attr('role', 'alert').class(inlineError).children(model.error),
      model.notice === '' ? [] : h.p.attr('id', 'mcp-servers-notice').attr('role', 'status').class(settingsNote).children(model.notice),
    ),
)

const header = McpServersDef.fragment((h, model: McpServersModel, title: string) =>
  h.div
    .class(styles.header)
    .children(
      h.div
        .class(styles.heading)
        .children(
          h.h2.class(styles.title).attr('id', 'mcp-servers-title').children(title),
          model.screen === 'list' && !model.loading && h.span.class(classes(styles.facts, truncate)).children(ServerModel.summary(model.servers)),
        ),
      model.anchor !== '' && ghostIcon(h, { label: 'Close', icon: 'close', press: McpServersMessage.Dismissed() }),
    ),
)

const listScreen = McpServersDef.fragment((h, model: McpServersModel) => [
  header(h, model, 'MCP servers'),
  // A handful of servers reads at a glance; the search earns its row from six on (council, round 38).
  model.servers.length < 6
    ? null
    : h.div.class(styles.searchBox).children(
        h.label.class(styles.search).children(
          icon(h, 'search'),
          h.span.class(srOnly).children('Search MCP servers'),
          h.input
            .attr('id', 'mcp-servers-search')
            .attr('type', 'search')
            .attr('placeholder', 'Search servers…')
            .attr('autocomplete', 'off')
            .class(styles.searchInput)
            .value(model.search)
            .on('input', ({ value }) => McpServersMessage.Searched({ value })),
        ),
      ),
  messages(h, model),
  h.div.class(styles.body).children(listView(h, model)),
  h.div.class(styles.footer).children(
    Button(h, { props: { type: 'button', disabled: model.busy }, onPress: McpServersMessage.ClickedRefresh() })
      .attr('data-action', 'refresh')
      .class(classes(buttonClasses.ghost, phoneTargets))
      .children(icon(h, 'refresh'), 'Refresh all'),
    h.div.class(styles.footerEnd).children(
      model.anchor === ''
        ? []
        : Button(h, { props: { type: 'button' }, onPress: McpServersMessage.ClickedManage() })
            .attr('data-action', 'manage')
            .class(classes(buttonClasses.ghost, phoneTargets))
            .children(icon(h, 'settings'), 'Manage'),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: McpServersMessage.ClickedAdd() })
        .attr('data-action', 'add')
        .class(classes(buttonClasses.primarySm, phoneTargets))
        .children(icon(h, 'plus'), 'Add server'),
    ),
  ),
])

const issueOf = (model: McpServersModel, field: FormField) => model.issues.find(issue => issue.field === field)?.message ?? ''

const fieldError = (h: H, model: McpServersModel, field: FormField) => {
  const message = issueOf(model, field)
  return message === '' ? [] : h.span.attr('id', `mcp-form-${field}-error`).attr('data-mcp-issue', field).class(inlineError).children(message)
}

const textField = (
  h: H,
  model: McpServersModel,
  options: {
    readonly field: 'name' | 'commandLine' | 'cwd' | 'url'
    readonly label: string
    readonly value: string
    readonly placeholder: string
    readonly mono?: boolean
    readonly disabled?: boolean
  },
) =>
  h.label.class(styles.field).children(
    options.label,
    h.input
      .attr('id', `mcp-form-${options.field}`)
      .attr('type', 'text')
      .attr('autocomplete', 'off')
      .attr('spellcheck', 'false')
      .attr('placeholder', options.placeholder)
      .attr('aria-invalid', String(issueOf(model, options.field) !== ''))
      .attr('disabled', options.disabled === true ? '' : undefined)
      .class(classes(styles.input, options.mono === true && styles.mono))
      .value(options.value)
      .on('input', ({ value }) => McpServersMessage.ChangedField({ field: options.field, value })),
    fieldError(h, model, options.field),
  )

/** What Save and connect starts, said before it runs (VS Code's MCP trust): the program and its arguments, or the address. */
const runsLine = (form: typeof ServerForm.Type): string => {
  if (form.transport === 'http') return form.url.trim() === '' ? '' : `Connects to ${form.url.trim()}`
  const parsed = ServerModel.parseCommandLine(form.commandLine)
  return parsed._tag === 'Parsed' ? `Runs ${ServerModel.formatCommandLine(parsed.argv)} on the NOTREcode server` : ''
}

const formScreen = McpServersDef.fragment((h, model: McpServersModel) => {
  const form = model.form
  const what = form.transport === 'stdio' ? 'Environment' : 'Headers'
  const runs = runsLine(form)
  return [
    header(h, model, form.mode === 'add' ? 'Add an MCP server' : `Edit ${form.name}`),
    messages(h, model),
    h.div.class(styles.body).children(
      h.form
        .attr('id', 'mcp-server-form')
        .class(styles.form)
        .on('submit', McpServersMessage.ClickedSave())
        .children(
          PanelParts.segmented(h, {
            label: 'How it runs',
            value: form.transport,
            options: [
              { value: 'http', label: 'URL' },
              { value: 'stdio', label: 'Command' },
            ],
            marker: 'data-mcp-transport-choice',
            choice: true,
            onPick: transport => McpServersMessage.ChoseTransport({ transport }),
          }),
          textField(h, model, {
            field: 'name',
            label: 'Name',
            value: form.name,
            placeholder: 'github',
            mono: true,
            disabled: form.mode === 'edit',
          }),
          form.transport === 'http'
            ? textField(h, model, { field: 'url', label: 'Address', value: form.url, placeholder: 'https://mcp.example.com/mcp', mono: true })
            : [
                textField(h, model, {
                  field: 'commandLine',
                  label: 'Command',
                  value: form.commandLine,
                  placeholder: 'npx -y @modelcontextprotocol/server-filesystem /work',
                  mono: true,
                }),
                textField(h, model, { field: 'cwd', label: 'Working folder (optional)', value: form.cwd, placeholder: '/absolute/path', mono: true }),
              ],
          h.fieldset.class(styles.fieldset).children(
            h.legend.class(styles.legend).children(`${what} (secret references)`),
            ...form.rows.map((row, index) =>
              h.div
                .key(`row-${index}`)
                .class(styles.refRow)
                .attr('data-mcp-ref-row', String(index))
                .children(
                  h.input
                    .attr('type', 'text')
                    .attr('aria-label', form.transport === 'stdio' ? 'Variable name' : 'Header name')
                    .attr('data-mcp-ref-name', '')
                    .attr('placeholder', form.transport === 'stdio' ? 'GITHUB_TOKEN' : 'Authorization')
                    .attr('autocomplete', 'off')
                    .attr('spellcheck', 'false')
                    .class(classes(styles.input, styles.mono))
                    .value(row.name)
                    .on('input', ({ value }) => McpServersMessage.ChangedRow({ index, name: value, reference: row.reference })),
                  h.input
                    .attr('type', 'text')
                    .attr('aria-label', `Secret reference for ${row.name === '' ? 'this row' : row.name}`)
                    .attr('placeholder', form.plain.includes(row.name) ? 'stored as plain text: pick secret:ALIAS' : 'secret:ALIAS')
                    .attr('list', 'mcp-secret-aliases')
                    .attr('autocomplete', 'off')
                    .attr('spellcheck', 'false')
                    .attr('data-secret-input', 'reference')
                    .class(classes(styles.input, styles.mono))
                    .value(row.reference)
                    .on('input', ({ value }) => McpServersMessage.ChangedRow({ index, name: row.name, reference: value })),
                  ghostIcon(h, { label: `Remove ${row.name === '' ? 'this row' : row.name}`, icon: 'trash', press: McpServersMessage.RemovedRow({ index }) }),
                ),
            ),
            h.datalist.attr('id', 'mcp-secret-aliases').children(...model.aliases.map(alias => h.option.key(alias).attr('value', `secret:${alias}`))),
            h.div.children(
              Button(h, { props: { type: 'button' }, onPress: McpServersMessage.AddedRow() })
                .attr('data-action', 'add-row')
                .class(classes(buttonClasses.ghost, phoneTargets))
                .children(icon(h, 'plus'), form.transport === 'stdio' ? 'Add a variable' : 'Add a header'),
            ),
            fieldError(h, model, 'rows'),
          ),
          runs === '' ? [] : h.p.attr('data-mcp-runs', '').class(styles.runs).children(runs),
        ),
    ),
    h.div.class(styles.footer).children(
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: McpServersMessage.ClickedBack() })
        .attr('data-action', 'back')
        .class(classes(buttonClasses.ghost, phoneTargets))
        .children('Cancel'),
      Button(h, { props: { type: 'submit', disabled: model.busy }, onPress: McpServersMessage.ClickedSave() })
        .attr('data-action', 'save')
        .attr('form', 'mcp-server-form')
        .class(classes(buttonClasses.primarySm, phoneTargets))
        .children(model.busy ? 'Connecting…' : 'Save and connect'),
    ),
  ]
})

/** What Save and connect answered: the tools the server gave, or that it was saved and could not connect, and why. */
const resultScreen = McpServersDef.fragment((h, model: McpServersModel) => {
  const saved = model.saved
  if (saved === null) return []
  const connected = saved.state === 'connected'
  return [
    header(h, model, saved.name),
    messages(h, model),
    h.div.class(styles.body).children(
      h.div
        .class(styles.result)
        .attr('data-mcp-result', saved.state)
        .attr('role', 'status')
        .children(
          h.p
            .class(styles.resultTitle)
            .children(
              h.span.class(styles.dot).attr('data-state', saved.state).attr('aria-hidden', 'true'),
              connected ? ServerModel.statusLine(saved) : 'Saved · it could not connect',
            ),
          connected
            ? h.ul.class(styles.tools).children(...ServerModel.toolNames(saved).map(tool => h.li.key(tool).class(styles.tool).children(tool)))
            : h.div.class(styles.problem).children(
                h.p.class(classes(styles.problemText, styles.failure)).children(ServerModel.statusLine(saved)),
                h.details.class(styles.technical).children(
                  h.summary.children('Technical details'),
                  h.pre
                    .attr('data-mcp-error', '')
                    .class(styles.error)
                    .children(saved.problem?.detail ?? saved.error ?? 'The server did not answer.'),
                ),
              ),
          connected
            ? []
            : h.div.class(styles.inlineActions).children(
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: McpServersMessage.ClickedReconnect({ name: saved.name }) })
                  .attr('data-mcp-action', 'reconnect')
                  .class(classes(buttonClasses.secondarySm, phoneTargets))
                  .children('Retry'),
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: McpServersMessage.ClickedEdit({ name: saved.name }) })
                  .attr('data-mcp-action', 'edit')
                  .class(classes(buttonClasses.secondarySm, phoneTargets))
                  .children('Edit'),
                Button(h, { props: { type: 'button', disabled: model.busy }, onPress: McpServersMessage.ClickedRemove({ name: saved.name }) })
                  .attr('data-mcp-action', 'remove')
                  .class(classes(buttonClasses.secondarySm, phoneTargets))
                  .children('Remove'),
              ),
        ),
    ),
    h.div.class(styles.footer).children(
      h.span,
      Button(h, { props: { type: 'button' }, onPress: McpServersMessage.ClickedBack() })
        .attr('data-action', 'done')
        .class(classes(buttonClasses.primarySm, phoneTargets))
        .children('Done'),
    ),
  ]
})

const content = McpServersDef.fragment((h, model: McpServersModel) => {
  if (model.screen === 'form') return formScreen(h, model)
  if (model.screen === 'result') return resultScreen(h, model)
  return listScreen(h, model)
})

/** A server in the list replaced by what the pool answered for it, or added when it is new. */
const withServer = (servers: ReadonlyArray<ServerRow>, server: ServerRow) =>
  servers.some(row => row.name === server.name) ? servers.map(row => (row.name === server.name ? server : row)) : [...servers, server]

const closed = IslandEvents.RunCommand({ command: 'composer.popover', input: { item: '' } })

export const McpServersNoDeps = McpServersDef.make({
  init: $ =>
    $.set({
      servers: [],
      loading: true,
      notice: '',
      error: '',
      busy: false,
      search: '',
      expanded: '',
      retrying: '',
      signIn: null,
      screen: 'list',
      form: ServerModel.blankForm(),
      issues: [],
      saved: null,
      asking: false,
      anchor: '',
      aliases: [],
    }).run(ReadAnchor.make(), LoadServers.make()),
  update: {
    GotAnchor: ($, { anchor }) => $.evolve({ anchor }),
    GotAliases: ($, { aliases }) => $.evolve({ aliases }),
    Loaded: ($, { servers }) => $.evolve({ servers, loading: false, busy: false, error: '' }),
    // The refresh answers every server's state: the rows are what the pool reports now, never what was asked for.
    Refreshed: ($, { servers }) => {
      const saved = $.model.saved
      // A Retry answers for its server (council round 2): never "Reconnected" while that one still fails.
      const retried = servers.find(server => server.name === $.model.retrying)
      return $.evolve({
        servers,
        busy: false,
        retrying: '',
        error: '',
        saved: saved === null ? null : (servers.find(server => server.name === saved.name) ?? saved),
        notice:
          retried === undefined
            ? `Reconnected: ${servers.filter(server => server.state === 'connected').length} of ${servers.length} connected.`
            : retried.state === 'connected'
              ? `${retried.name} is connected: ${ServerModel.statusLine(retried)}.`
              : `${retried.name} still can’t connect: ${ServerModel.statusLine(retried)}.`,
      })
    },
    ClickedReconnect: ($, { name }) => $.evolve({ busy: true, retrying: name, notice: '', error: '' }).run(ReconnectServer.make({ name })),
    ClickedRefresh: $ => $.evolve({ busy: true, notice: '', error: '' }).run(RefreshServers.make({})),
    ClickedSwitch: ($, { name, enabled }) => $.evolve({ busy: true, notice: '', error: '' }).run(SwitchServer.make({ name, enabled })),
    Switched: ($, { server }) =>
      $.evolve({
        busy: false,
        servers: withServer($.model.servers, server),
        notice: server.enabled ? `${server.name} is on: ${ServerModel.statusLine(server)}.` : `${server.name} is off: its tools are gone until you enable it.`,
      }),
    ClickedRemove: ($, { name }) => $.evolve({ notice: '', error: '', asking: true }).run(AskRemoveServer.make({ name })),
    CancelledRemove: $ => $.evolve({ asking: false }),
    ConfirmedRemove: ($, { name }) => $.evolve({ busy: true, notice: '', error: '', asking: false }).run(RemoveServer.make({ name })),
    // The removal answered: the row leaves the list at once, and the notice names what is gone.
    Removed: ($, { name }) =>
      $.evolve({
        busy: false,
        error: '',
        servers: $.model.servers.filter(server => server.name !== name),
        notice: `Removed ${name}.`,
        screen: 'list',
        saved: null,
        expanded: '',
      }),
    Failed: ($, { message }) => $.evolve({ busy: false, retrying: '', loading: false, asking: false, error: message }),
    Searched: ($, { value }) => $.evolve({ search: value }),
    ToggledDetails: ($, { name }) => $.evolve({ expanded: $.model.expanded === name ? '' : name }),
    ClickedSignIn: ($, { name }) => $.evolve({ expanded: name, signIn: { name, url: '', failure: '' }, notice: '', error: '' }).run(StartSignIn.make({ name })),
    SignInStarted: ($, { name, url, state }) =>
      $.model.signIn?.name !== name ? $ : $.evolve({ signIn: { name, url, failure: '' } }).run(OpenSignInPage.make({ url }), AwaitSignIn.make({ name, state })),
    SignInOpened: $ => $,
    SignedIn: ($, { name, servers }) => {
      const row = servers.find(server => server.name === name)
      return $.evolve({
        servers,
        signIn: null,
        notice: row === undefined ? `Signed in to ${name}.` : `Signed in to ${name}: ${ServerModel.statusLine(row)}.`,
      })
    },
    SignInFailed: ($, { name, message }) => $.evolve({ expanded: name, signIn: { name, url: '', failure: message } }),
    ClickedAdd: $ =>
      $.evolve({ screen: 'form', form: ServerModel.blankForm(), issues: [], notice: '', error: '' }).run(
        ...($.model.aliases.length === 0 ? [LoadAliases.make()] : []),
      ),
    ClickedEdit: ($, { name }) =>
      $.evolve({ busy: true, notice: '', error: '' }).run(LoadConfig.make({ name }), ...($.model.aliases.length === 0 ? [LoadAliases.make()] : [])),
    LoadedConfig: ($, { report }) => {
      const form = ServerModel.formOf(report)
      const hidden = form.plain.length > 0 || [form.url, form.commandLine, form.cwd].some(value => value.includes('(hidden)'))
      const notice =
        form.subscribe?.includes('(hidden)') || form.tools?.includes('(hidden)')
          ? 'To change hidden subscriptions or tools, use mcp.servers.add with the full configuration. Use the list to switch this server on or off.'
          : hidden
            ? 'Enter the hidden values again before saving. To switch the server on or off, go back to the list.'
            : ''
      return $.evolve({ busy: false, screen: 'form', form, issues: [], notice })
    },
    ChangedField: ($, { field, value }) =>
      $.evolve({ form: { ...$.model.form, [field]: value }, issues: $.model.issues.filter(issue => issue.field !== field) }),
    ChoseTransport: ($, { transport }) => $.evolve({ form: { ...$.model.form, transport }, issues: [] }),
    ChangedRow: ($, { index, name, reference }) =>
      $.evolve({
        form: { ...$.model.form, rows: $.model.form.rows.map((row, at) => (at === index ? { name, reference } : row)) },
        issues: $.model.issues.filter(issue => issue.field !== 'rows'),
      }),
    AddedRow: $ => $.evolve({ form: { ...$.model.form, rows: [...$.model.form.rows, { name: '', reference: '' }] } }),
    RemovedRow: ($, { index }) =>
      $.evolve({
        form: { ...$.model.form, rows: $.model.form.rows.filter((_, at) => at !== index) },
        issues: $.model.issues.filter(issue => issue.field !== 'rows'),
      }),
    ClickedSave: $ => {
      if ($.model.busy) return $.evolve({})
      const checked = ServerModel.configOf($.model.form)
      if (checked._tag === 'Invalid') return $.evolve({ issues: checked.issues })
      return $.evolve({ busy: true, issues: [], error: '', notice: '' }).run(SaveServer.make({ server: checked.config, replace: $.model.form.mode === 'edit' }))
    },
    Saved: ($, { server }) => $.evolve({ busy: false, screen: 'result', saved: server, servers: withServer($.model.servers, server), expanded: '' }),
    ClickedBack: $ => $.evolve({ screen: 'list', saved: null, issues: [], error: '', notice: '' }),
    ClickedManage: $ => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section: `plugin:${mcpServersSettingsSection.id}` } })),
    // A press on the removal question is outside the popover: it stays until the question is answered.
    Dismissed: $ => ($.model.asking ? $.evolve({}) : $.emit(closed)),
  },
  view: (h, model) =>
    model.anchor === ''
      ? h.section
          .attr('id', 'mcp-servers-panel')
          .attr('aria-busy', String(model.busy))
          .attr('aria-labelledby', 'mcp-servers-title')
          .class(classes(settingsPanel, phoneTargets))
          .children(h.div.class(styles.inline).children(content(h, model)))
      : // The kit's Popover, against the composer card in the top layer (as the model picker): Escape and a press outside
        // ask to close; a phone gets the bottom sheet over a dimmed page.
        Popover(h, {
          key: 'mcp-servers-popover',
          props: {
            open: true,
            id: 'mcp-servers-popover',
            anchor: model.anchor,
            side: 'top',
            align: 'start',
            sideOffset: 8,
            collisionPadding: 8,
            // The side chosen at open stays (the model picker's rule): an opened row grows the body, which scrolls, instead of
            // flipping the popover to the composer's other side (council, round 38).
            collisionAvoidance: { side: 'none', align: 'shift' },
          },
          onEmit: { RequestedOpen: () => undefined, RequestedClose: () => McpServersMessage.Dismissed(), Settled: () => undefined },
          view: popover =>
            h.div
              .attr('id', 'mcp-servers-layer')
              .children(
                popover
                  .portal(h.dialog)
                  ?.children(
                    popover.backdrop(h.div.class(styles.layer)),
                    popover
                      .positioner(h.div)
                      .children(
                        popover
                          .popup(h.div)
                          .attr('id', 'mcp-servers-panel')
                          .attr('aria-busy', String(model.busy))
                          .attr('aria-labelledby', 'mcp-servers-title')
                          .class(styles.popup)
                          .children(content(h, model)),
                      ),
                  ),
              ),
        }),
})

/** MCP servers on Effect UI: the view with its Commands and the upward events (close, Manage). */
export const McpServers = McpServersNoDeps.pipe(
  Component.provide(
    [
      LoadServers.layer,
      ReconnectServer.layer,
      SwitchServer.layer,
      RefreshServers.layer,
      StartSignIn.layer,
      AwaitSignIn.layer,
      RemoveServer.layer,
      LoadConfig.layer,
      SaveServer.layer,
      ReadAnchor.layer,
      LoadAliases.layer,
      AskRemoveServer.layer.pipe(Layer.provide(PageDialog.layer)),
    ],
    { local: true },
  ),
)

export const McpServersEvents = IslandEvents

export default { component: McpServers, events: McpServersEvents } satisfies IslandModule
