# @notrecode/decisions

Guard-verdict history as the `decisions` built-in entry: the last calls a guard refused (approvals, policies, budgets,
permissions), with the reason, so a "why was this blocked?" has an answer.

## What it provides

| Export                                               | Kind                          | What                                                                                                                                                                                |
| ---------------------------------------------------- | ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decisionsRecent` (`@notrecode/decisions/contracts`) | operation contract            | `decisions.recent { limit? }` → the newest guard verdicts, oldest first.                                                                                                            |
| `makeDecisionsPlugin({ allowed? })`                  | plugin (needs `DecisionRing`) | Implements `decisions.recent`; `allowed: { sampleRate }` also records sampled `Allow` verdicts.                                                                                     |
| `DecisionRing`, `decisionRing({ capacity? })`        | service + layer               | Ring buffer of the last `capacity` (default 256) verdicts; the layer also provides the kernel's `DecisionLog`.                                                                      |
| `sqlDecisionRing({ capacity? })`                     | layer (needs `SqlClient`)     | The same ring, also written to a `decisions` table by a background writer so `decisions.recent` answers across processes. The built-in entry provides it as its root service layer. |

## Design

1. **Verdicts go through the kernel's `DecisionLog`.** Guards return a verdict; the kernel records every non-allow verdict with the contribution id. `decisionRing` is a `DecisionLog` that keeps them for `decisions.recent`.
2. **The entry provides its own ring.** `src/builtin.ts` declares `provides: () => import('./decisions-sql.ts').sqlDecisionRing()`, so the runtime needs no static import of this package; the ring is the kernel's `DecisionLog` for the session.
3. **Allowed verdicts are opt-in and sampled per call** (`decisions.allowed.samplePercent`), deterministic by call and guard identity.

## Tests

`test/decisions.test.ts` covers the ring, SQL persistence and sampling; `../tracing/test/decisions-activity.test.ts` covers the `decision`
activity adapter; `../tracing/test/traces-view-state.test.ts` covers the Decisions and Traces screens' per-view state.
