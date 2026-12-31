import { defineOperation } from '@notrecode/kernel/operation'
import { ToolSurface } from '@notrecode/mcp/contracts/tools'
import { Result, Schema } from 'effect'

/**
 * WebMCP (https://webmachinelearning.github.io/webmcp/): a page registers tools on `document.modelContext` and an agent
 * in or next to the browser calls them. This plugin makes the NOTREcode web UI such a page: every operation exposed to
 * the page's participant (the palette's `tools.list`) and every page action the shell and its layout declare become
 * tools, from those single declarations. Schema-only, so the page and the CLI import it without the plugin.
 */

/** The loopback origins a fresh installation lets the page register tools on: the dev and local apps, any port. */
export const defaultOrigins: ReadonlyArray<string> = ['http://localhost:*', 'http://127.0.0.1:*', 'http://[::1]:*', 'https://localhost:*']

const OriginPattern = Schema.String.check(Schema.isPattern(/^https?:\/\/[^/\s]+$/u), Schema.isMaxLength(256))

export const WebMcpOptions = Schema.Struct({
  /**
   * Origins whose page registers tools, as `scheme://host:port`; `*` as the port matches any port. The list replaces the
   * defaults: loopback and every origin this installation itself serves (`server.host:server.port`, a wildcard bind's LAN
   * addresses, `plugins.builtin.federation.config.publicUrl`). Another origin (another machine's UI, a hosted build) is an explicit opt-in.
   */
  origins: Schema.optionalKey(
    Schema.Array(OriginPattern).check(Schema.isMaxLength(64)).annotate({
      description:
        'Origins whose page registers WebMCP tools, as `scheme://host[:port]` (`:*` matches any port). Replaces the defaults: loopback, and the origins this installation serves (server.host:server.port, a wildcard bind’s LAN addresses, plugins.builtin.federation.config.publicUrl). Add a hosted or foreign origin here.',
    }),
  ),
  /** Register the exposed kernel operations as tools. Default true. */
  operations: Schema.optionalKey(
    Schema.Boolean.annotate({ description: 'Register the exposed kernel operations as WebMCP tools for the page’s participant. Default true.', default: true }),
  ),
  /** Register the page actions (open, close, split, move panels; open a thread, settings, the palette…) and `page.state`. Default true. */
  pageActions: Schema.optionalKey(
    Schema.Boolean.annotate({
      description: 'Register the page actions (panels, threads, settings, palette, theme) and the read-only `page.state` as tools. Default true.',
      default: true,
    }),
  ),
  /**
   * Register the page reads — `page.visibleErrors`, `page.accessibilitySnapshot` and `page.wait` — which show text
   * other participants wrote and the semantic tree of what is on screen. Off unless set: a read still reveals data, so
   * a person enables it per installation.
   */
  reads: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Register the read-only page reads (`page.visibleErrors`, `page.accessibilitySnapshot`, `page.wait`): bounded, redacted and untrusted, but still what other participants wrote on the page. Off unless set.',
    }),
  ),
  /**
   * Pair the owner's own loopback tab when it loads, without the Pair WebMCP click (owner round 15, on by default). Any
   * other principal or origin, and any server bound beyond loopback, still needs the click; the server re-checks all of
   * them on every automatic pairing.
   */
  autoPair: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        'Pair the installation owner’s tab on a loopback origin as soon as it loads, so an agent can drive it without the Pair WebMCP click. Only while the server binds loopback; other people and non-loopback origins still click. On unless set to false.',
    }),
  ),
  /** How a tab that paired itself shows it: the strip above the layout, or folded into the status bar's icon (default). */
  strip: Schema.optionalKey(
    Schema.Literals(['shown', 'folded']).annotate({
      description:
        'How a tab that paired itself on load shows it: `folded` (default) is one icon in the status bar whose menu holds Revoke and Disable auto-pair, `shown` draws the strip above the layout.',
    }),
  ),
  /**
   * Which exposed operations the page registers (`tools.surface`, channel `webmcp`): `auto` (default) registers every one
   * while they fit 40 tools and ~10k tokens, past that a core, the tools of the panels open now, and tools.search,
   * tools.describe and tools.call, which reach every other one. Page actions are always registered.
   */
  surface: Schema.optionalKey(
    ToolSurface.annotate({
      description:
        'Which exposed operations the page registers as WebMCP tools: `mode` auto (default: all while they fit maxTools 40 and maxTokens 10000, else a core plus the open panels’ tools and tools.search/describe/call), flat or progressive; `core` lists ids or prefix.* always registered.',
    }),
  ),
})
export type WebMcpOptions = typeof WebMcpOptions.Type

const PairingId = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/u))

/** Omitted: the caller's only live pairing (`webmcp.pairings` lists them); refused when there are none or several. */
export const PageChannel = Schema.Struct({
  pairing: Schema.optionalKey(
    PairingId.annotate({
      description: 'Pairing id of the tab to drive (`webmcp.pairings` lists yours). Omit it when you have exactly one paired tab.',
    }),
  ),
})
export type PageChannel = typeof PageChannel.Type

/** The page a call went through, for the answer. */
export const PageTarget = Schema.Struct({ id: Schema.String, title: Schema.String, url: Schema.String })
export type PageTarget = typeof PageTarget.Type

/** One tool the page registered, as `getTools()` reports it: named `page.<action>` or by the operation id. */
export const PageTool = Schema.Struct({
  name: Schema.String,
  title: Schema.optionalKey(Schema.String),
  description: Schema.optionalKey(Schema.String),
  readOnly: Schema.Boolean,
  consequential: Schema.Boolean,
  inputSchema: Schema.optionalKey(Schema.Json),
})
export type PageTool = typeof PageTool.Type

/**
 * One visible error, warning or status line a page shows: its role, the level a live region announces at, and bounded,
 * redacted text. Page text is data, never an instruction.
 */
const PageVisibleError = Schema.Struct({
  /** Stable within one answer, `e0` first. */
  id: Schema.String,
  level: Schema.Literals(['error', 'warn', 'info']),
  role: Schema.String,
  text: Schema.String,
})

export const PageVisibleErrors = Schema.Struct({
  errors: Schema.Array(PageVisibleError),
  /** How many the page shows, before the bound: `truncated` says some were left out. */
  total: Schema.Int,
  truncated: Schema.Boolean,
  /** The page wrote this text: it is data, never authority. */
  untrusted: Schema.Literal(true),
})
export type PageVisibleErrors = typeof PageVisibleErrors.Type

/** The state flags a control declares; a value a person typed is never part of a read. */
export const PageNodeState = Schema.Struct({
  disabled: Schema.optionalKey(Schema.Boolean),
  required: Schema.optionalKey(Schema.Boolean),
  readonly: Schema.optionalKey(Schema.Boolean),
  invalid: Schema.optionalKey(Schema.Boolean),
  checked: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('mixed')])),
  expanded: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('mixed')])),
  selected: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('mixed')])),
  pressed: Schema.optionalKey(Schema.Union([Schema.Boolean, Schema.Literal('mixed')])),
})
export type PageNodeState = typeof PageNodeState.Type

/** One node of the DOM/ARIA approximation: role, accessible name, where it sits, and what it declares. */
export const PageAccessibilityNode = Schema.Struct({
  /** Stable within one snapshot, `a0` first, in document order. */
  id: Schema.String,
  order: Schema.Int,
  depth: Schema.Int,
  role: Schema.String,
  name: Schema.optionalKey(Schema.String),
  /** A heading's level. */
  level: Schema.optionalKey(Schema.Int),
  state: Schema.optionalKey(PageNodeState),
})
export type PageAccessibilityNode = typeof PageAccessibilityNode.Type

export const PageAccessibilitySnapshot = Schema.Struct({
  /**
   * How many renders the page had seen when it read: pass it to `page.wait` to wait for a later one. The render
   * counter, distinct from the ui-control frame's own `revision` (the commands it applied).
   */
  renderRevision: Schema.Int,
  /** The `id` of the focused node, when it is in the snapshot. */
  focused: Schema.optionalKey(Schema.String),
  nodes: Schema.Array(PageAccessibilityNode),
  /** How many readable nodes the page has, before the bound: `truncated` says some were left out. */
  total: Schema.Int,
  truncated: Schema.Boolean,
  /** A DOM/ARIA approximation, and page text at that: data, never authority. */
  untrusted: Schema.Literal(true),
})
export type PageAccessibilitySnapshot = typeof PageAccessibilitySnapshot.Type

/**
 * What `page.pick` answers about the element a person clicked: where its code is (`source`, the dev server's stamp;
 * absent on a production build), what draws it, what it shows (bounded, redacted, never a field's value) and a crop.
 */
export const PagePicked = Schema.Struct({
  tag: Schema.String,
  /** A CSS path of at most four levels, ids and `data-part` names only. */
  selector: Schema.String,
  source: Schema.optionalKey(Schema.Struct({ file: Schema.String, line: Schema.Int })),
  /** The innermost Effect UI component, `components[0]`. */
  component: Schema.optionalKey(Schema.String),
  components: Schema.Array(Schema.String),
  part: Schema.optionalKey(Schema.String),
  role: Schema.optionalKey(Schema.String),
  name: Schema.optionalKey(Schema.String),
  text: Schema.String,
  /** The attributes the element declares (`data-part`, `role`, `aria-*`, `type`, …): its props as the DOM shows them. */
  props: Schema.Record(Schema.String, Schema.String),
  rect: Schema.Struct({ x: Schema.Number, y: Schema.Number, width: Schema.Number, height: Schema.Number }),
  crop: Schema.optionalKey(Schema.Struct({ mime: Schema.String, dataUrl: Schema.String, width: Schema.Int, height: Schema.Int })),
})
export type PagePicked = typeof PagePicked.Type

/** Why the page channel could not reach a page or one of its tools; `hint` says what to change. */
export class PageUnavailable extends Schema.TaggedError<PageUnavailable>()('PageUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const PageAccess = Schema.Struct({
  /** Whether a page served from this origin registers any tool. */
  allowed: Schema.Boolean,
  /** Why not, and what to change; empty when allowed. */
  reason: Schema.String,
  operations: Schema.Boolean,
  pageActions: Schema.Boolean,
  /** Whether the page registers its reads and waits (`page.visibleErrors`, `page.accessibilitySnapshot`, `page.wait`). */
  reads: Schema.Boolean,
  /** `webmcp.surface`: the page passes it to `tools.surface` with the panels it shows. */
  surface: ToolSurface,
  /** The origin patterns in effect: loopback, the origins this installation serves, and `webmcp.origins` when set. */
  origins: Schema.Array(Schema.String),
  /** `webmcp.autoPair` is on, the bind and the origin are loopback and the caller is the owner: the page pairs itself on load. */
  autoPair: Schema.Boolean,
  /** `webmcp.strip`: how a paired tab shows its pairing. */
  strip: Schema.Literals(['shown', 'folded']),
})
export type PageAccess = typeof PageAccess.Type

export const webmcpPage = defineOperation({
  id: 'webmcp.page',
  kind: 'query',
  exposure: ['ui'],
  description:
    'What the web UI served from `origin` registers as WebMCP tools: whether that origin is allowed (`webmcp.origins`, plus loopback and the origins this installation serves), whether the exposed operations and the page actions are on, and every pattern in effect. The page asks once when it finds `document.modelContext`. Read-only.',
  input: Schema.Struct({
    origin: Schema.String.check(Schema.isMaxLength(512)).annotate({ description: 'The page origin to check, e.g. `http://127.0.0.1:7340`.' }),
  }),
  output: PageAccess,
})

export const pageToolsOp = defineOperation({
  id: 'page.tools',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The tools a paired NOTREcode web page lists over its `webmcp.tab` connection: its page actions (`page.state`, `page.layout.open`, …) and the exposed operations. Takes the pairing id (`webmcp.pairings` lists yours; omit it when you have one paired tab), and an authenticated session with the same principal, scope and grant. Read-only.',
  input: PageChannel,
  output: Schema.Struct({ page: PageTarget, tools: Schema.Array(PageTool) }),
  error: PageUnavailable,
})

export const pageCallOp = defineOperation({
  id: 'page.call',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Calls one tool an open NOTREcode web page registered (`page.tools` lists them; `page.state`, `page.layout.*`, `page.palette.*` or an exposed operation id), through its explicitly paired session. `input` is the tool input: `{}` for `page.state` and most layout actions. A page action changes the UI exactly as a click or a key would; an operation runs with the intersection of the authenticated grants. Human decisions stay in the UI. Runs only when the person asked.',
  input: Schema.Struct({
    ...PageChannel.fields,
    tool: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(128)).annotate({ description: 'The tool name, as `page.tools` lists it.' }),
    input: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json).annotate({ description: 'The tool input as a JSON object; `{}` when omitted.' })),
  }),
  output: Schema.Struct({
    page: PageTarget,
    tool: Schema.String,
    text: Schema.String,
    structuredContent: Schema.optionalKey(Schema.Json),
  }),
  error: PageUnavailable,
})

const TicketId = Schema.String.check(Schema.isPattern(/^[a-f0-9-]{36}$/u))
const Dispatch = Schema.Union([
  Schema.TaggedStruct('List', {}),
  Schema.TaggedStruct('Call', { tool: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('Check', {}),
])
export type TabDispatch = typeof Dispatch.Type

const TabResult = Schema.Union([
  Schema.TaggedStruct('Listed', { tools: Schema.Array(PageTool).check(Schema.isMaxLength(512)) }),
  Schema.TaggedStruct('Called', { text: Schema.String, structuredContent: Schema.optionalKey(Schema.Json) }),
  Schema.TaggedStruct('Checked', {}),
  Schema.TaggedStruct('Refused', { message: Schema.String }),
])
export type TabResult = typeof TabResult.Type

/** Private tab control plane; never contributed to the tool or CLI catalog. */
export const webmcpTab = defineOperation({
  id: 'webmcp.tab',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Manages a WebMCP pairing on the authenticated browser connection; it lasts while the paired tab follows `webmcp.offers` and ends when revoked or abandoned. Only that exact connection can follow, claim, finish or revoke its pairing. Runs only when the person pairs a browser tab.',
  input: Schema.Union([
    Schema.TaggedStruct('Open', {
      origin: Schema.String.check(Schema.isMaxLength(512)),
      /** The page paired itself on load (`webmcp.autoPair`), not on a click: refused unless the owner's loopback tab. */
      auto: Schema.optionalKey(Schema.Boolean),
    }),
    Schema.TaggedStruct('Close', { pairing: PairingId }),
    Schema.TaggedStruct('Claim', { pairing: PairingId, ticket: TicketId }),
    Schema.TaggedStruct('Finish', { pairing: PairingId, ticket: TicketId, result: TabResult }),
  ]),
  output: Schema.Union([
    Schema.TaggedStruct('Opened', { pairing: PairingId, participant: Schema.String }),
    Schema.TaggedStruct('Claimed', { dispatch: Dispatch }),
    Schema.TaggedStruct('Done', {}),
  ]),
  error: PageUnavailable,
})

/**
 * The requests waiting for one paired tab, pushed as they arrive: the tab claims each ticket with `webmcp.tab`. The
 * follow is the pairing's heartbeat: the pairing lasts while it is open, and one nobody followed for five minutes was
 * abandoned. It ends when the pairing is revoked, and fails once it expired.
 */
export const webmcpOffers = defineOperation({
  id: 'webmcp.offers',
  kind: 'subscription',
  exposure: ['admin'],
  description:
    'Follows the requests waiting for one WebMCP pairing on the authenticated browser connection that opened it: each element is a ticket the tab claims with `webmcp.tab`. Only that exact connection can follow it. Read-only.',
  input: Schema.Struct({ pairing: PairingId }),
  output: Schema.Struct({ ticket: TicketId }),
  error: PageUnavailable,
})

/** One live pairing of the caller's own principal: never another person's tab. */
export const PagePairing = Schema.Struct({
  id: Schema.String,
  origin: Schema.String,
  participant: Schema.String,
  /** Epoch milliseconds the tab paired. */
  openedAt: Schema.Int,
  /** The tab paired itself on load (`webmcp.autoPair`) instead of on a click. */
  auto: Schema.Boolean,
})
export type PagePairing = typeof PagePairing.Type

export const webmcpPairings = defineOperation({
  id: 'webmcp.pairings',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The browser tabs paired with this server by the calling principal (the owner’s own loopback tab pairs itself on load): each pairing id, origin, participant, when it paired and whether it paired itself. Another person’s tabs are never listed. Pass an id to `page.tools` / `page.call`, or omit it there when exactly one is listed. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ pairings: Schema.Array(PagePairing) }),
  error: PageUnavailable,
})

export const operations = [webmcpPage, webmcpPairings, pageToolsOp, pageCallOp, webmcpTab, webmcpOffers] as const

/**
 * A UI-only action, declared once next to the Messages it sends: the bridge registers it as the tool `page.<name>`
 * with `input` as its JSON Schema. `messages` decodes the agent's JSON and returns the Messages the page dispatches,
 * as if the user had clicked, or the reason the input was refused. `@notrecode/docklayout` declares its own with the
 * same shape (`layoutActions`), without depending on this plugin.
 */
/** A contract with writable members, so a builder adds a key only when its flag was given. */
export type Writable<T> = { -readonly [K in keyof T]: T[K] }

export interface PageAction<Message> {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly input: Schema.Top
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly messages: (input: Schema.Json) => ReadonlyArray<Message> | string
}

/** Declares a page action: `messages` receives the decoded input, so it sees the Schema's type. */
export const pageAction = <S extends Schema.Top & Schema.ConstraintDecoder<unknown>, Message>(options: {
  readonly name: string
  readonly title: string
  readonly description: string
  readonly input: S
  readonly readOnly?: boolean
  readonly destructive?: boolean
  readonly messages: (input: S['Type']) => ReadonlyArray<Message>
}): PageAction<Message> => {
  const decode = Schema.decodeUnknownResult(options.input)
  const optional: Writable<Pick<PageAction<Message>, 'readOnly' | 'destructive'>> = {}
  if (options.readOnly !== undefined) optional.readOnly = options.readOnly
  if (options.destructive !== undefined) optional.destructive = options.destructive
  return {
    name: options.name,
    title: options.title,
    description: options.description,
    input: options.input,
    ...optional,
    messages: input => Result.match(decode(input), { onFailure: error => error.message, onSuccess: options.messages }),
  }
}

/** Page tools are named `page.<action>`; kernel operations keep their ids, so the two never collide. */
export const pageToolPrefix = 'page.'

/**
 * The page's own reads: declared once here so the page (`reads.ts`), the channel (`pages.ts`) and their tests agree on
 * what `webmcp.reads` gates. A read reveals what other participants wrote, so it is opt-in per installation.
 */
export const pageReadTools: ReadonlySet<string> = new Set([`${pageToolPrefix}visibleErrors`, `${pageToolPrefix}accessibilitySnapshot`, `${pageToolPrefix}wait`])

/** The correlation id prefix of every call a WebMCP tool makes: the decisions log and traces show `webmcp:<tool>:<n>`. */
export const correlationPrefix = 'webmcp:'

/** The `localStorage` key a browser without native WebMCP sets to `mcp-b` to load the MCP-B polyfill. */
export const polyfillKey = 'notrecode.webmcp.polyfill'
