# next-prompt

**Suggest next prompt.** After a turn you started, the empty composer shows the message you will likely send next as
grey text. Tab or → puts it in the field as an editable draft, Escape hides it for that prediction, and typing hides it.
It is never sent by itself. On a touch screen the hint is an arrow button.

Off by default: each prediction spends one extra model request. Turn it on with a small, fast model:

```sh
notre config set plugins.builtin.next-prompt.enabled true
notre config set plugins.builtin.next-prompt.config.model <provider/model from `notre models list`>
```

## How it works

- `nextPrompt.read { threadId }` (query, `ui` audience: the web page and the terminal of the thread's own person; no
  guest, agent or MCP client by default) reads the thread's newest messages, asks the configured model with t3code's
  instruction and filters the answer (`src/offerable.ts`).
- It predicts only when the thread's newest turn answered a person (`agent.turn.person` says `Person`, a human, with
  only their own words) and that person is the caller. A delegated, scheduled or agent-sent turn runs for an agent, an
  automation or a bot, so it gets none.
- One prediction per thread, keyed by the newest message: every later read of the same turn answers from memory, a newer
  turn replaces it. A failure or a 20 s timeout answers null.
- The composer finds it through its `ComposerSuggestion` entry (`offers: 'empty'`), the seam in
  `@notrecode/runtime-contracts/composer-suggestions`.

## Provenance

Ported from t3code's "suggest next prompt" (`packages/provider-core/src/server/promptSuggestion.ts` at 36fdf064), MIT
License, Copyright (c) 2026 T3 Tools Inc. t3code asks Claude through the Agent SDK's `promptSuggestions` and Codex through
`thread/sample`; this plugin uses t3code's sampling way (one small request with the same instruction) for every runtime.

## Not yet

- Claude Code's own `--prompt-suggestions` (claude 2.1.358) sends a `prompt_suggestion` line only in a warm session,
  after the result of a later turn (recorded 2027-01-02); the agent runtime closes its turn at the result, so reading it
  needs a runtime change. Until then the sampling request above is the source.
- Codex `thread/sample`: not checked, no Codex CLI on the machine that built this.
