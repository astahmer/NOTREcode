# Launched-session Bash hook latency

A Claude Code or Codex session notrecode launches runs its PreToolUse and PostToolUse hook around every Bash call, so
the hook's own time is added to each command. This bench times the hook process from spawn to exit, for the shell and
curl script `McpGatewayServers.for` builds and for the CLI hook it falls back to.

```sh
node apps/cli/src/main.ts serve --port 0      # with NOTRECODE_HOME=<scratch home>, in another shell
node verification/bench/shell-hook/main.ts --home <scratch home> [--runs 20] [--warmup 3] [--json]
```

It needs a running `notre serve` for that home (it reads `servers/served.json` and the owner token in
`secrets/SERVER_OWNER`). Each Pre sample runs `echo hi` (no spawn limit) as a fresh tool-use id; each Post sample has no marker, so the
script exits without a request, the case of every command that took no spawn slot.

## Numbers

Apple M4, Node 24.21.0, load average 3.2, a scratch serve from this workspace, 2026-12-18.

| Hook                              | Median   | p95       | Min      | Max       |
| --------------------------------- | -------- | --------- | -------- | --------- |
| shell script, Pre                 | 37.6 ms  | 38.7 ms   | 36.7 ms  | 40.8 ms   |
| shell script, Post (no slot held) | 15.8 ms  | 16.4 ms   | 15.3 ms  | 16.8 ms   |
| CLI hook, Pre (before)            | 499.9 ms | 1504.6 ms | 424.3 ms | 1693.1 ms |
| CLI hook, Post (before)           | 414.3 ms | 589.4 ms  | 402.6 ms | 601.4 ms  |

The serve answers the request itself in about 1–6 ms (`curl` to `/invoke/shell.guard`); the rest of the script's time
is the `sh`, `curl` and `find` processes. The CLI hook's time is the Node boot and the CLI bundle.
