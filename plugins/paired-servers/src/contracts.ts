import { AgentEvent } from '@notrecode/agent-loop/contracts'
import { StreamStopped } from '@notrecode/kernel/errors'
import { ConfirmOptIn, defineOperation } from '@notrecode/kernel/operation'
import { RedactedString } from '@notrecode/runtime-contracts/redacted-string'
import { Schema } from 'effect'

/**
 * The servers this installation signs into: listed by name, opened with a link the paired server mints, and asked for
 * the folders and start options the new-thread page shows. Signing a browser in to this server is `web-auth`'s.
 */

const Millis = Schema.Int

const Bounded = (max: number) => Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(max))

/** Why a call about a paired server failed, with the next step: pair it again, start it, or fix the name. */
export class WebServerFailure extends Schema.TaggedError<WebServerFailure>()('WebServerFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * How this server's link to a paired server stands: `unknown` before anything asked it, `online` while its socket is
 * welcomed, `connecting` while it redials after a drop, `offline` when the last dial failed.
 */
export const LinkStatus = Schema.Literals(['unknown', 'online', 'connecting', 'offline'])
export type LinkStatus = typeof LinkStatus.Type

export const webServers = defineOperation({
  id: 'web.servers',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The servers this installation can sign into, by name: their URLs, never their tokens, and how the link to each stands (unknown until something asked it, online, connecting, offline) with when it last answered. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    servers: Schema.Array(Schema.Struct({ name: Schema.String, url: Schema.String, status: LinkStatus, lastSeenAt: Schema.NullOr(Millis) })),
  }),
  error: WebServerFailure,
})

export const webOpen = defineOperation({
  id: 'web.open',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Ask a configured server to mint a sign-in link and return it, so the browser can navigate there. The stored token never leaves the server. Only the owner may run it, since the link signs a browser in as them. Runs only when the person asked.',
  personOnly: {
    step: 'open it themselves: `notre web open <server>`',
    undo: 'close the page',
  },
  input: Schema.Struct({
    server: Bounded(80).annotate({ description: 'The configured server name, as `notre web servers` lists it.' }),
  }),
  output: Schema.Struct({ link: Schema.String, expiresAt: Millis }),
  error: WebServerFailure,
})

/**
 * What the page may ask a paired server through `web.serverInvoke`: its folders and what a thread there can start from
 * (the new-thread page), its secret names (Settings › Secrets' machine picker; names only, never a value), and its agents,
 * models and accounts (an open fleet thread's model picker lists that machine's, never this one's; an account carries a
 * `secret:` reference, never a key), nothing else. A thread is started there with `web.serverStart`, which is one use
 * case, not a passthrough.
 */
const serverInvokeReads = [
  'runtime.info',
  'projects.list',
  'projects.browse',
  'fs.mentions',
  'projects.cloneProgress',
  'workspaces.startOptions',
  'secrets.list',
  'agents.list',
  'models.list',
  'accounts.list',
] as const

/** What sets a project up there, or drops a text or file into the owner's inbox there (drop's `server` target): the owner's to ask for, and done under the name of whoever asked. */
export const serverInvokeWrites = ['projects.add', 'projects.clone', 'workspaces.startDefault', 'drop.send'] as const

const serverInvokeOperations = [...serverInvokeReads, ...serverInvokeWrites] as const

export const webServerInvoke = defineOperation({
  id: 'web.serverInvoke',
  kind: 'mutation',
  exposure: ['admin'],
  description: `Call one operation on a paired server (\`web.servers\`) with the token this installation keeps for it, for the new-thread page's start bar, Settings › Secrets, a fleet thread's model picker and a drop to one of the owner's machines: ${serverInvokeOperations.join(', ')}. The token never leaves this server; what an agent sets up there carries the agent’s name. Runs only when the person asked.`,
  input: Schema.Struct({
    server: Bounded(80).annotate({ description: 'A paired server’s name, as web.servers lists it.' }),
    operation: Schema.Literals(serverInvokeOperations).annotate({ description: 'The operation to call there.' }),
    input: Schema.Json.annotate({ description: 'Its input, as that server’s contract takes it.' }),
  }),
  output: Schema.Json,
  error: WebServerFailure,
})

export const webServerTurns = defineOperation({
  id: 'web.serverTurns',
  kind: 'subscription',
  exposure: ['admin'],
  description:
    "The turn steps of every paired server (`web.servers`), as its `agent.events` says them without the text deltas, each thread and run id read as `server:<name>/<id>`: what moves a fleet thread's row in this server's thread list. The owner's only; a server that is off adds nothing until it answers again. Read-only.",
  input: Schema.Struct({}),
  output: AgentEvent,
  error: StreamStopped,
})

export const webServerStart = defineOperation({
  id: 'web.serverStart',
  kind: 'mutation',
  asksAs: 'starts a thread on another server',
  exposure: ['admin'],
  description:
    'Start a thread on a paired server: create it there (in its own new workspace when `workspace` is given), post the first message, run its default agent, and return the link that opens the thread there: signed in when a person asks, its plain address when an agent does. The token never leaves this server. Runs only when the person asked.',
  input: Schema.Struct({
    server: Bounded(80).annotate({ description: 'A paired server’s name, as web.servers lists it.' }),
    title: Bounded(200).annotate({ description: 'The thread title.' }),
    text: Schema.String.check(Schema.isMaxLength(100_000)).annotate({ description: 'The first message.' }),
    project: Schema.optionalKey(Bounded(4096)).annotate({ description: 'A folder on that server; omitted runs in its own folder.' }),
    workspace: Schema.optionalKey(
      Schema.Struct({ base: Schema.optionalKey(Bounded(200)).annotate({ description: 'The bookmark or branch to start from.' }) }),
    ).annotate({ description: 'Give the thread its own new workspace of the folder there.' }),
  }),
  output: Schema.Struct({
    /** The thread id on that server. */
    thread: Schema.String,
    /** `<origin>/?thread=<id>#login=<code>` opens the thread there, signed in, once; an agent gets it without the `#login=` part. */
    link: Schema.String,
  }),
  error: WebServerFailure,
})

const ServerAddress = Bounded(4096).annotate({
  description: 'The address `notre serve` printed (http://box:7340), or the whole one-use link `notre web sign-in` printed (…#login=<code>).',
})

export const serversCheck = defineOperation({
  id: 'servers.check',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Test whether a `notre serve` answers at an address before pairing it: asks its `/health`, and says whether the pasted link carries its one-time code and which name the pairing would get. Sends no code and stores nothing. Read-only.',
  input: Schema.Struct({ url: ServerAddress }),
  output: Schema.Struct({
    /** The server's origin, what the pairing records. */
    url: Schema.String,
    /** The pasted link carried its `#login=` code: `servers.add` needs no separate code. */
    code: Schema.Boolean,
    /** A name for the pairing, from the address's host (`box` for `box.tail1234.ts.net`). */
    name: Schema.String,
  }),
  error: WebServerFailure,
})

export const serversAdd = defineOperation({
  id: 'servers.add',
  kind: 'mutation',
  asksAs: 'pairs with another server',
  exposure: ['admin'],
  description:
    'Pair a remote `notre serve` or a deployed Worker: redeem the one-time code its `notre web sign-in` printed for a token, or take the token it was deployed with (`token`, checked with one read before anything is saved), store the token through the secret store and record the server in `paired-servers.servers`, which `web.servers`, `--server <name>` and the Runs on menu read. The token is never returned. `notre servers remove` reverses it. Runs only when the person asked.',
  input: Schema.Struct({
    name: Bounded(80).annotate({ description: 'The name `--server <name>` and the Runs on menu use (letters, digits, dots, dashes, underscores).' }),
    url: ServerAddress,
    /** `Redacted`: it signs in as the owner for as long as it lives, so no log, span or observer of this call may print it. */
    code: Schema.optionalKey(RedactedString('The one-time code from `notre web sign-in`; omit it when `url` is the link itself.')),
    /** `Redacted` like the code: a value is a credential, and a reference is resolved on this machine only. */
    token: Schema.optionalKey(
      RedactedString(
        'Instead of a code: the token the server was deployed with (a Cloudflare Worker, for one), or the `secret:ALIAS` it is already stored under on this machine. Checked against the server before anything is saved.',
      ),
    ),
    replace: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Pair a name that is already configured again, replacing its token.' }),
  }),
  output: Schema.Struct({ name: Schema.String, url: Schema.String, reference: Schema.String }),
  error: WebServerFailure,
})

export const serversRemove = defineOperation({
  id: 'servers.remove',
  kind: 'mutation',
  asksAs: { does: 'removes a paired server', onlyWith: ['confirm'] },
  exposure: ['admin'],
  description:
    'Remove a paired server and delete the token stored for it; what runs on that machine goes on. Destructive: without `confirm: true` it only says what it would remove. `servers.add` pairs it again. Runs only when the person asked.',
  input: Schema.Struct({
    name: Bounded(80).annotate({ description: 'A paired server’s name, as web.servers lists it.' }),
    confirm: Schema.optionalKey(ConfirmOptIn).annotate({ description: 'Remove it. Omitted: a preview that changes nothing.' }),
  }),
  output: Schema.Struct({
    name: Schema.String,
    url: Schema.String,
    removed: Schema.Boolean,
    /** What became of the stored token: `kept` in a preview or when another pairing still uses it, `gone` when none was stored. */
    token: Schema.Literals(['deleted', 'kept', 'gone']),
  }),
  error: WebServerFailure,
})

/** One machine Add a machine… offers before anything is typed: picking it fills the address and the name. */
const SuggestedMachine = Schema.Struct({
  name: Schema.String,
  /** The address `servers.check` is asked, `http://box-a.tail0000.ts.net:7340`. */
  url: Schema.String,
  /** The plugin that knows this machine (`tailscale`). */
  source: Schema.String,
  online: Schema.Boolean,
  os: Schema.NullOr(Schema.String),
})

export const serversSuggest = defineOperation({
  id: 'servers.suggest',
  kind: 'query',
  exposure: ['admin'],
  description:
    'Machines worth pairing that a plugin knows about (a tailnet’s peers, for one), with the address to test, and one note per source that could not answer, carrying its next step. Answers nothing until a plugin contributes. Probes nothing and stores nothing. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({
    machines: Schema.Array(SuggestedMachine),
    notes: Schema.Array(Schema.Struct({ source: Schema.String, message: Schema.String })),
  }),
})

export const operations = [
  webServers,
  webOpen,
  webServerInvoke,
  webServerTurns,
  webServerStart,
  serversCheck,
  serversAdd,
  serversRemove,
  serversSuggest,
] as const
