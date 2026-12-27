# @notrecode/ai-accounts

Several AI accounts per provider, the way t3code and `@dshfiles/ai-accounts` run them: Claude Pro/Max/Team, ChatGPT/Codex
Plus/Pro, OpenCode Go, GitHub Copilot, Mistral Vibe and Google Antigravity subscriptions and plain API keys, on this machine or on a fleet
worker. Each turn or model call picks an account through a strategy, skips signed-out and exhausted ones, and falls back
to the next account when a provider refuses one for quota.

**Subscriptions are only ever used through the provider's official CLI** (golden rule 7). Every subscription account
is an isolated CLI profile directory, selected by environment variables. notrecode never reads, copies or prints the
tokens inside it; status and quota come from the CLI's own commands. API-key accounts store a `secret:ALIAS`
reference, resolved server-side.

## What it provides

| Export                                                                     | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `aiAccountsPlugin(options?)`                                               | The accounts plugin: SQLite tables, the `accounts.*` operations, the built-in strategies, and the `agent.external.account` seam that agent-runtimes calls. Setup needs `SqlClient`, `FileSystem`, `Path`, `ChildProcessSpawner`; `Secrets` (models) is optional.                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `aiAccountsModelsPlugin()`                                                 | Routes `models.invoke` through API-key accounts: `models.account` selects among them, a quota/credential refusal falls back to the next key, `models.list` marks those providers available. Loaded by the `ai-accounts` built-in next to `aiAccountsPlugin`; without the models plugin it contributes nothing.                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `AiAccountsOptions` (also `@notrecode/ai-accounts/options`, Schema only)   | Plugin options (Schema): `profilesRoot`, `strategy`, `probeOnSelect`, `probeDeadlineMs`, `statusTtlMs`, `keyStatusTtlMs`, `quotaTtlMs`, `exhaustedQuotaTtlMs`, `refreshIntervalMs`, `exhaustedCooldownMs`, `probeTimeoutMs`, `quotaReadTimeoutMs` (a quota read, which a turn waits on only for an account that could be billed; 30 s), `stopBeforeFullPercent` (points left in a plan window when an account whose provider bills extra usage stops, 0 to 50; 2), `cliTimeoutMs`, `loginTimeoutMs`, `cli` (binary override per kind), `agents` (agent id → kind), `remoteTurns` (lease accounts whose profile lives on a fleet worker; off), `signInEndNotice` (on), `signInEndCheckMs` (10 minutes), `timeZone` (the serving machine's). |
| `accounts*` operations, `Account`, `AuthStatus`, `Quota`, `QuotaWindow`, … | Contracts (also at `@notrecode/ai-accounts/contracts`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `profileEnvironment(kind, dir)`                                            | The variables that select a CLI profile (paths only; `null` removes an inherited credential variable).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

### Operations

| Operation                                                | Kind             | What                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| -------------------------------------------------------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `accounts.list`                                          | query            | Accounts with their last recorded auth status and quota. Runs no CLI.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `accounts.detect`                                        | query            | The official CLI logins already on this machine: each CLI's default profile directory that exists (`CLAUDE_CONFIG_DIR` or `~/.claude`, `CODEX_HOME` or `~/.codex`, `$XDG_DATA_HOME/opencode`, `COPILOT_HOME` or `~/.copilot`, `VIBE_HOME` or `~/.vibe`, `~/.gemini/antigravity-cli`), and the account using it. Only existence is checked, except for Copilot, whose own record of who signed in is read: a folder naming nobody is not adoptable. The `gh copilot` extension is reported, not adoptable.                                                                                                                                                                                                                                                                                                                                                                     |
| `accounts.adopt`                                         | mutation         | One account (`<kind>-default`, label `adopted`) per detected login nobody uses yet, on the CLI's own profile; never owned, so `accounts.remove` never deletes it. The `ai-accounts/adopt-logins` step of `notre setup` and the first-run checklist.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `accounts.declare`                                       | mutation         | Creates the accounts the active user profile declares (`accounts` in its home profile), once per process on the first `accounts.list`/`accounts.detect`. A declaration matching an unused official CLI login adopts it; one without gets its own profile directory to sign in to. Never reads a token. A declaration only a person can finish (an API key needs its models provider) comes back with the exact command. An account a person removed stays removed.                                                                                                                                                                                                                                                                                                                                                                                                            |
| `accounts.add`                                           | mutation         | Adds an account. Subscription kinds get `<profilesRoot>/<kind>/<id>` created with mode 0700, or adopt an existing `profileDir`; remote hosts create it through `fleet.run`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `accounts.login`                                         | mutation         | `instructions` (default): the official command, its environment and one copyable shell line. `interactive`: runs it on this terminal, then checks the status. `device` (codex, copilot): runs the CLI's device flow on this machine, answers the page and the one-time code to the caller and raises the blocking waiting notice in their inbox until it ends.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `accounts.status`                                        | query            | Asks the CLI (`claude auth status --json`, `codex login status`, `opencode auth list --standalone --format json`, `agy login --status`) or resolves the API key's secret. Copilot: the last recorded outcome (its CLI login, or a turn refused as signed out) with its time; Vibe: `unknown` (no status command). `signInEndsAt` is when the CLI says the sign-in ends (`claude auth status --json`); null where the CLI names no date (Codex and the others), which reads as unknown.                                                                                                                                                                                                                                                                                                                                                                                        |
| `accounts.quota`                                         | query            | Claude: the `get_usage` control request over `claude -p --input-format stream-json` (session, weekly, model-scoped windows, extra usage). Codex: app-server `account/rateLimits/read`. OpenCode Go: `opencode api GET /api/experimental/usage/limits --standalone` (rolling 5 h, weekly and monthly windows; needs opencode 2.2.0+). Antigravity: `agy usage --json` (each group of models, Gemini or Claude and GPT, is a model window of its own; none is the plan). Copilot: `account.getQuota` of the CLI's own server mode (`copilot --headless --stdio`): the monthly allowance used, its limit and the reset date (AI credits, or premium requests on an annual plan from before June 2026; the answer does not say which). Vibe: `unknown` with the reason. Mistral API-key accounts: API credit and Vibe & Studio, when the key can read them. No prompt, no tokens. |
| `accounts.models`                                        | query            | The model identifiers one enabled account may run, as its official CLI spells them: `opencode models --standalone` runs inside that account's own `XDG_*` home (OpenCode 2 would otherwise ask one background service shared by every profile), so the OpenCode Go (`opencode-go/<model>`) and free (`opencode/<model>-free`) ids that profile is entitled to come back and no other profile's do. Bounded to 200, sorted, unique, and only documented `<provider>/<model>` lines. A listing the CLI cannot answer is a refusal with the command to run by hand, never an empty catalogue. Starts that CLI (no tokens) for the person at this machine or a caller granted `accounts.models`; an agent turn and a guest are refused.                                                                                                                                           |
| `accounts.enable`                                        | mutation         | Routing may use the account again.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `accounts.disable`                                       | mutation         | Routing skips the account; profile, login and history stay.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `accounts.remove`                                        | mutation         | Requires `confirm: true`. `deleteProfile: true` deletes a profile notrecode created (never an adopted one).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `accounts.markRefused`                                   | mutation         | A provider refused the account: `quota` (skipped until the fullest window resets, else the cool-down) or `auth` (skipped until a status check sees it signed in).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `accounts.observeRateLimits`                             | mutation         | Windows a CLI reported during a turn, merged into the last reading as a fresh one: a rejected plan window exhausts the account until its reset, an admitted turn lifts a runtime cool-down. No process.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `accounts.refresh`                                       | query            | Re-reads stale accounts (status, quota) through their CLIs, concurrently, one read per account at a time; returns the accounts with their readings.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `accounts.select`                                        | query            | Filters (kind, provider, host, labels, exclude), skips disabled/signed-out/exhausted accounts, ranks the rest, records the choice (round-robin, sticky).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `accounts.rank`                                          | query            | One `impl` per strategy, matched by name: `priority`, `most-remaining`, `expires-first`, `round-robin`, `sticky`. Plugins add strategies with another matched impl.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `accounts.provision.plan`                                | mutation         | Plans putting one account on another enrolled machine: the credential kind, how the credential policy allows it, the destination, and a plan digest. Nothing leaves the machine; refused for a kind the policy may not copy, a target that is not a confirmed paired machine, or a copy that names no secret-store alias.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `accounts.provision.approve`                             | mutation         | The owner’s one approval, bound to the digest the plan answered. Only the person themselves: an agent, an automatic step or plugin, a guest, and a paired device calling with its own grant, are refused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `accounts.provision.send`                                | mutation         | Releases an approved plan for delivery, after re-reading the policy and the target’s enrollment. Without a provisioning transport loaded it refuses `transport`: nothing left the machine and the approval still stands.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `accounts.provision.receive`                             | mutation         | The target’s side: records that a credential arrived and puts it where the plan said. Refuses `transport` until the transport lands; never answers a secret value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `accounts.provision.revoke`                              | mutation         | Withdraws a plan, an approval or a sent delivery (`confirm: true`). A credential already received cannot be recalled, and the refusal says where to remove it.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `accounts.provision.list`                                | query            | The receipts: account, machine, transfer, destination, state and who approved it, newest first. Owner only; never a credential or a secret value.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `agent.external.account`, `agent.external.accountFailed` | query / mutation | Registered here, defined by agent-runtimes: the account (and profile environment) a Claude Code / Codex / OpenCode / Copilot / Vibe / Antigravity turn runs as, and the refusal report that moves the next attempt to another account.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `agent.external.rateLimits`                              | mutation         | Registered here, defined by agent-runtimes: a turn's rate-limit report, recorded through `accounts.observeRateLimits`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `agent.external.planCheck`                               | query            | Registered here, defined by agent-runtimes: whether a running turn may go on, or its account has to stop inside its plan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `agent.external.room`                                    | query            | Registered here, defined by agent-runtimes: until when a turn started now would wait, because every account it may run as is spent; it reads no quota.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `accounts.working`                                       | query            | How many threads each account is working for: the account each thread was last routed to (the `ai_accounts_sticky` row every `accounts.select` with a thread writes, external CLI leases included) joined with the thread runs still going; the status bar chip's count and its card.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `accounts.thread`                                        | query            | The account a focused thread runs as (the per-thread routing record), which the status bar's chip and cards read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `accounts.useForThread`                                  | mutation         | Pins an account to one thread (`pinned` in the routing record): `accounts.select` puts a person's choice first under every strategy while it is usable, and a fallback never overwrites it. Refused, with nothing stored, when the thread's agent runs only as other accounts; with `rest: "any"` the choice leads the agent's own.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |

## The status bar

ai-accounts contributes `statusbar.items` (an island, plugin-first): one chip per enabled account with its initials, a bar
for its fullest non-model window, the percent and the reset countdown when full, and every window in its tooltip. A press
opens the account cards (each window's bar and reset, extra usage, the Enable toggle); a chip shows "N
threads running" from `accounts.working`, the bar's "N running" for that account: a parked thread counts in neither.
The server reads who works once per change for all open pages, and stops when the last one closes.
A page hears what another server of the installation stored within `followOtherServersMs` (5 s). The cards popover's head and the bar's total working count wait in
[plans/31](../../plans/31-deferred.md#the-thread-list-and-account-status-bar).

## Importing the accounts DSH already signed in

DSH keeps each subscription's login in that CLI's own home (`CODEX_HOME`, `CLAUDE_CONFIG_DIR`, `VIBE_HOME`, the OpenCode XDG dirs, `COPILOT_HOME`) and records only identity and layout in `<DSH_HOME>/plugins/ai-accounts/accounts.json`. notrecode does the same, so the homes DSH already holds are attached rather than signed in twice: `notre accounts import-from dsh` (or **Import from DSH** in Settings › AI accounts) previews, `--apply` (the dialog's **Import**) creates the accounts. It is `accounts.importFrom { source: 'dsh' }`, built into ai-accounts so it works with dsh-compat off.

| DSH row                                 | What it maps to                                                                                                                                                                                                  | What it needs                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `codex`                                 | the row's effective Codex home: the shared `homePath` used directly, a DSH-managed private home (`…/plugins/ai-accounts/homes/<id>`) used directly, or a `shadowHomePath` that already holds its own `auth.json` | the directory must exist; a shadow DSH never materialized is reported with the `CODEX_HOME=<path> codex login` line                                                                                                                                                                                                                                                                                                                                                                                |
| `claude`                                | `CLAUDE_CONFIG_DIR` (`homePath`)                                                                                                                                                                                 | an absolute path; empty in DSH means `~/.claude`, which is never guessed                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `vibe`                                  | `VIBE_HOME` (`homePath`)                                                                                                                                                                                         | the same                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `opencode-go`, `mistral`, `commandcode` | an `api` account with `provider` `opencode-go` / `mistral` / `commandcode` on `secret:<apiKeyEnv>`, enabled or not as in DSH                                                                                     | that name resolves here: notrecode's own secrets, or the keys DSH saved (`refs` in `$DSH_HOME/.credentials.yaml`), which the read-only `dsh` secret backend reads at call time and never copies (`ai-accounts.dshCredentials: false` turns it off); `--secrets` binds another alias; a Mistral or Command Code row with no such name (DSH's `authSource: cli`) binds `secret:DSH_<ROW>`, the key that row's official CLI saved (Vibe's `.env`, `<COMMAND_CODE_HOME>/auth.json`), read the same way |
| `github-copilot`                        | a `copilot` account with its own private profile, signed in with `secret:DSH_<ROW>` (the GitHub token DSH's own Copilot sign-in holds), which the CLI starts with as `COPILOT_GITHUB_TOKEN`                      | the `dsh` backend finds that grant; `--homes` attaches an existing `COPILOT_HOME` instead                                                                                                                                                                                                                                                                                                                                                                                                          |
| anything else                           | nothing                                                                                                                                                                                                          | reported with the reason and the command to add or sign in a profile of its own                                                                                                                                                                                                                                                                                                                                                                                                                    |

A home DSH wrote as `~/.claude` is read as `$HOME/.claude`, as DSH expands it. The account id is the default slug, `<provider>-<label slug>` from the row's name (`Claude A` → `claude-a`, `OpenCode Go Mathias` → `opencode-go-work`; two rows that would share one get `-1`, `-2`), so an import names accounts for what they are instead of for the route they came from, is stable across runs and a second `--apply` changes nothing. An id a different existing account already holds is **reserved and reported, never overwritten**; removing an imported account with `accounts.remove --delete-profile` keeps the home, because the import adopted it. Rows without a reusable home get copyable steps (`notre accounts add --id … --kind …`, then `notre accounts login …`) instead of a guess; nothing is signed in here. One boot after the upgrade renames the ids the old derivation made (`claude_work_<32 hex>`) and follows them into stored references and config files (`src/account-id-sweep.ts`). The store names homes on this machine, so the operation refuses an agent, a remote caller or a project config before it opens the file.

`src/import-dsh.ts` adapts the stored account-row fields and Codex effective-home rules of dshfiles `4ffaf167750e` `plugins/@dshfiles/ai-accounts/src/{account-home-policy,account-store,account-config}.ts` (MIT); its credential materializer and runtime account API are not carried over, and no dshfiles source is copied.

## Accounts a profile declares

A home profile (`<home>/profiles/<name>.json`, made active with `notre profiles use <name>`) may list the accounts a person
expects:

```json
{
  "format": "notrecode.profile",
  "version": 1,
  "name": "mine",
  "accounts": [
    { "provider": "claude", "name": "claude-work" },
    { "provider": "codex", "name": "codex-work" },
    { "provider": "opencode", "name": "opencode-go-work", "note": "OpenCode Go" }
  ]
}
```

The block is references only: a provider (`claude`, `codex`, `opencode`, `copilot` or `api`), the account id, and for an
API key its `secret:ALIAS`. ai-accounts reconciles it on the first `accounts.list`/`accounts.detect` of a process
(`accounts.declare`, also a command): the first declaration of a provider with an unused detected login adopts that login
on the CLI's own profile, and a declaration with none gets its own profile directory (0700) to sign in to, so
`notre accounts list` shows the ids the profile names. Nothing is read from a CLI's token files, and `notre doctor` warns
about a declared account nobody created, with the command that finishes it. `provider: "api"` is reported with its exact
`notre accounts add …` line: an API key needs the models provider it pays for, which a profile does not carry.
`accounts.remove` is remembered: a declaration never creates that id again, nor adopts the CLI login it held, until
`accounts.add` or `accounts.adopt` brings it back.

## A second account of the same provider

Two accounts of one provider are two CLI logins, or two API keys. Both ways keep them apart: a subscription account gets
its own CLI profile directory, an API key is a reference resolved server-side.

1. **A CLI login** (what a subscription uses: OpenCode Go, Claude Max, ChatGPT/Codex). Each account has its own profile
   directory under `<home>/ai-accounts/profiles/<kind>/<id>`, so two logins coexist:

```sh
notre accounts add --kind opencode --id opencode-go-work
notre accounts login --account opencode-go-work          # prints the four XDG_* variables + opencode auth login --standalone
notre accounts status --account opencode-go-work         # "unauthenticated: …" until the sign-in finishes
notre accounts list                                         # both accounts, each with its own auth state
```

`notre accounts login` also takes `--mode interactive` to run the CLI in this terminal. From another device (a phone, a
remote owner), `--mode device --remote` runs a Codex or Copilot account's documented device flow on the serving machine instead
(a one-shot `notre` without `--remote` refuses it, since its exit would stop the CLI before anyone enters the code):
the answer carries the page and the one-time code, the `ai-accounts` producer raises the blocking
`accounts.device-login-waiting` notice in the caller's inbox (never with the code), a repeat by the same person reads
the same login again, anyone else is refused while it waits, and the notice closes once the login ends. An account
already signed in on the CLI's default profile is adopted rather than duplicated: `notre accounts adopt` (or
`accounts.detect`, which marks the ones nobody uses).

2. **An API key** (what a model route uses, e.g. `opencode-go/deepseek-v4.1-flash`). The key stays an environment
   variable; the account stores only `secret:ALIAS`:

```sh
export NOTRECODE_SECRET_OPENCODE_GO_WORK_API_KEY=…      # resolves secret:OPENCODE_GO_WORK_API_KEY
notre accounts add --kind api --id opencode-go-work --provider opencode-go --secret secret:OPENCODE_GO_WORK_API_KEY
notre accounts status --account opencode-go-work         # "secret:… resolves" once the variable is in the server's env
```

`provider` is the models provider prefix (`opencode-go`, `anthropic`, `openai`, `deepseek`…), so `notre models list`
marks its models ready. Routing between the accounts follows `accounts.rank` (default `priority`: `--priority -1` runs
one first).

## Use

```ts
import { aiAccountsModelsPlugin, aiAccountsPlugin, accountsAdd, accountsLogin, accountsQuota } from '@notrecode/ai-accounts'

// plugins: [modelsPlugin(), claudeCodeRuntime(), aiAccountsPlugin({ strategy: 'most-remaining' }), aiAccountsModelsPlugin()]
const work = yield * kernel.invoke(accountsAdd, { kind: 'claude', displayName: 'Claude Max (work)' })
const login = yield * kernel.invoke(accountsLogin, { account: work.id })
// login.shell: env -u ANTHROPIC_API_KEY … CLAUDE_CONFIG_DIR=~/.notrecode/ai-accounts/profiles/claude/claude-1 claude auth login
yield * kernel.invoke(accountsQuota, { account: work.id }) // { windows: [Session 37%, Weekly 23%, …], remainingPercent: 63 }
yield * kernel.invoke(accountsAdd, { kind: 'api', provider: 'deepseek', secret: 'secret:DEEPSEEK_KEY' })
// Now every `agent.run` with agent 'claude-code' runs as a selected Claude account, and deepseek/* model calls as a selected key.
```

## OpenCode Go: a subscription account or an API-key account

OpenCode Go has two sanctioned paths, and they do not overlap:

1. **The OpenCode CLI subscription (this plugin).** A profile per account, signed in through the CLI, used for agent
   turns (`opencode` runtime in `@notrecode/agent-runtimes`) and for OpenCode Go quota readings:

   ```sh
   notre accounts add --kind opencode --id opencode-go-work
   notre accounts login --account opencode-go-work     # or mode interactive
   notre accounts add --kind opencode --id opencode-go-work
   notre accounts login --account opencode-go-work
   notre accounts status --account opencode-go-work
   notre accounts quota --account opencode-go-work    # rolling 5 h, weekly, monthly
   notre accounts models --account opencode-go-work   # that profile's opencode-go/* and free model ids
   ```

   Each account gets its own `$XDG_{CONFIG,DATA,STATE,CACHE}_HOME` under
   `<profilesRoot>/opencode/<id>` (`opencode.db` holds that profile's credentials; notrecode never reads it), so two
   subscriptions run side by side and routing picks one per turn. `notre accounts detect` / `notre accounts adopt` find an
   existing default login (`$XDG_DATA_HOME/opencode`). Quota needs **opencode 2.2.0 or newer** (the usage-limits endpoint
   landed on 2026-10-27; 2.0.20 answers HTTP 404 and the reading stays `unknown` with a hint naming that version).
   `notre accounts models` lists what that one profile may run, through `opencode models --standalone` in its own XDG
   home: two signed-in profiles answer differently, and a binary too old for `models` is a refusal naming the command,
   never an empty catalogue. OpenCode's free ids (`opencode/*-free`) are the CLI's own free tier, not DSH's Free Model
   offering.

2. **An OpenCode Go API key (models routing).** A pay-as-you-go key the `@notrecode/models` plugin uses for model calls
   through `opencode-go/*` providers, no CLI profile and no subscription:

   ```sh
   notre accounts add --kind api --provider opencode-go --secret secret:OPENCODE_GO_API_KEY
   ```

   The key is resolved server-side from that environment variable; its quota is not a plan window, so `accounts.quota`
   says so and spend shows in `usage.report`.

Use the subscription for agent turns, the API key for model calls. A `--kind api` account never routes a turn to the
OpenCode CLI, and a `--kind opencode` account never bills the API.

## Subscriptions as the default route (`models.recommend`)

A subscription is not a model route: its turns run through the official CLI as an external agent (`claude-code`, `codex`, from `@notrecode/agent-runtimes`). A `finalize` on `models.recommend` (`src/subscription-route.ts`) names the agents of enabled subscriptions their CLI reports signed in (a login never checked, such as one just adopted, is checked once with its own status command): `agents` when the runtime is loaded and the agent is not the default yet, `runtimesMissing` when it is not loaded, and why in `reason` (a subscription costs nothing per call, so it is the cheapest usable route). `notre setup` then turns the runtimes on (`ai-accounts/agent-runtimes`, `notre plugins enable agent-runtimes`) and names the agent a person can pick (`notre chat --agent codex`, the composer's model picker); nothing makes it a default. OpenCode and Copilot have no runtime, so they are never named. Dogfooding F7 ([verification/README.md](../../verification/README.md#dogfooding-a-pass)).

## How routing works

1. `accounts.select` lists the accounts of the kind on the host (`local` by default: a local CLI turn needs a local
   profile), drops disabled, excluded, signed-out (`auth.state === 'unauthenticated'`) and exhausted ones, and asks
   `accounts.rank` with the configured strategy. A turn's admission (strict or not) never runs a CLI read: it decides on
   the recorded readings (one exception, step 3), and the stale ones are re-read in the background `admissionRefreshDelayMs` (3 s) after the
   turn starts. Unknown is not absent: strict routing runs an account whose sign-in or quota is unread, stale or timed
   out, marks the run's quota `unknown`, and ranks accounts with proven headroom first; only a recorded sign-out, a
   known spent window (named with its reset) or a provider's refusal holds it, and the CLI refuses a plan really spent.
   Vibe is the exception for sign-in: a Vibe profile with no sign-in of its own falls back to the machine's keyring, so
   its strict lease reads its status first (bounded by `probeDeadlineMs`) and needs a sign-in owned by that profile.
   **Who leads.** The account a person chose for the thread (`accounts.useForThread`), then the one whose prompt cache
   still holds the conversation (`warmAccount`), then the strategy's order; each only while it may be used. A turn names
   its warm account from the session's latest request: same model, and no older than that cache's lifetime (an hour for
   Claude Code, counted from the keep-warm ping when one renewed it). Once it has expired nothing holds the thread, and it
   goes where the strategy sends it. A plugin that wants every turn ranked afresh drops the field with a `prepare` on
   `agent.external.account`.
   **`expires-first`** (off unless `strategy` names it) sorts by the percentage left of the week or month divided by the hours
   until it is lost: that window's reset, or the end of the sign-in when that is earlier. With several such windows the
   one with the least left counts. Accounts with no known end follow, and an account with under 5 % left in any plan
   window comes last, because a long turn could not finish there. It compares percentages, not plan sizes, only orders
   accounts of one kind that may already be used, and starts no extra usage or API credit. `most-remaining` steps of an
   agent's own account set keep their order.
2. Status and quota are what `accounts.status`/`accounts.quota`, turn reports and runtime refusals recorded; see
   [Keeping quota fresh](#keeping-quota-fresh).
3. An account is exhausted when every lane its reading names is spent, and the user did not allow billed extra usage
   (`allowExtraUsage`, default false), until the last spent window's reset; or when a runtime reported a quota refusal,
   until the fullest window's reset, else `exhaustedCooldownMs` (15 minutes). It lifts by itself. A window may declare the
   routes it gates (`QuotaWindow.gates`), and only those block: Mistral bills `api-credit` (`mistral/*`) and
   `vibe-studio` (the `vibe` lane) on one account, so a spent API credit holds `mistral/*` calls and leaves `vibe` turns
   alone (`Quota.limitedRoutes` names what is spent, and every surface reads the same rules in `quota-lanes.ts`). A
   window that names no lane is a plan window and holds the whole account, as it always did.
   **Account maximum.** In AI accounts → Settings, enter a percentage for Session, Weekly or Monthly.
   The same edit is available with `notre accounts update work --maximum-window weekly --maximum-percent 40`.
   Use `--clear-maximum` in place of `--maximum-percent 40` to remove it. Only a person can approve either change.
   Each maximum counts all usage the provider reports in that window. Work already running can go slightly past it.
   Reaching one maximum is enough to move work to another allowed account. A saved pin stays in place.
   Missing or pre-reset usage needs a fresh reading. Current readings remain usable during retries for
   `maximumReadingAgeMs` (30 minutes by default). After that a turn stops at its next step if usage is still unknown.

   **Inside the plan.** A provider whose extra usage is on does not refuse a turn when a window fills up, it bills it. An
   account with that switch on at the provider and `allowExtraUsage` off here therefore stops `stopBeforeFullPercent` (2)
   points before a plan window is full (`plan-guard.ts`). A reading proves room only as long as the window could not have
   filled since (1 point a minute for a session, 0.2 for longer windows; measured on this project's reading history),
   and for 15 minutes at most once a window stood above 80 %: an older one is read again before the turn, and with no answer the turn goes to another account or is refused with the
   way out. This is the one read a turn's admission waits for. While a turn runs, agent-runtimes asks
   `agent.external.planCheck` after each rate-limit report and every minute, and ends the CLI when a reading says full; a
   running turn is never ended on a guess. A turn that had produced nothing moves to the next account; one that had fails
   with the reset time and keeps its session. One model's full week stops turns on that model, and turns that name no
   model; other models run on. When a reading shows more billed extra usage than the one before, or the CLI says it is
   billing, the account stays out until its shortest plan window resets (`Quota.billedUntil`), and a later reading does
   not bring it back sooner. Extra usage billed by another app on the same login counts too, since a reading cannot tell
   them apart. A turn's subagents on another model are covered by that amount only. Accounts signed in as the same person fill the same windows, so a report or
   refusal of one counts for all of them.

4. External turns: agent-runtimes asks `agent.external.account` for a lease (`{ account, environment, host }`), spawns
   the CLI with that environment (or streams it on `host` when the account's profile lives on a fleet worker, see
   [Turns on a remote worker](#turns-on-a-remote-worker)), and on a quota or sign-in refusal reports `agent.external.accountFailed`
   and, _before any output_, retries with the next account (`accountAttempts`, default 3). A CLI session lives in the profile that created it:
   the session marker records the account, and a turn on another account asks `agent.external.session.carry` to copy it
   ([src/session-carry.ts](src/session-carry.ts)): a Claude Code session file and its side folder, found by the session
   id under `<profile>/projects/`, land in the same project folder of the new profile (complete records only, through a
   rename; the source stays; on a Mac every copied file is a clone, which takes no disk until one side changes; a copy that already extends the source is kept; its `todos/<session>-*` follow). Other kinds, or a profile on a worker, answer
   `carried: false` and the turn starts a fresh session. With no account of the
   kind configured the CLI keeps its own default login, as before; so does an external agent the `agents` option does
   not map (a custom `externalAgentPlugin` such as `claude-hang`), through a `default`-strength unkeyed impl the keyed
   ones override (`test/accounts.test.ts`; without it the turn failed with `no implementation of agent.external.account
   applies`, `verification/acceptance/test/08`).
5. Model calls: `aiAccountsModelsPlugin` pins `request.account`; a `quota`/`auth` `ModelError` before the first part
   records the refusal and tries the next key, inside the models fallback chain (every key of a model before another
   model).

An API-key account may be limited to named models (`models`, a list of `<provider>/<model>` ids set with
`accounts.update` and stored in the `models` column; `null` clears it and every model of the provider is allowed).
`accounts.select` skips an account whose list omits the requested `model`, `pinRefusal` refuses a pin on it naming what
it allows and the command to change the list, and `models.list` marks a model unavailable when every local enabled
account for its provider has a list that omits it. The list is enforced at routing, not in `accounts.modelSettings`,
which stays display-only curation.

## Turns on a remote worker

An account whose CLI profile lives on a fleet worker (`accounts.add { host: 'w1', profileDir }`) can run the turn there:
set `remoteTurns: true`. `agent.external.account` then leases the local accounts first and, when none is usable, asks each
worker host that holds a `kind` account for one; the lease carries `host`, and agent-runtimes streams the CLI on that
worker through `fleet.exec` (by id, so neither plugin imports the other). Nothing changes for an installation that leaves
the option off: a remote account is not leased, and with no local account the CLI keeps its own login.

The worker must be connected (`fleet.workers`) and run a notrecode with `fleet.exec`; without the fleet plugin, or with a
worker disconnected, the turn fails with the way out.

Status and quota read on the worker that holds the profile through `fleet.run` for one-shot commands or `fleet.exec`
for exchanges (Claude's `get_usage`, Codex's app-server, or Vibe 3.1.5+ `setup/status`). Vibe's status read starts no
session or turn, consumes no key values, and does not treat the host's ambient keyring as a profile sign-in. A probe with no stdin lines starts with its stdin closed, here and on a worker, so a one-reply command that
prints once it sees end-of-file answers; `unknown` keeps a real failure's reason and the command to run by hand.

## Keeping quota fresh

Cheapest source first ([plans/09-decisions.md](../../plans/09-decisions.md), "Account quota freshness"):

1. **Turn reports, free.** Claude Code prints a `rate_limit_event` on every turn (the binding window, its
   `unifiedWindows`, `allowed` / `allowed_warning` / `rejected`). agent-runtimes forwards it to
   `agent.external.rateLimits`; `accounts.observeRateLimits` merges it into the reading by window id, marks the account
   signed in, exhausts it on a rejected plan window until that reset, and lifts a runtime cool-down once a turn is
   admitted again. An event with less used and an earlier reset came late and is dropped; within one period a percentage
   only grows. A lower one for the same reset came late or the provider reset the period: a turn cannot tell which, so it
   sets the reading's `lowerSaidAt`, which makes the quota read that decides due and dates the number. `isUsingOverage` means the provider bills this turn: the window counts as full whatever its number. An account in active use never needs a probe. `codex exec --json` reports no rate limits, so Codex
   readings come only from the probe and refusals.
2. **Staleness.** A quota reading is stale after `quotaTtlMs` (5 minutes) or as soon as one of its plan windows resets;
   a status after `statusTtlMs` (5 minutes), an API key that resolved after `keyStatusTtlMs` (6 hours). A reading that
   holds its account spent is stale after `exhaustedQuotaTtlMs` (1 hour, or its reset if sooner): a top-up or a corrected
   verdict reaches the account without waiting for the whole reset window. A reading that predates the lanes its provider
   now declares is due at once, so an existing home corrects itself after the update. A hold a runtime refusal recorded is
   not a reading's and waits for its own end, and a signed-out account gets no quota read.
3. **Probe on select, bounded (`probeOnSelect`, default on).** `accounts.select` starts the reads its stale candidates
   need, concurrently (at most 4 processes), and waits at most `probeDeadlineMs` (2 s). Past it, routing uses the
   recorded readings (an unread account stays usable) and the reads finish in the plugin's scope, so the next select has
   them. Concurrent selects and `accounts.refresh` join the read already running instead of starting another. A usage
   read that answers proves the sign-in: one process per stale account, not two. Measured on macOS arm64 with claude
   2.1.314: `get_usage` answered in 1.5–1.75 s (three runs), `claude auth status` in 0.7 s.
4. **Background refresh (`refreshIntervalMs`, off).** Calls `accounts.refresh` for local accounts every interval, after
   a first full interval (a boot starts no process), so selects rarely wait. Off by default: it spends process starts
   while nobody routes.

Why probing on select is now on by default: it costs at most one CLI start per stale account per TTL and no tokens,
never more than the deadline in latency, and an account used for turns stays fresh for free. Without it, routing after
an idle period or a restart is blind: a spent account is found only by a refused turn, which costs a full CLI start too
and delays the answer. Set `probeOnSelect: false` to route only on recorded readings.

## A notice before a sign-in ends

Claude Code names the date a sign-in ends; the last status check stores it. A usage read proves a sign-in but names no
date, so an account whose date was never asked gets one status check for it: once after a new sign-in, and at most once a
day while the CLI names none. Every `signInEndCheckMs` (10 minutes) the
plugin looks at the stored readings, starts no CLI, and keeps one `accounts.sign-in-ends` notice per account, for the
installation owner:

| When                               | The notice says                                                  |
| ---------------------------------- | ---------------------------------------------------------------- |
| Seven days before the date         | by when it will be signed out; it still works, could stop sooner |
| Four days before                   | the same, as a new notice                                        |
| Once the CLI says it is signed out | it is signed out, and whether another account can take its work  |

A CLI may end a sign-in up to three days before the date it names, so the text gives it as the latest day. An account no turn used for
14 days gets no first notice; one never used gets no signed-out notice. The notice closes once a check reads a later date
or the account is turned off. A check that failed, or a CLI that names no date, proves nothing: it neither sends nor
closes one. Days are written in `timeZone`. The row waits in Notifications under Agents, and its button opens Settings ›
Accounts, where the account's card offers Sign in from seven days before the date. `signInEndNotice: false` turns it off.

## Provisioning an account onto another machine

A second machine of the same person should not be signed in by hand. Provisioning moves one account there, with one
approval, under a credential policy that is data (`src/provision-policy.ts`, a Schema) and **denies by default**: a
provider or a credential kind no row names may not travel at all.

| Credential        | Provider                                                                  | Travels by | Why                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------- | ---------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `api-key`         | `anthropic`, `openai`, `deepseek`, `openrouter`, `opencode-go`, `mistral` | `copy`     | A key the person pasted is theirs to copy, including the one a Vibe subscription uses                                                                                                    |
| `cli-oauth-login` | `claude`, `codex`, `opencode`, `copilot`, `vibe`, `antigravity`           | `relay`    | Golden rule 7: a subscription is used only through its official CLI, whose terms forbid moving the login. The target signs in there itself; nothing of the login is read, copied or sent |

A plan names the account, the enrolled machine (a **confirmed** paired device, by the id `devices.list` prints), the
transfer, the destination (a `secret-store` alias for a copy; `cli-login` for a relay), and a lifetime (default 15 min,
clamped to 1 min – 1 h). It answers a receipt and the SHA-256 digest of exactly those fields; `accounts.provision.approve`
takes the digest, so what the owner read is what would be sent. Only the owner approves, sends or revokes: an agent is refused outright, and
so is a paired device whose call carries a grant but not the owner flag.

The lifecycle is `proposed → approved → sent → received`, with `revoked` and `expired` from any state that has not
delivered (`src/provision-machine.ts`, XState). A receipt records the account, the machine’s name, the destination alias,
the state and who approved it — never a key, a token, an envelope or a secret value, which is why the owner may list them.

**Not in this build yet: the transport.** `accounts.provision.send` runs every check it can (approval, policy, still
enrolled) and then refuses `transport`, so nothing leaves the machine and the approval stays valid until it expires;
`accounts.provision.receive` answers the same. The sealed envelope and its delivery are the next chunk.

## Design decisions

1. **Official CLI only, per-profile environment.** Ported from `@dshfiles/ai-accounts` (private homes per account,
   `claude auth status` with a removed `ANTHROPIC_API_KEY`) and t3code (`CLAUDE_CONFIG_DIR`/`CODEX_HOME` per provider
   instance, Claude `get_usage`, Codex `account/rateLimits/read`). dshfiles' Claude quota read called
   `/api/oauth/usage` with the token from the CLI's files; that path is dropped: the CLI's own `get_usage` control
   request returns the same windows without notrecode touching the token (verified against claude 2.1.314).
2. **Inherited credentials are removed, not overridden.** `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`,
   `CLAUDE_CODE_OAUTH_TOKEN`, `COPILOT_GITHUB_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN` would win over the profile and bill
   something else; the child environment drops them.
3. **OpenCode runs `--standalone`.** OpenCode 2 talks to one shared background service by default, which answers for
   its own state, not the profile's; with `--standalone` and per-profile XDG dirs a fresh profile answers "No
   authenticated integrations" in under a second (measured), without it the call hung past 30 s.
4. **A kind with no status command keeps its last outcome.** Copilot has no non-interactive status command and stores
   its token in the OS keychain, which notrecode refuses to read; a completed `copilot login` records `authenticated`, a
   turn the runtime reports as refused records `unauthenticated` (through `accounts.markRefused`), and `accounts.status`
   returns that reading with the time it was seen instead of overwriting it with `unknown`. Vibe has no such signal at
   all yet, so it stays `unknown` with its recovery path. Only one Copilot account per machine is promised until a
   second real login proves the keychain is not shared.
5. **One routing contract, strategies as contributions.** `accounts.rank` is matched by strategy name, so a new strategy
   is one `impl`; an unknown name fails with the list of built-ins.
6. **Seams owned by the consumers.** agent-runtimes defines `agent.external.account(Failed)` and models defines
   `models.account`; this package fills them. Without it both behave exactly as before.
7. **CLI output never leaves the runner.** Errors carry the binary, exit code and a hint, never stdout or stderr (they
   can hold e-mail addresses or account ids). Spans carry binary, arg count and worker id only.
8. **An adopted default login keeps its home.** An account whose profile is a CLI's default directory runs the CLI without
   the variable that would move it (`CLAUDE_CONFIG_DIR`, the XDG roots, `CODEX_HOME`, `COPILOT_HOME`): Claude Code keys its
   macOS keychain entry by `CLAUDE_CONFIG_DIR`, so setting it, even to `~/.claude`, would look signed out, and OpenCode's
   default spans three XDG roots. Credential variables are still removed. Detection checks directory existence only
   (`src/detect.ts`), so adoption never reads a token.
9. **Extra usage is read, never toggled.** No CLI offers a sanctioned switch ([plans/09-decisions.md](../../plans/09-decisions.md)).
10. **A `vibe` account pins `VIBE_HOME` and selects browser authentication.** Vibe 3.1.5+ uses `VIBE_CLI_OIDC_ENABLED=1`
    to select its signed-in session instead of reading a key from the environment, `.env` or the keyring. Notrecode also
    removes inherited `MISTRAL_API_KEY` and never reads the CLI's credentials. For a dedicated subscription profile:

    ```sh
    notre accounts add --kind vibe --id vibe-work
    notre accounts login --account vibe-work
    ```

    Run the printed `vibe --setup` command and choose browser sign-in. An adopted profile can be signed in the same way;
    to keep it separate from an existing API-key profile, add a new account without `--profile-dir`.

    A sign-in check Vibe does not answer in time (a busy machine takes seconds to start it) proves nothing: an account
    whose sign-in was proven before keeps that proof, with its older time, and stays in the choice. One never proven
    stays `unknown` and is skipped, because Vibe could be running on this machine's own key instead.

    **The subscription pays first, API credit after it** (`src/vibe-credit.ts`). When an enabled Vibe account on this
    machine is proven spent and no other Vibe account can run, the next `vibe` turn is leased on a Mistral `api` account
    instead: its key by secret reference, `VIBE_AUTH_MECHANISM=api_key`, and a `VIBE_HOME` of its own, so the
    subscription's profile is never touched. No Vibe account, or one that is signed out, is refused with the sign-in
    step and never billed to the key. A turn the CLI refuses halfway fails as usual; the turn after it falls back.

    One switch per key decides whether it may be spent at all, off by default (the **AI accounts** panel › the account ›
    Settings › **Spend API credit**):

    ```sh
    notre accounts update mistral-api --no-spend-credit   # only the subscription pays; budgets are still read
    notre accounts update mistral-api --spend-credit
    ```

    Only the owner, in person, switches this or extra usage (`--allow-extra-usage`) on.

    Off, that key pays for neither `mistral/*` models nor a Vibe turn. `mistral/*` models are API-only: no subscription
    pays for them.

    **Vibe has its own switch, on by default** (the same Settings tab › **Run Vibe in threads**):

    ```sh
    notre accounts update mistral-api --no-run-vibe       # no thread starts a Vibe turn; the allowance is still read
    notre accounts update mistral-api --run-vibe
    notre accounts update mistral-api --cards two         # one card per quota in the accounts list; `one` is the default
    ```

    Off, every Vibe turn is refused at once with the switch that stopped it: on any Vibe sign-in, with a named account,
    and never moved to API credit. Nothing records which Vibe sign-in spends which key's allowance, so one switched-off
    key stops them all; to stop one of several, leave Vibe on and use `notre accounts disable <login>`. Only the owner,
    in person, switches it either way. Two cards are still one account with one key, and each card's switch is its quota's.

11. **The provisioning policy is data and denies by default.** The credential policy is a Schema-checked table, one row per provider and credential kind with the reason in the user’s words; a pair it does not name is refused, never defaulted to a copy, and a new provider arrives with a refusal until someone writes the row. Rows for subscription CLIs say `relay`: their terms forbid copying the login, and golden rule 7 keeps notrecode from ever reading it.
12. **Fleet logins: one grant per machine, never a copied rotating login.** Ranked designs: a long-lived token minted
    per machine with the CLI's own command (Claude `setup-token`), sealed to that machine's drop key; a device-code
    relay where the target signs in and the owner taps once (Codex `--device-auth`, Copilot `--device-code`); and every
    machine as a holder, with `remoteTurns` borrowing any connected peer as failover. Rejected: copying an auth home
    whose refresh token rotates (the refresh race signs machines out), a leased home handed between runners,
    short-lived token vending (the CLIs refresh themselves) and a credential agent no CLI speaks. A peer or guest never
    routes through the owner's plan.
13. **A route's `account` is omitted, an id, or `{ ids, order: listed | best, rest: stop | any }`.** Omitted means any
    usable account, best first; an id means that one only; the object covers "Mathias or Alex, then any", which four
    named modes missed. `models.routes` expands each route into one attempt per paying account and lists every skipped
    account with its reason and reset; a refused account is not asked again in that call. No string grammar
    (`a>b|c>*`): shell quoting and id delimiters. Settings › Harnesses stays the one home of a CLI, each row naming its
    accounts and profiles as the problem when there is one ("1 signed out").
14. **The accounts page is a grouped list, one window per column.** After Linear's grouped list and Cloudflare's
    table: the list takes the width with one group per provider, each quota window a column (bar over `74%` and the
    countdown, Datadog's status cells), every group laid out on the widest group's columns, the detail opened in place
    with Back, and a small switch at the end of each card's header. A window renders the same in the status bar's card
    and the panel (`quota-window.ts`, after dshfiles' `AccountUsageCard`): label, "N% left", a bar of what is left,
    green, amber at 15 %, red when spent; no bar when the quota is unknown. The usage popover opens from the bar's left
    end with a top-right grip, as DSH's does.
15. **An `antigravity` account is this machine's agy login.** agy 1.5.32 keeps its Google sign-in in the OS keychain,
    and no variable moves it: a moved `HOME` hides the login only by hiding the keychain, from agy and from everything its
    turns run (`gh`, git's credential helper). So agy runs with the person's own home, as every CLI does, and
    `accounts.add --kind antigravity` takes `~/.gemini/antigravity-cli` instead of a private profile; a second one is
    refused, naming the account that holds it. Sign in with the printed `agy login`; the quota is `agy usage --json`,
    read without a prompt. agy meters each group of models apart (Gemini, then Claude and GPT), so every window is a
    model window and a turn refused for quota fails alone with agy's message, without spending the account: a spent
    Gemini week leaves the Claude models usable.

## Tests

`pnpm exec vitest run plugins/ai-accounts` — no real CLI runs. `test/fixtures/fake-cli.mjs` answers the exact commands
(auth status, login status, auth list, OpenCode's usage limits, `get_usage`, app-server rate limits, Vibe's setup) per
profile, keyed by the profile directory it receives through the environment, so a correct answer proves the isolation.

1. `test/drivers.test.ts`: profile environments and shell lines (Vibe unsets `MISTRAL_API_KEY`); status parsing for
   each CLI (including the real claude 2.1.314 signed-out shape and OpenCode's `--format json` array, with the text
   fallback an older OpenCode prints); `get_usage`, app-server and OpenCode usage-limits replies to windows, extra usage
   and honest `unknown`/minimum-version hints; the four strategies.
2. `test/accounts.test.ts`: 0700 profile creation, API-key validation (a pasted key is rejected and never echoed),
   duplicates, an unknown kind refused by the widened enum, enable/disable, `confirm`-gated removal that deletes only
   owned profiles, every strategy, quota refusal lifting with `TestClock`, sign-in refusal, labels/hosts, the
   agent-runtimes lease and refusal, two OpenCode accounts answering per profile, Copilot's sign-in state from its last
   recorded outcome, and no API key in any output, error or span. Freshness: a turn report becomes the reading and the
   next select reads no CLI; merge by window; a rejected plan window exhausts until its reset (a model window never
   does) and an admitted turn lifts a cool-down; select re-reads only never-read, past-TTL or past-reset accounts, never
   exhausted ones; `probeOnSelect: false` and `accounts.refresh`; the background refresher is off by default and reads
   on its interval. The harness points every CLI at a missing binary, so no test can start a real one.
3. `test/detect.test.ts`: a temp `HOME` with fake `.claude`, `.codex`, `.local/share/opencode`, `.vibe` (each holding a
   token file no output may echo) is detected, adopted once (`<kind>-default`), settled; the adopted Claude profile runs
   without `CLAUDE_CONFIG_DIR` but still unsets `ANTHROPIC_API_KEY`; OpenCode's default gets no home override, Vibe pins
   `VIBE_HOME` and enables OIDC, and an owned profile still moves its home. Removal never deletes an adopted CLI's
   profile; `CLAUDE_CONFIG_DIR` moves detection; the `gh copilot` extension is reported and skipped; an empty `HOME` is
   settled.
4. `test/plan-guard-lease.test.ts`: an account whose provider would bill extra usage stops before a window is full, with an
   old reading, with two entries of one login and while a turn runs; late events; the CLI saying it already bills;
   one model's full week; a billed amount that grew.
5. `test/models-routing.test.ts`: a provider refusing one key for quota falls back to the next and records the
   exhaustion; all keys refused gives one `ModelError` with the way out; `models.list` availability; a pinned account.
6. `test/cli.system.test.ts` (real processes): per-profile status for claude, codex, opencode (JSON and signed out),
   copilot and vibe; quota for Claude, Codex and OpenCode Go (windows, a 404 answered with the minimum version); spent
   windows and `allowExtraUsage`; `probeOnSelect`; one process per stale signed-in account and
   none within the TTL; a usage read slower than the deadline (the select routes on the recorded reading, the read lands
   later and a concurrent `accounts.refresh` joins it); login instructions and interactive login; a missing binary; a
   remote account through a stand-in `fleet.run`.

`test/accounts.test.ts` also covers remote turns: `remoteTurns` off (a remote-only account is not leased) and on (the
lease names the account, its profile environment and `host: 'w1'`; a local account still wins), and a refusal that names
every skipped account from every host.

The other half of the seam is covered in `plugins/agent-runtimes/test/accounts.system.test.ts` (a real turn falls back
from an exhausted profile to the next, resumes only within the same account, and each attempt's `rate_limit_event`
reaches `agent.external.rateLimits` for its account), `plugins/agent-runtimes/test/protocols.test.ts` (the recorded
event shape) and `plugins/models/test/models.test.ts` (`models.account`).

Opt-in smoke against the real CLIs (no prompt is sent, no tokens spent), recorded in [evidence/smoke.txt](evidence/smoke.txt):

```sh
NOTRECODE_SMOKE_ACCOUNTS=1 node plugins/ai-accounts/smoke.ts
# optional: NOTRECODE_SMOKE_CLAUDE_PROFILE=~/.claude NOTRECODE_SMOKE_CODEX_PROFILE=~/.codex
```

## Open

1. **Copilot status and quota.** Status is the last recorded outcome (its CLI login, or a refused turn) because the
   Copilot CLI has no status command. Quota is the CLI's `account.getQuota`, which its schema marks experimental: an
   answer without an allowance stays `unknown` and names github.com/settings/billing.
   Copilot stores its token in the system keychain, possibly shared across `COPILOT_HOME`s: two Copilot accounts on one
   machine may not be isolated (unverified), so only one is promised for now.
2. **OpenCode Go quota needs opencode 2.2.0+.** The windows come from `opencode api GET /api/experimental/usage/limits
   --standalone`; an older CLI answers HTTP 404 and the reading stays `unknown` with a hint naming that minimum version.
   This machine's opencode is 2.0.20 (wrapped by Nix from `llm-agents.opencode2`), so the Nix input needs bumping before
   the Go windows light up here.
3. **The relayed device login is not mounted.** `accounts.login --mode device` signs in on the serving machine; the
   relay that signs a paired machine in for an owner elsewhere (`startRelayedDeviceLogin`, `deviceLoginPeerIngress`)
   still has no surface on either side.
4. **Codex readings are probe-only.** `codex exec --json` carries no rate limits (its `ThreadEvent`s have none); the
   app-server's `account/rateLimits/updated` notification would, if turns ran through `codex app-server`.
5. **Codex quota against a real login is unverified here.** The app-server framing is verified against codex 0.159.2
   on a fresh profile (it answers `authentication required`); on the signed-in `~/.codex` of the development machine the
   app-server failed to open its state database, independent of notrecode.
6. **Process-local leases and reads.** In-flight reads are shared per process only. Selection is a read-then-record per call; two processes on one database can pick the same
   account concurrently (no semaphore yet, plans/06 capacity pools).
7. **Refusal classification is textual.** agent-runtimes recognizes quota/sign-in refusals by message patterns
   (`usage limit`, `rate limit`, `not logged in`, …); a CLI that words them differently fails the turn instead of
   falling back.
8. **Mistral billing stays separate.** Notrecode cannot read quota from a Vibe sign-in; use its interactive footer or the
   Mistral console. For a local `api` account with provider `mistral`, `accounts.quota` reads both buckets at Mistral's
   billing endpoint with the account's own key. A missing bucket is reported as unavailable; each bucket names the lane
   it gates, so only API credit decides whether routing skips that account's `mistral/*` calls, and its Vibe & Studio
   bucket never blocks them. A Vibe turn uses that key only after the subscription is spent (rule 10).
   Two spends stay outside the **Spend API credit** switch: a key set in `models.accounts` with no account row here, and
   Mistral's own pay-as-you-go past the Vibe & Studio allowance, which only the Mistral console turns off.
