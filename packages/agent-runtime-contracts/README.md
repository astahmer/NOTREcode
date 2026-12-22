# @notrecode/agent-runtime-contracts

The external agent runtime contract: what a CLI-backed turn is, the operations that compose it, and the `ExternalProtocol`
port a provider fills. It depends on `@notrecode/kernel`, `@notrecode/runtime-contracts` and `effect` only, so AI accounts,
the built-in registry and tests import it without loading `@notrecode/agent-runtimes` and its five CLIs.

There is no root entry: each subpath is its own module, so a test that loads one contract is not rerun when another
changes (a single `contracts.ts` once put 591 test files behind every edit).

| Entry                 | What                                                                                                                                                                                                 |
| --------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `./ids`               | The built-in agent and protocol ids, `externalTurnKindOf`, the `ExternalProtocolId` Schema and the thread part kinds (`sessionMarkerKind`, `sessionSpentKind`, `subagentPartKind`).                  |
| `./runtime-options`   | `ExternalRuntimeOptions` and `ExternalAgentDefinition`, the Schemas a runtime is configured with.                                                                                                    |
| `./accounts`          | The account seams (`agent.external.account`, `.rateLimits`, `.accountFailed`, `.session.carry`), the lease, `ExternalRateLimitWindow`, `ExternalAccountUnavailable`.                                 |
| `./cli`               | The configured-CLI and model-catalog seams (`agent.external.cli`, `agent.external.models`).                                                                                                          |
| `./events`            | `ExternalEvent`, what a CLI's stream says, normalized.                                                                                                                                               |
| `./turn`              | The turn run's input and output, the process result, the running spend, `ExternalAgentFailure`.                                                                                                      |
| `./protocol`          | The `ExternalProtocol` port and its argument, report, permission-prompt and tool-view shapes, `McpGatewayServer`, `protocolRegistry` and `UnknownProtocol`.                                          |
| `./notifications`     | The `agent.osc` notification kind, its producer and its dedupe key.                                                                                                                                  |
| `./harness-processes` | `harness.processes`.                                                                                                                                                                                 |
| `./version-targets`   | `harness.versionTargets`.                                                                                                                                                                            |
| `./codex-state-store` | `codexStateStoreHint`.                                                                                                                                                                               |
| `./testing`           | `protocolCases`, the cases any protocol must satisfy, `fakeProtocol` as a starting point, and `fakeProtocolCli`, the executable that speaks `fakeProtocol`'s line format, for a test that spawns it. |

## Protocols

A protocol is how the runtime drives one CLI: the binary, the arguments for a turn, what to write to stdin, how to decode
one output line, and optionally a report file and a failure hint.

```ts
import type { ExternalProtocol } from '@notrecode/agent-runtime-contracts/protocol'

export const myProtocol: ExternalProtocol = { id: 'my-cli', binary: 'my', defaultModel: 'my-model', args, stdin, parseLine }
```

`externalAgentPlugin(definition, { protocols: [myProtocol] })` from `@notrecode/agent-runtimes` builds the runtime: one
`agent.run` impl for the definition's agent id, its own `agent.external.<id>` run kind, its `agents.list`/`agents.get`
entry, and the `agent.interrupt`/`agent.steer` policies for it. A runtime names its protocol id in its plugin settings;
`protocolRegistry` resolves it and `UnknownProtocol` names the ids a boot actually loaded when it does not, so a provider
registers itself instead of editing the five built-ins.

## Tests

`protocolCases` are what any protocol must satisfy: a registry resolves it by id and refuses an id nothing registered by
name, one turn carries the prompt in its arguments or on stdin, and a line it does not know is no event. Two tests use
them: `test/substitution.test.ts` here, on `fakeProtocolCli`'s line format with no process, and
`@notrecode/agent-runtimes`' `test/third-party.protocol.test.ts`, which runs a whole turn through that CLI beside the five
built-ins. A provider copies the fixture before wiring its own CLI in.
