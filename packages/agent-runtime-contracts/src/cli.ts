import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * One model an external agent's CLI offers one of its profiles: the CLI's own exact id, so a picker offers a pair the CLI
 * can really run. `discovered` means the CLI listed it itself; `configured` means the installation listed it because the
 * CLI documents no safe machine read, and nothing calls that verified.
 */
const ExternalModelChoice = Schema.Struct({
  id: Schema.String,
  source: Schema.Literals(['discovered', 'configured']),
  /** The account ids whose catalog lists it. Never a profile path, a credential or a token. */
  accounts: Schema.Array(Schema.String),
  /** False when no enabled account can serve it right now. */
  available: Schema.Boolean,
  /** The reasoning efforts it takes, least first; empty when it takes none, or nobody knows of one. */
  efforts: Schema.Array(ReasoningEffort),
  description: Schema.optionalKey(Schema.String),
  /**
   * Set on an alias (`opus`): the exact id it resolves to today (`claude-opus-5-5`). A picker shows the alias once with
   * this id beside it instead of listing the same model twice; the exact id stays a choice of its own, so a turn that
   * names it still runs.
   */
  resolves: Schema.optionalKey(Schema.String),
})

/**
 * An external agent's catalog: its choices and how far the bounded read got. `excluded`: the installation's allow-list
 * names none of the models the CLI lists, and `detail` tells a person what to allow instead.
 */
export const ExternalModelCatalog = Schema.Struct({
  choices: Schema.Array(ExternalModelChoice),
  state: Schema.Literals(['discovered', 'configured', 'unread', 'excluded', 'unavailable']),
  detail: Schema.String,
})
export type ExternalModelCatalog = typeof ExternalModelCatalog.Type

/**
 * The seam an account plugin fills: which exact model ids an external agent's CLI offers, per account profile, so a
 * picker can offer a (agent, model) pair instead of a name the CLI may refuse. Listing never starts a CLI (owner round
 * 37): a plain ask answers what an earlier read recorded; only `read: true` (`agents.list { readModels: true }`, the AI
 * accounts panel) starts the CLI once per stale profile, sends no prompt and spends no tokens.
 */
export const agentExternalModels = defineOperation({
  id: 'agent.external.models',
  kind: 'query',
  description:
    "The exact model ids an external agent's CLI offers for its enabled accounts: discovered when that CLI documents a machine read (Claude Code, Codex, OpenCode, Copilot, Vibe's cache), else configured (cli.<kind>.models or the kept list); cli.<kind>.extraModels adds configured ids to either. Answers the recorded readings; `read: true` starts each stale profile's CLI for one page, spending no tokens. Never returns a path or a credential.",
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    read: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Start each stale profile's CLI to read its catalog (process time, no tokens); without it only what an earlier read recorded.",
    }),
  }),
  output: ExternalModelCatalog,
  matchKey: input => input.agent,
})

/** The official CLI an installation configured for an agent: the executable and the arguments placed before its own. */
export const ExternalCli = Schema.Struct({ binary: Schema.String, args: Schema.Array(Schema.String) })
export type ExternalCli = typeof ExternalCli.Type

/**
 * The seam an account plugin fills: the CLI it was told to run for an agent (`ai-accounts.cli.<kind>.binary`), so the
 * runtime's availability check and its spawn use the executable the account reads use. Null when nothing was configured:
 * the runtime then runs its own `binary`, else its protocol's name on `PATH`.
 */
export const agentExternalCli = defineOperation({
  id: 'agent.external.cli',
  kind: 'query',
  description:
    "The official CLI configured for an external agent (the account plugin's cli.<kind>.binary and args), or null when none is: the executable its turns and availability check use. Reads configuration only; starts no process.",
  seam: true,
  input: Schema.Struct({ agent: Schema.String }),
  output: Schema.NullOr(ExternalCli),
  matchKey: input => input.agent,
})
