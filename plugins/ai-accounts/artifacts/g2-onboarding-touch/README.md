# The first-run card's adoption on a phone: captures

The first-run card's account step draws the Accounts view inline, and its one action — "Use this login" — is the only
way a person adopts the CLI login found on this machine. The earlier evidence had the phone _look_ at that control; the
desktop page had already spent the one detected login, so whether a phone could use it was never shown.

Each width now runs on its own pristine installation (its own scratch home, dev process and browser), so the phone
adopts on a fixture no other page has touched, and the test reads the account back from that home through
`notre accounts list --json` instead of trusting the card's text. Proven by
`plugins/ai-accounts/test/first-view.system.test.ts` (case 2 of "the first screen").

| File                            | Viewport | Scheme | What it shows                                                                                                                |
| ------------------------------- | -------- | ------ | ---------------------------------------------------------------------------------------------------------------------------- |
| `desktop-light-01-before.png`   | 1280×720 | light  | the account step open, `1 CLI login found on this machine` and the Codex row's `Use this login` — nothing adopted yet        |
| `desktop-light-02-adopted.png`  | 1280×720 | light  | after the click: the step is done and moved into the `8 done` fold, which shows `Use the CLI logins already on this machine` |
| `desktop-light-03-reloaded.png` | 1280×720 | light  | after a reload: the step stays done, no fresh Adopt action is offered                                                        |
| `phone-light-01-before.png`     | 390×844  | light  | the same control on a touch screen, drawn 44 px or taller inside the 390 px width                                            |
| `phone-light-02-adopted.png`    | 390×844  | light  | after the tap: the step is done, the card moves on to `Pick a default model`                                                 |
| `phone-light-03-reloaded.png`   | 390×844  | light  | after a reload: the account step is folded away, no `Use this login` anywhere                                                |

Shot on a scratch home per width with the scripted model (no tokens, no provider key, `HOME` and every profile
variable inside the scratch dir, and the ai-accounts fake CLI as `codex`/`claude` on `PATH` — never a real login).
Refresh them with:

```sh
NOTRECODE_SCREENSHOTS=1 pnpm exec vitest run plugins/ai-accounts/test/first-view.system.test.ts
```

What the same run asserts, per width: the store is empty before the control is used; after it, exactly one
`codex-default` account whose `profileDir` is the fixture's own `CODEX_HOME`; the step marked done inside the card and
inside the done fold; then, after a reload, no `#onboarding-accounts-adopt-codex` and still exactly one account.

Limitation: the phone is Chromium with `hasTouch`/`isMobile` at 390×844, so the tap proves a touch event reaches the
control and that the target is 44 px — not how iOS Safari renders or scrolls it. A real device pass stays in
`plans/17-verification-debt.md` scope, not here.
