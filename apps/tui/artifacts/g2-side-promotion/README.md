# Side chat promotes only an answer (`G14`)

The TUI half of the side chat: `p` copies one answer into the thread, and every other row is refused in words.

`apps/tui/test/side-chat-promotion-guard.test.ts` drives the real screen on a scratch home with the scripted model: one
thread, then a question asked through `threads.side.ask` in the fork that is its side chat, so the screen draws the
summary, the question and the answer. Pressing `p` on the summary or on the question shows
`! Select a side-chat answer: …` on that one press, with no confirmation card to cancel first: neither reaches
`threads.side.promote`, and the parent thread gains no note. Pressing `p` twice on the answer asks first and then
promotes it: one note, seq 3.

- `refused-summary-80x24.txt` — the refusal on the summary row, at 80×24.
- `refused-question-120x40.txt` — the same refusal on the question row, at 120×40.
- `promoted-120x40.txt` — the answer promoted, at 120×40.
- `promoted-80x24.txt` — the same result after a resize to 80×24.

Regenerate with `NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run apps/tui/test/side-chat-promotion-guard.test.ts`. `.txt` is
the frame as plain text, with the ids minted per run folded to `<id>`.
