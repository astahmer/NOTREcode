# host memory

What one Linux memory setting costs or saves on a fleet host, on real work: the same unit test shard and the same whole
typecheck, repeated before and after the change. The script changes no setting; whoever runs it does, between two labels.

## Run

In a folder on the host that holds this script and `repo/`, a checkout with its packages installed:

```sh
bash measure.sh before      # then change the one setting
bash measure.sh after       # then put it back, or keep it
```

Each call is one warm-up and three rounds. It holds the test queue's start lock, so the queue starts nothing beside it, and
refuses a busy host with exit code 75. Rows go to `results.tsv`: time, exit code, and what the kernel did meanwhile (pages
swapped in and out, failed compactions, huge pages given or refused, microseconds everything stood still for memory).

## Measured

Nothing yet: the refusal on a busy host was checked (2026-12-24, cachyos), the timed rounds were not.
