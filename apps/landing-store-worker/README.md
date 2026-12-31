# @notrecode/landing-store-worker — the shared landing store on a Cloudflare Durable Object

One adapter of the landing store port ([plan](../../plans/work/shared-landing-store.md)): every fleet host claims
lines on a time-limited lease, gates in parallel, and takes the one fenced push turn from this object instead of from a
central consumer. The state machine is `@notrecode/integration-queue/landing-store-model`, the same one the local
`ledger.tsv` adapter runs; this Worker only stores it and serializes commands.

## Layout

```
src/worker.ts   /health, /queues/<name>/command, /events?after=<id> and /ledger behind the bearer token → the queue's object
src/object.ts   LandingStoreObject: state in one SQLite row, ledger rows in an append-only table, TSV export
alchemy.run.ts  the deploy: Worker, Durable Object namespace, the token from the environment
wrangler.jsonc  the local workerd config (no secrets)
```

Hosts talk to it with `makeHttpLandingStore` (`@notrecode/integration-queue/landing-store-http`): one `POST
/queues/<name>/command` per command. Leases expire on the object's clock; a host only ever sends durations.

## Deploy (the owner)

Deployed 2026-12-20 with Alchemy to `https://notrecode-landing-store.astahmer.workers.dev` (Alchemy keeps its state in
the Cloudflare account; nothing lands in the repository). The bearer token is a Bitwarden item
(`notrecode/landing-store-token`) behind the `secret` CLI alias `LANDING_STORE_TOKEN`; it was generated straight into the
vault and is only ever read inside the command that needs it. From `apps/landing-store-worker`, with Alchemy's Cloudflare
sign-in:

```sh
LANDING_STORE_TOKEN="$(secret get LANDING_STORE_TOKEN)" node --run plan
LANDING_STORE_TOKEN="$(secret get LANDING_STORE_TOKEN)" node --run deploy -- --yes
```

Deploy it again after a change to `landing-store-model.ts` or `src/`: a Worker from before 2026-12-23 has no
`/queues/<name>/events` and refuses a `settle` with rows.

The landing queue uses it through `landing_store` in landq.conf and `landq.sh share`; the switch-over and its way back are
in [the plugin README](../../plugins/integration-queue/README.md#recipe-land-from-several-hosts). The `landing.*` lease
operations of a NOTREcode server opt in with `leases: {"url": "https://notrecode-landing-store.astahmer.workers.dev/queues/notrecode",
"token": "secret:LANDING_STORE_TOKEN"}` in `integration-queue.fleet`, and maps the alias to its vault with
`secret-vaults.secret-cli.names` (`{"LANDING_STORE_TOKEN": "LANDING_STORE_TOKEN"}`).
