import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/** The harnesses whose accounts can be imported; each one's reader lives next to this contract. */
const ImportSource = Schema.Literals(['dsh'])

export class AccountsImportFailed extends Schema.TaggedError<AccountsImportFailed>()('AccountsImportFailed', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/**
 * One source row and where it went: a home attached, a secret bound, or the reason it stayed behind with the next step.
 * Identity and layout only: never a key, a token or a file's content. A keyed row keeps the *name* of the environment
 * variable the source reads, which is what a person needs to bind a notrecode secret instead.
 */
export const ImportRow = Schema.Struct({
  /** The row's id in the source (a DSH route slug, `claude_work_<32 hex>`). */
  sourceId: Schema.String,
  /** The kind the source wrote the row with (`codex`, `claude`, `opencode-go`, `github-copilot`, `mistral`, …). */
  sourceKind: Schema.String,
  displayName: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  /** `codex`: the shared Codex home. `claude`: its `CLAUDE_CONFIG_DIR`. `vibe`: its `VIBE_HOME`. Null: the CLI's own default home. */
  home: Schema.NullOr(Schema.String),
  /** `codex`: the per-account home holding a private `auth.json`, when the row splits it from the shared one. */
  shadowHome: Schema.NullOr(Schema.String),
  /** A keyed row's environment variable *name*; the value stays the source's and is never read. */
  keyVariable: Schema.NullOr(Schema.String),
  /** The source's pay-as-you-go toggle, which becomes `allowExtraUsage`. */
  extraUsage: Schema.Boolean,
  /** `home`: attach an official CLI home; `secret`: bind a notrecode secret alias; `skipped`: not importable as it stands; `conflict`: an id or home another account holds. */
  action: Schema.Literals(['home', 'secret', 'skipped', 'conflict']),
  /** The account kind it becomes, or null when it stays behind. */
  kind: Schema.NullOr(Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity', 'api'])),
  /** The account id (`notre accounts list` shows it): the source id itself, so a route naming it names the same account. */
  account: Schema.NullOr(Schema.String),
  /** The absolute official CLI home it attaches, or the `secret:ALIAS` it binds. */
  target: Schema.NullOr(Schema.String),
  /** Whether this run created the account (a preview never does). */
  imported: Schema.Boolean,
  /** Why the row stayed behind, and what holds it. */
  reason: Schema.NullOr(Schema.String),
  /** What to do about it, in the person's words, with a copyable command. */
  hint: Schema.NullOr(Schema.String),
})
export type ImportRow = typeof ImportRow.Type

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

const ImportCounts = Schema.Struct({
  /** Source rows read. */
  rows: Count,
  /** Rows whose home can be attached. */
  home: Count,
  /** Rows whose key binds an existing `secret:` alias. */
  secret: Count,
  /** Rows that stay behind, with their reason. */
  skipped: Count,
  /** Rows whose id or home another account already holds. */
  conflict: Count,
  /** Accounts created by this run. */
  imported: Count,
})

export const ImportResult = Schema.Struct({
  /** The one file read (DSH: `<DSH_HOME>/plugins/ai-accounts/accounts.json`). */
  source: Schema.String,
  /** True when the accounts were created; false for a preview, which writes nothing. */
  applied: Schema.Boolean,
  rows: Schema.Array(ImportRow),
  counts: ImportCounts,
  hint: Schema.String,
})
export type ImportResult = typeof ImportResult.Type

const SecretRef = Schema.String.check(Schema.isPattern(/^secret:[A-Za-z_][A-Za-z0-9_]*$/))

export const accountsImportFrom = defineOperation({
  id: 'accounts.importFrom',
  kind: 'mutation',
  asksAs: { does: 'imports accounts', onlyWith: ['apply'] },
  exposure: ['admin'],
  description:
    "Imports the AI accounts DSH already signed in, with no second sign-in: `source: dsh` reads DSH's account metadata (<DSH_HOME>/plugins/ai-accounts/accounts.json, bounded; keys, tokens and file contents are never read or shown) and previews, or with `apply` creates, one account per row through accounts.add, keeping the DSH id and pointing at the official CLI home DSH already uses (adopted, never owned or copied). Codex maps to its effective home (the shared one, a private shadow, or a DSH-managed one), Claude to its CLAUDE_CONFIG_DIR, Vibe to its VIBE_HOME; a keyed OpenCode Go, Mistral or Command Code row becomes an API-key account on `secret:<the variable DSH names>` when notrecode's secrets or the keys DSH saved hold that name (the key is resolved server-side at call time, never read here or copied); an OpenCode or Copilot CLI home only when `homes` names one. A person at this installation runs it: agents and remote callers are refused. Runs only when the person asked.",
  input: Schema.Struct({
    source: ImportSource.annotate({ description: 'The source to import from: `dsh`.' }),
    from: Schema.optionalKey(Schema.NonEmptyString).annotate({
      description: "The source's home (DSH: `$DSH_HOME`, else DSH's own default home); only its account metadata file is read.",
    }),
    apply: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Create the accounts through accounts.add; without it this is a preview that writes nothing.',
    }),
    only: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
      description: 'The source row ids `apply` creates (the rows a person ticked); omitted, every importable row is created.',
    }),
    homes: Schema.optionalKey(Schema.Record(Schema.String, Schema.NonEmptyString)).annotate({
      description:
        'A JSON object mapping a source row id to an existing official CLI home, as an absolute path: what an OpenCode or Copilot row needs, and what overrides the home a row names.',
    }),
    secrets: Schema.optionalKey(Schema.Record(Schema.String, SecretRef)).annotate({
      description:
        "A JSON object mapping a source row id to an existing `secret:ALIAS` in NOTREcode's own store: another alias for a keyed OpenCode Go, Mistral or Command Code row than the variable DSH names.",
    }),
  }),
  output: ImportResult,
  error: AccountsImportFailed,
})
