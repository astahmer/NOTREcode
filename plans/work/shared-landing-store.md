# Shared landing store — `plans/work/shared-landing-store.md`

Owner ask (2026-12-20): the land queue works without one central lander, like the federation. One shared queue that
any fleet host can manage; hosts contribute to a shared store. Behind a port and adapters, exposed as `landing.*`
operations. Adapters: today's local ledger (`ledger.tsv`, `landq.sh`) and a Cloudflare Durable Object (the owner has the
$5 Workers plan). Cloudflare is one implementation, not the design.

Coordination: thread 6e762a32 owns land throughput. Ledger stays byte-compatible and append-only (`seq\ttime\tbranch\tstate\tdetail`,
detail strings `batch of N …` kept). Step 4 keeps `landing-push.ts`'s verify codes (0 pushed / 2 / main moved → re-gate) and the
delete-landed hook, and waits for a quiet window agreed with 6e762a32.

## 1. Today

1. One consumer (`landq.sh run`, `landing-consumer.ts`) holds `consumer.lock` on the queue host and drives every lander over
   ssh. It is the single point of failure: when it dies or its host sleeps, nothing lands until someone takes the lease.
2. The queue state is `ledger.tsv` on that host's disk, guarded by the `.seq.lock` directory. Only processes on that disk can
   write it.
3. Gates already run on fleet hosts in parallel lanes. The push is serialized by the consumer and CAS-guarded by git
   (`landing-push.ts`: push against the expected main sha, verify, re-gate when main moved).

## 2. Target (`DECIDED`, owner 2026-12-20)

1. **Any host can land.** Each fleet host runs a worker loop: claim a batch, gate it locally, take the push turn, push,
   settle. No host drives another. The consumer becomes one worker among many, then goes away.
2. **The store is the only shared thing.** It holds lines, leases, the push turn and the fence counter. It is a port
   (`LandingStore`); adapters choose where it lives.
3. **Time-limited leases.** A claim gives a lease (`L<n>`, a host, its lines, an expiry from the store's own clock). The
   holder renews it while it gates. A lease past its expiry is recovered on the next store call: its lines go back to
   `queued`, and its push turn, if any, is released. Host clocks never decide expiry: callers send durations, the store
   reads its own clock.
4. **Gates in parallel, push serialized.** Any number of leases gate at once. Only one lease holds the push turn at a
   time. Each grant increments a monotonic fence token.
5. **No double push.** Three layers:
   1. The push turn is exclusive: a second `pushTurn` gets `Busy` until the holder settles or its lease expires.
   2. `settle pushed` needs the live lease and the current fence. A holder whose lease expired gets `Lost`, a stale fence
      gets `Fenced`; its lines stay with whoever has them now.
   3. git itself: the push is a CAS against the main sha the gate ran on (`landing-push.ts`). A stale holder that pushes
      after expiry fails the CAS because the new holder moved main, or main did not move and the line is an ancestor of
      main, which `landed-elsewhere.ts` settles as pushed on re-claim instead of pushing twice.
6. **Crash recovery.** A host that dies mid-gate loses nothing: lease expiry requeues its lines with a
   `requeued: lease L<n> on <host> expired` row. A host that dies holding the push turn: the turn expires with its lease;
   the next holder fetches origin first, so a push that did happen is seen as landed.

## 3. Port (`PREFERRED`)

One pure state machine (`landing-store-model.ts`), two persistence adapters. Each adapter loads the state, applies one
command at the store's `now`, persists the new state and the ledger events, atomically:

| Command     | Input                                    | Result                                                                    |
| ----------- | ---------------------------------------- | ------------------------------------------------------------------------- |
| `enqueue`   | branch, by                               | `Queued{seq}` or `Already{seq,state}` (an open line keeps its seq)         |
| `claim`     | host, leaseMillis, max, seqs?            | `Claimed{lease,lines,expiresAt}` or `Empty`                                |
| `renew`     | lease, host, leaseMillis                 | `Renewed{expiresAt}` or `Lost`                                            |
| `pushTurn`  | lease, host                              | `Granted{fence}`, `Busy{holder}` or `Lost`                                |
| `settle`    | lease, host, verdict, detail, fence?     | `Settled`, `Lost` or `Fenced` (`pushed` needs the fence)                   |
| `cancel`    | key (seq or branch), by                  | `Cancelled`, `NotQueued` or `Running`                                      |
| `snapshot`  | —                                        | open lines, leases, push turn, fence                                      |

`claim` with `seqs` grants exactly those lines still queued: the worker reads `snapshot` and picks them with
`LaneRules.batch` (count cap, budget with the shared gate cost once, heavy lines alone; 6e762a32, 2026-12-20). Without
`seqs` it takes the first `max` queued lines.

Verdicts: `pushed` and `refused` end the lines; `host-failed` requeues them (another host tries). Every command first
recovers expired leases. Commands and results are Effect Schemas: the HTTP adapter sends the same command JSON the local
adapter applies in-process, and both sides decode once.

Adapters:

1. **Local** (`landing-store-local.ts`): state is `ledger.tsv` (line states, unchanged format) plus `leases.json` beside it
   (leases, push turn, fence, next lease id). Atomic under the existing `.seq.lock`, so `landq.sh enqueue` and the current
   consumer keep working side by side. A `running` line with no lease (the legacy consumer's) is never expired by the store.
2. **Durable Object** (`apps/landing-store-worker`): one object per queue (`idFromName(queue)`), state in its transactional
   storage, the object's input gate serializes commands. `POST /command` with a bearer secret, body = command JSON.
   Ledger events go to an append-only log in the object, readable as the same TSV for `report.ts` and throughput counts.
3. **HTTP client** (`landing-store-http.ts`): the port over `effect/http` `HttpClient`, for any host. The DO adapter is
   this client pointed at the worker; a self-hosted store (a notrecode server) can serve the same route later.

## 4. Ordered revisions

| # | Title | Proof |
| - | ----- | ----- |
| S1 | `docs(plans): plan a shared landing store any fleet host can land through` | this file |
| S2 | `feat(integration-queue): a landing store port with leases, a push turn and a local ledger adapter` | `plugins/integration-queue/test/landing-store.test.ts`: lease expiry requeues, push turn exclusive, stale fence and lost lease refused, legacy running rows untouched, ledger rows byte-compatible |
| S3 | `feat(landing-store-worker): the landing store as a Cloudflare Durable Object` | `plugins/integration-queue/test/landing-store-http.test.ts`: the HTTP client against the object's own `fetch`, same scenarios; deploy is a separate owner-approved step |
| S4 | `feat(integration-queue): landing.claim/renew/pushTurn/settle operations over the configured store` | `plugins/integration-queue/test/landing-leases.test.ts`; the store is the fleet setting `integration-queue.fleet.leases` (`"local"` or `{url, token: "secret:LANDING_STORE_TOKEN"}`, absent by default) |
| S5 | `feat(integration-queue): a per-host landing worker that claims, gates and pushes through the store` | system test with two workers on one scratch origin: both gate, one push at a time, a killed worker's lines land on the other. **Needs a quiet window from 6e762a32.** |
| S6 | retire the central consumer once every lander runs S5 | `complete-plan` |

## 5. Open

1. (`OPEN`) Deploying the worker spends the owner's Cloudflare account: outward-facing, waits for the owner's go and the
   bearer secret name (`LANDING_STORE_TOKEN`).
2. (`OPEN`) Batch shape across hosts: S5 starts with each worker claiming FIFO batches sized by `landing-lanes.ts`'s budget;
   file-disjointness between concurrent leases (today's lane 2 rule) moves into `claim` only if parallel pushes refuse
   often in practice.

## Progress

| Step | State |
| ---- | ----- |
| S1 | written |
| S2 | port, model, local adapter: `test/landing-store.test.ts` |
| S3 | Worker + HTTP adapter: `test/landing-store-http.test.ts`, `apps/landing-store-worker/test/worker.system.test.ts`; deployed 2026-12-20 to `notrecode-landing-store.astahmer.workers.dev`, live drill on queue `drill-20261220` |
| S4 | `landing.claim/renew/pushTurn/settle` on `leases: "local"` or `{url, token: "secret:LANDING_STORE_TOKEN"}` (off by default): `test/landing-leases.test.ts` |

Resume here: S5 (per-host landing worker) on the main megaland e2c6d4cc pushes, thread 6e762a32 pinged; switch one host (never emi-fixe) to the shared store and prove a land before the rest.
