# Ledger mirror bench

What importing the fleet ledger costs: one pass over a `ledger.tsv` snapshot into a scratch plugin database, printing the
rows the table ends up holding and the wall time the pass took. R3a mirrors the ledger the fleet consumer writes into
`integration_fleet_events` (store.ts migration `011`), so this is the number that says the import may run at boot and on
every ledger change.

```sh
node verification/bench/ledger-mirror/run.ts <ledger.tsv> [--runs 3] [--database <file>]
```

The first pass imports the whole file in bounded batches (1000 lines per transaction, yielding between them); every later
pass resumes from the cursor, which is what a reader pays after an append. The database is a temporary one unless
`--database` names a file, and the ledger is a snapshot: this bench never reads the live queue folder.

One JSON line per pass (`lines`, `rows`, `imported`, `replaced`, `damaged`, `reason`, `ms`), then one summary line. It
asserts nothing about time.

## Numbers

2026-12-22, `cachyos-x8664-alex` (the fleet host), a copy of the real ledger in its current format: 13,582 lines.

| pass                           | rows   | wall time      |
| ------------------------------ | ------ | -------------- |
| first pass over the whole file | 13,582 | see the commit |
