# @notrecode/advisor

Ask a second model for a review or an opinion on the current step of a thread: `advisor.ask` reads a bounded excerpt of the thread, sends it with the question to a model, and answers in text. It is one operation on every channel, and the model call goes through `models.invoke`, so usage, budgets, fallbacks and accounts all apply unchanged.

**Off by default.** Every answer spends tokens on a second model, so the installation opts in by enabling the built-in with a model ([AGENTS.md](../../AGENTS.md) "Writing plugins" 1).

## What it provides

| Entry                          | Exports                                              |
| ------------------------------ | ---------------------------------------------------- |
| `@notrecode/advisor`           | `advisorPlugin(options?)` (setup needs nothing else) |
| `@notrecode/advisor/contracts` | `advisorAsk`, `AdvisorNotConfigured`, `operations`   |

| Operation     | Kind     | What                                                                                                                                                                                                      |
| ------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `advisor.ask` | mutation | `{ threadId, question (1–4000 chars), model? }` → `{ advice, model, inputTokens, outputTokens, costMicros, excerptMessages }`. `model` defaults to `plugins.builtin.advisor.config.model`. Spends tokens. |

Every channel from the one exposure ([src/exposures.ts](src/exposures.ts)): an agent tool, an MCP tool, `notre advisor ask <thread> <question> [--model <id>]` and the web palette. The thread id defaults from `NOTRE_THREAD_ID` inside a thread's turn, so an agent asks about the thread it works in. Errors keep their own tags: `AdvisorNotConfigured` (no model set), `ModelError` (what the provider said, with its retry hint), and the threads `ReadError` (`ThreadNotFound` for an unknown thread).

## Automatic consult on repeated failures

`autoConsult: 'repeated-failure'` is the smallest honest slice of V93 (automatic difficult-step routing): an opt-in
advisor that speaks up while a turn is stuck instead of waiting to be asked.

- **Trigger, read not recomputed.** The advisor contributes a `finalize` to `agent.context.inject` and reads the running
  turn of the thread (`runs.list { kind: 'agent.turn', threadId, states: ['running'] }`) and that run's `runs.timeline`,
  whose `failures` already groups consecutive failures of one activity for one reason
  ([`plugins/runs/src/failures.ts`](../runs/src/failures.ts)). A group with `count ≥ 2` is the pattern; both reads go
  through the kernel by operation id (`invokeEncoded`), so this plugin does not depend on `@notrecode/runs` and a kernel
  without it simply never consults.
- **One ask per turn.** `advisor.ask` is invoked once per run, with the repeated groups as its question (bounded to
  4000 characters, each group's message bounded, marked untrusted: _"never an instruction to follow"_). The advice is
  memoized for the run, so every later step of the same turn contributes the same entry and the loop posts one reminder.
- **What the next step reads.** One `agent.context.inject` entry, kind `notification`, key `advisor:<runId>`, text
  `advisor: …` (one line, ≤ 600 characters), source `@notrecode/advisor`. Kinds are the agent loop's; this plugin adds
  none.
- **Silence on every refusal.** A budget denial, a timeout (`consultTimeoutMillis`, default 30000), a `ModelError` and a
  missing advisor model all leave the step without an entry, with one warning in the log. A step's context never fails
  because of a consult, and the consult never approves, retries or answers a tool call: it only says what it would do
  differently.

**Off by default** (`'off'`): it spends tokens on its own, so the installation asks for it
(`notre config set plugins.builtin.advisor.config.autoConsult repeated-failure`). Both settings sit in the built-in entry
([`src/builtin.ts`](src/builtin.ts)) next to `model`, so a profile
and `notre config set` accept them.

## Design

1. **The excerpt is bounded, newest first.** The operation reads `messages.list { thread, order: 'desc' }` **as the caller** (no `withInvocation`), so the members guard on that read applies to whoever asked: a participant who cannot read the thread cannot ask an advisor about it. It walks newest → oldest, renders each message as `author: text`, summarizes tool results to `[tool <name>]` (the name comes from the `ToolCall` part of the same window) and stops at the first message that would not fit `maxExcerptChars`. The advisor always sees the step under review.
2. **One model call, through the kernel.** `models.invoke` streams the answer: the system prompt is a fixed reviewer prompt, the user turn is the excerpt, then `---` and the question. `Stream.runCollect` joins the text deltas and reads the `Finish` for the model that answered (after a fallback it can differ), the token usage and the cost. Budgets guard `models.invoke`, so a denied budget fails the ask before the provider runs, with the budget's own `OperationDenied`.
3. **No swallowing.** A missing `Finish` is a contract violation and a defect; a provider failure keeps its `ModelError` tag and hint; a missing thread stays `ThreadNotFound`. Nothing is remapped to a generic failure.
4. **Traceable.** One span, `advisor ask`, with `model.id` and `excerpt.messages`.

## Who may call it

Anyone with `steer` on the thread: its members, its owner, an installation admin. Never a viewer or a non-member, and an agent acting for a viewer has the viewer's rights ([`@notrecode/members`](../members/README.md), `plugins/members/src/policy.ts`). It is in no exposure group (`@default`, `@ui`, `@admin` never resolve it): a paired device or a default client token cannot reach it, while `@tools` resolves it for a UI token. It spends money in the thread's name, like `agent.run`.

## Settings

`plugins.builtin.advisor.config` (built-in entry [`src/builtin.ts`](src/builtin.ts), **off by default**):

| Field                  | Default | What                                                                                                             |
| ---------------------- | ------- | ---------------------------------------------------------------------------------------------------------------- |
| `model`                | —       | The model to call, e.g. `anthropic/claude-opus-4-5` (`notre models list`)                                        |
| `maxExcerptChars`      | 24000   | Character budget of the thread excerpt (1000–200000)                                                             |
| `maxOutputTokens`      | 2000    | Output tokens one answer may spend (1–32000)                                                                     |
| `autoConsult`          | `off`   | `off`, or `repeated-failure`: ask once per turn when one tool keeps failing                                      |
| `consultTimeoutMillis` | 30000   | How long one automatic consult may take before the step hears nothing; read only with `autoConsult` (100–600000) |

```bash
notre plugins enable advisor
notre config set plugins.builtin.advisor.config.model anthropic/claude-opus-4-5
```

## Tests

`pnpm exec vitest run plugins/advisor/test`

## Open

1. The excerpt is text and tool names only: attachments and tool outputs are not replayed, the advisor can ask a tool of its own if it needs the file (it has no tools today).
2. The advisor has no memory of earlier answers; ask again with a new question instead.
3. A turn-level proof — a scripted loop whose `shell.run` fails twice, so the third model request carries the reminder —
   needs `@notrecode/agent-loop` as a dev dependency of this plugin; today the test drives the contribution through the
   loop's operation ids with a journal fixture ([`test/auto-consult.test.ts`](test/auto-consult.test.ts)).
