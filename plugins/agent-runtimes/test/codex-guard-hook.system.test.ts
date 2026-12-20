import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe } from '@effect/vitest'
import { agentCodexGuardHook } from '@notrecode/agent-runtime-contracts/accounts'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Layer, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { ensureCodexHookTrust } from '../src/codex-hook-trust.ts'
import { codexRuntime, McpGateway } from '../src/index.ts'
import { live, scratch, session, withSpawner } from './harness.ts'

/**
 * The person's trust action against the real `codex app-server`, on a scratch CODEX_HOME: never the person's own
 * `~/.codex`. Each step starts one short-lived app-server, so the budget covers a slow first start.
 */
const timeout = 60_000

const gateway = {
  name: 'notrecode',
  command: 'notre',
  args: [],
  env: {},
  shellHook: "/bin/sh -c 'exec notre agent-runtimes shell-hook'",
}

describe('codex guard hook', () => {
  live(
    'trust, then revoke, through Codex itself; set to notrecode homes, a launch into a home notrecode did not make writes nothing',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const codexHome = yield* fs.makeTempDirectoryScoped({ prefix: 'codex-scratch-' })
        const config = path.join(codexHome, 'config.toml')
        const runtime = withSpawner(codexRuntime({ binary: 'codex' }), Layer.merge(NodeServices.layer, Layer.succeed(McpGateway, gateway)))
        const spawner = yield* ChildProcessSpawner.ChildProcessSpawner

        const launched = yield* ensureCodexHookTrust({
          spawner,
          binary: 'codex',
          extraArgs: [],
          gateway: { ...gateway, shellHookTrust: 'notrecodeHomes' },
          cwd: codexHome,
          environment: { CODEX_HOME: codexHome },
          extendEnv: true,
          ownsHome: false,
        })
        assert.deepStrictEqual(launched, { trusted: 0 })
        assert.isFalse(yield* fs.exists(config))

        yield* session(
          { ...dirs, mode: 'protocols', providers: [], plugins: [runtime] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const act = (action: 'status' | 'trust' | 'revoke') => kernel.invoke(agentCodexGuardHook, { codexHome, action })

            assert.deepStrictEqual(yield* act('status'), { state: 'untrusted', command: gateway.shellHook })
            assert.deepStrictEqual(yield* act('trust'), { state: 'trusted', command: gateway.shellHook })
            assert.match(yield* fs.readFileString(config), /trusted_hash = "sha256:/)
            assert.deepStrictEqual(yield* act('revoke'), { state: 'untrusted', command: gateway.shellHook })
            assert.notMatch(yield* fs.readFileString(config), /trusted_hash/)
          }),
        )
      }),
    timeout,
  )
})
