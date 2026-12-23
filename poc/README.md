# Proofs of concept

The PoCs proved each major `MUST` before the build. Most are now packages or plugins, and their tests moved with them:

| PoC                  | Now                                               |
| -------------------- | ------------------------------------------------- |
| kernel composition   | `packages/kernel`                                 |
| hmr                  | `packages/plugin-host`                            |
| durability           | `plugins/runs`                                    |
| multiplayer          | `plugins/threads` + `packages/transport`          |
| federation           | `plugins/federation`                              |
| distributed          | `plugins/fleet`                                   |
| startup              | `apps/cli`                                        |
| deploy-cloudflare    | `deploy/`                                         |
| observability        | `plugins/observability`                           |
| web-hmr              | `apps/web`                                        |
| iroh-carrier         | `plugins/carrier-iroh`                            |
| agent-browser        | `plugins/agent-browser`                           |
| forge-snapshot       | retired by its own numbers (see `forge-bench`)    |
| forge-kernel         | ceiling only, nothing ported (see `forge-bench`)  |
| forge-bench          | PoC, measurement harness and the forge decision   |
| claude-live-capture  | PoC, capture harness for the claude-live fixtures |
| interop              | PoC, cross-language contracts                     |
| machine-home-handoff | PoC, one home moved between two machines          |
| dsh-headless-route   | PoC, the DSH CLI takes the route we pin           |
| native-cores         | PoC, hot pure functions in Blood and Rust         |
| sync-engines         | PoC, our sync next to Syncular and TanStack DB    |
| rspack-edit-loop     | PoC, a save on Rspack against Vite, same CSS      |

The deleted PoCs stay readable in history (`jj file show -r <revision> poc/<name>/...`).

`interop` (JSON Schema contract manifest, a Python plugin over stdio, a Python HTTP client) remains a PoC until the cross-language plugin host becomes a package.

`claude-live-capture` records the real `claude` stream-json CLI against a loopback model, event by event, for the long-lived Claude runtime (plans/work/claude-runtime.md S0). Its README lists what the captures proved (steer priorities, interrupt, uuid dedupe across `--resume`, background agents) and the fixtures it wrote in `plugins/agent-runtimes/test/fixtures/claude-live/`.

`forge-bench` holds the paired, pinned harness and the raw results of three forge PoCs (the deleted `forge-snapshot`, the whole CLI as one pre-evaluated V8 snapshot, and `forge-kernel`, the dispatch ceiling of a forged contribution chain). They answer one question the boot work leaves open: what a profile-specialised CLI could still buy once `verification/bench/boot` has narrowed what a command boots. The short answer is nothing worth a build step — the shipped Bun bytecode binary is already 2.3× faster than the Node bundle, the snapshot cuts heavy Node commands 19–32 % but pays ~2.3 ms per MB of blob on every start and never reaches Bun, one inlined module graph gains nothing on Bun, and forged dispatch is 11× faster per call and worth microseconds. `forge-bench/README.md` holds the numbers and limits; `verification/bench/boot/` holds the parts that did land (F1, F5).
