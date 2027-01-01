import { ConfirmOptIn, defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export const CloudProvider = Schema.Literals(['codex', 'claude'])
export type CloudProvider = typeof CloudProvider.Type

/** `unknown` is a fact nobody could read without asking the provider: never shown as a yes or a no. */
const Answer = Schema.Literals(['yes', 'no', 'unknown'])

const ChangedFile = Schema.Struct({
  path: Schema.String,
  /** git does not track the file yet: neither provider's CLI takes it along. */
  untracked: Schema.Boolean,
  /** Its name is one a key, a password file or an `.env` carries. The content is never read. */
  looksSecret: Schema.Boolean,
})

/** Paths or branch names, cut to what a person reads, with how many there are and, when the list is cut, how many it leaves out. */
const Names = Schema.Struct({ names: Schema.Array(Schema.String), total: Schema.Int, more: Schema.optionalKey(Schema.Int) })
export type Names = typeof Names.Type

const Origin = Schema.Struct({ host: Schema.String, repository: Schema.String })

/** The folder as git sees it, because both CLIs read it through git. Remote facts are as of the last fetch. */
export const CodeState = Schema.Struct({
  root: Schema.String,
  /** `<host>/<owner>/<repository>` of `origin`, without any sign-in the address holds; null with no origin or a local one. */
  origin: Schema.NullOr(Origin),
  /** An `origin` exists, whether or not its address names a host. */
  hasOrigin: Schema.Boolean,
  /** Null on a detached HEAD, which is what a jj workspace shows. */
  branch: Schema.NullOr(Schema.String),
  /** Null before the first commit. */
  commit: Schema.NullOr(Schema.String),
  /** Whether a remote branch held this commit at the last fetch. */
  commitOnRemote: Schema.Boolean,
  /** Whether `origin/<branch>` pointed at this very commit at the last fetch. */
  branchOnOrigin: Schema.Literals(['same', 'different', 'missing']),
  /** Commits of the current branch no remote branch holds. */
  unpushedCommits: Schema.Int,
  branches: Names,
  changed: Schema.Struct({
    files: Schema.Array(ChangedFile),
    total: Schema.Int,
    /** How many `files` leaves out, when it is cut. */
    more: Schema.optionalKey(Schema.Int),
    /** Edits to files git tracks, counted over every change, without the ones named like keys. */
    edited: Names,
    /** Edits to tracked files named like keys, counted over every change. */
    editedSecrets: Names,
  }),
  /** Tracked files whose name looks like a key or a password file: part of any copy of the repository. */
  trackedSecrets: Names,
})
export type CodeState = typeof CodeState.Type

const Action = Schema.Struct({
  action: Schema.Literals(['start', 'follow', 'send', 'stop', 'bring-back']),
  /** `script`: the official CLI does it unattended. `person`: only a person can, in a terminal or on the web. */
  how: Schema.Literals(['script', 'person', 'none']),
  detail: Schema.String,
})

const CloudAccount = Schema.Struct({
  account: Schema.String,
  signedIn: Answer,
  /** The plan name the last sign-in or usage read gave; null when none did. */
  plan: Schema.NullOr(Schema.String),
  /** Whether the provider's page lists that plan for cloud sessions. The provider can still refuse. */
  planListed: Answer,
})

const Leaves = Schema.Struct({
  what: Schema.String,
  when: Schema.Literals(['always', 'maybe', 'only-if-asked']),
  /** The files or branches concerned, by name. */
  names: Schema.optionalKey(Names),
})

export const ProviderPreview = Schema.Struct({
  provider: CloudProvider,
  cli: Schema.Struct({
    version: Schema.NullOr(Schema.String),
    /** Whether this version has the cloud flags. */
    supports: Answer,
    detail: Schema.String,
  }),
  accounts: Schema.Array(CloudAccount),
  /** Why no account is listed, when none is. */
  accountsDetail: Schema.NullOr(Schema.String),
  /** What the cloud session would work on. */
  works: Schema.String,
  leaves: Schema.Array(Leaves),
  /** Claude Code only: whether a plain `claude --cloud` would upload a copy of the repository. */
  upload: Schema.Literals(['yes', 'maybe', 'only-if-asked', 'no']),
  warnings: Schema.Array(Schema.String),
  unknown: Schema.Array(Schema.String),
  actions: Schema.Array(Action),
})
export type ProviderPreview = typeof ProviderPreview.Type

export class CloudPreviewFailed extends Schema.TaggedError<CloudPreviewFailed>()('CloudPreviewFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const cloudPreview = defineOperation({
  id: 'cloud.preview',
  kind: 'query',
  exposure: ['ui'],
  description:
    'What starting a Codex cloud or Claude Code cloud session from a folder would do: which commit it would work on, what would leave this machine (files and branches by name, never their content, with the ones that look like keys flagged), which accounts have a plan the provider lists, and which actions its official CLI supports. It starts nothing, uploads nothing and contacts no provider; what it cannot read without that is reported as unknown.',
  input: Schema.Struct({
    path: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description:
        'A folder of the repository. Default: the workspace of the calling thread. Only the owner, acting for themselves, may name a folder outside it.',
    }),
    provider: Schema.optionalKey(CloudProvider).annotate({ description: 'Only this provider. Default: both.' }),
  }),
  output: Schema.Struct({ code: CodeState, providers: Schema.Array(ProviderPreview) }),
  error: CloudPreviewFailed,
})

/**
 * Where a cloud session stands, as far as this installation can prove. `sending`: the message was handed to the official
 * CLI. `unsure`: it may or may not have arrived. `unfollowed`: it arrived, and nothing here follows the turn any more.
 * `waiting`: the provider asks a person something. `stop-asked`: a stop was asked and nobody confirmed it. `queued`: the
 * provider took the last message into its queue; nothing here follows what it does with it.
 */
export const CloudSessionState = Schema.Literals([
  'sending',
  'running',
  'unfollowed',
  'unsure',
  'waiting',
  'stop-asked',
  'queued',
  'finished',
  'failed',
  'not-sent',
])
export type CloudSessionState = typeof CloudSessionState.Type

export const CloudSession = Schema.Struct({
  id: Schema.String,
  provider: CloudProvider,
  /** The account that started it. A later message goes out with this one or not at all. */
  account: Schema.String,
  /** The provider's id of the session; null until its CLI named one. */
  remote: Schema.NullOr(Schema.String),
  /** The id of a message whose arrival is not known, when the CLI named one. */
  message: Schema.NullOr(Schema.String),
  url: Schema.NullOr(Schema.String),
  environment: Schema.NullOr(Schema.String),
  /** The folder's code when it was started. A Codex environment names its own repository, which may be another one. */
  origin: Schema.NullOr(Origin),
  branch: Schema.NullOr(Schema.String),
  commit: Schema.NullOr(Schema.String),
  /** The thread and the run here it belongs to. */
  thread: Schema.NullOr(Schema.String),
  run: Schema.NullOr(Schema.String),
  state: CloudSessionState,
  detail: Schema.NullOr(Schema.String),
  /** What the session last answered, cut when it is long; the whole answer is at the provider. */
  answer: Schema.NullOr(Schema.String),
  /** Tokens of the whole session as its CLI counted them; null when it gave no count. */
  usage: Schema.NullOr(Schema.Struct({ inputTokens: Schema.Int, outputTokens: Schema.Int, cachedTokens: Schema.Int })),
  /** How many messages were handed to the CLI. */
  turn: Schema.Int,
  createdAt: Schema.Int,
  updatedAt: Schema.Int,
})
export type CloudSession = typeof CloudSession.Type

export class CloudSessionRefused extends Schema.TaggedError<CloudSessionRefused>()('CloudSessionRefused', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One session, whether another message may go out, and the one thing to do next. */
const CloudSessionView = Schema.Struct({ ...CloudSession.fields, canSend: Schema.Boolean, next: Schema.String })

export const cloudSessions = defineOperation({
  id: 'cloud.sessions',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The cloud sessions this installation knows, newest first: provider, account, the code each started from, where it stands and its one next step. Read from the stored record: no provider is asked, so a state is what was last proven here. A message that may have arrived is `unsure`, and is never sent again by itself.',
  input: Schema.Struct({
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))).annotate({ description: 'How many. Default: 50.' }),
  }),
  output: Schema.Struct({ sessions: Schema.Array(CloudSessionView) }),
  error: CloudSessionRefused,
})

export const cloudAdd = defineOperation({
  id: 'cloud.add',
  kind: 'mutation',
  asksAs: 'records a Claude Code cloud session and the account that will send to it',
  exposure: ['ui'],
  description:
    'Adds a Claude Code cloud session that a person started on claude.ai/code, by its id or its link, to this installation’s record, with the Claude account that will send to it. It contacts no provider and sends nothing: the session stays unfollowed until a message is sent. Adding a session that is already recorded returns that one. Runs only when the person asked.',
  input: Schema.Struct({
    session: Schema.NonEmptyString.check(Schema.isMaxLength(300)).annotate({
      description: 'The session id (`session_…` or `cse_…`) or its `claude.ai/code/<id>` link.',
    }),
    account: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'The Claude account that sends to it and keeps it. Default: the only one that is turned on here.',
    }),
    path: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'Absolute path of a checkout of the session’s repository, to record its origin, branch and commit. Read through git; nothing is sent.',
    }),
  }),
  output: CloudSessionView,
  error: CloudSessionRefused,
})

export const cloudCheck = defineOperation({
  id: 'cloud.check',
  kind: 'mutation',
  personOnly: {
    step: 'open the session at its provider, then run `notre cloud check <session> --found <running|ended|not-there>`',
    undo: 'run `notre cloud check <session>` again with what you found',
  },
  exposure: ['ui'],
  description:
    'Records what a person saw after opening a cloud session at its provider, when this installation cannot know: the last message is being worked on (`running`), its turn ended (`ended`), or it never arrived (`not-there`, only for an `unsure` one). It sends nothing. Runs only when the person asked.',
  input: Schema.Struct({
    session: Schema.NonEmptyString.annotate({ description: 'The id `cloud.sessions` shows.' }),
    found: Schema.Literals(['running', 'ended', 'not-there']).annotate({ description: 'What the provider shows for the last message.' }),
  }),
  output: CloudSessionView,
  error: CloudSessionRefused,
})

/** What one message to a provider does, said before it goes out. */
const SendPlan = Schema.Struct({
  account: Schema.String,
  environment: Schema.NullOr(Schema.String),
  /** What leaves this machine. */
  leaves: Schema.Array(Schema.String),
  warnings: Schema.Array(Schema.String),
  /** How a person goes on from here. */
  next: Schema.String,
})

/** `sent: false` is the plan alone: nothing ran and nothing left this machine. */
const Sent = Schema.Struct({ sent: Schema.Boolean, plan: SendPlan, session: Schema.NullOr(CloudSessionView) })

const message = Schema.NonEmptyString.check(Schema.isMaxLength(100_000)).annotate({
  description: 'What the session is asked to do. It is sent to the provider.',
})
const confirm = Schema.optionalKey(ConfirmOptIn).annotate({
  description: 'Really send it. Only a person may set it; without it the answer is the plan and nothing is sent.',
})
const wait = Schema.optionalKey(Schema.Boolean).annotate({
  description: 'Answer when the turn is over (default), or with `false` as soon as it is recorded. A `notre` command follows a turn only while it runs.',
})

export const cloudStart = defineOperation({
  id: 'cloud.start',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Starts a Codex cloud session in an environment the person already made, through the official `codex` CLI and one account of this installation, and follows its first turn. Without `confirm` it sends nothing and answers with the plan: the account, what would leave this machine and the warnings. Only a person confirms, each time; an agent may show the plan. Not tried against the real service yet. Runs only when the person asked.',
  input: Schema.Struct({
    message,
    /** It becomes one argument of the CLI, so it can never read as a flag. */
    environment: Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][\w.-]{0,127}$/u)).annotate({
      description: 'The id of the Codex environment, from its page on chatgpt.com/codex. It decides the repository.',
    }),
    account: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'The Codex account that starts it and keeps it. Default: the only one that is enabled here.',
    }),
    path: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: 'Absolute path to a clean disposable clone, required to confirm. Nothing of it is sent.',
    }),
    verifiedAccess: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description:
        'After checking GitHub App access and the published environment on Codex, confirm owner/repository once per environment and account. Remove the entry in Settings to ask again on its next start.',
    }),
    wait,
    confirm,
  }),
  output: Sent,
  error: CloudSessionRefused,
})

export const cloudSend = defineOperation({
  id: 'cloud.send',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Sends another message to a Codex or Claude Code cloud session whose last turn is over, with the account that started it and no other. A Codex turn is followed to its end; a Claude Code message is queued by the provider, which answers at once and does not wait, so the session reads `queued` and never done. Refused while the last message may still be running or may have arrived. Without `confirm` it sends nothing and answers with the plan. Only a person confirms, each time. Runs only when the person asked.',
  input: Schema.Struct({ session: Schema.NonEmptyString.annotate({ description: 'The id `cloud.sessions` shows.' }), message, wait, confirm }),
  output: Sent,
  error: CloudSessionRefused,
})

export const cloudStop = defineOperation({
  id: 'cloud.stop',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Asks a Codex cloud session that is followed here to stop its turn, the way Ctrl-C does. The session then reads `stop-asked` until its end is known: asking is not proof that it stopped. A Claude Code session is stopped on its own page: this answers with that link. Runs only when the person asked.',
  input: Schema.Struct({ session: Schema.NonEmptyString.annotate({ description: 'The id `cloud.sessions` shows.' }) }),
  output: CloudSessionView,
  error: CloudSessionRefused,
})
