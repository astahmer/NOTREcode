import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { HostSlice } from '../host-slice.ts'

/** Runs `prefix` and then `echo $NOTRECODE_HOST_SLICES` in bash, with a `busctl` that only notes how it was called. */
const calls = (prefix: string, env: Record<string, string> = {}) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const bin = yield* fs.makeTempDirectoryScoped()
    for (const name of ['busctl', 'systemctl', 'renice']) {
      // It refuses the move, so the shell does not wait for a systemd that is not there.
      yield* fs.writeFileString(`${bin}/${name}`, `#!/bin/sh\necho "${name} $*" >>${bin}/calls\nexit 1\n`)
      yield* fs.chmod(`${bin}/${name}`, 0o755)
    }
    const said = yield* spawner.string(
      ChildProcess.make('bash', ['-c', `export PATH=${bin}:/usr/bin:/bin; ${prefix}echo "ran \${NOTRECODE_HOST_SLICES:-}"`], {
        env: { NOTRECODE_HOST_SLICES: '', ...env },
        extendEnv: true,
      }),
    )

    return { said: said.trim(), calls: yield* fs.readFileString(`${bin}/calls`).pipe(Effect.orElseSucceed(() => '')) }
  }).pipe(Effect.scoped)

describe('the slice of a remote shell', () => {
  it.layer(NodeServices.layer)(it => {
    it.effect('a gate asks for its own slice, and goes on where it is when that is refused', () =>
      Effect.gen(function* () {
        const gate = yield* calls(HostSlice.gate)
        assert.strictEqual(gate.said, 'ran off')
        assert.match(gate.calls, /StartTransientUnit .* PIDs au 1 \d+ Slice s gate\.slice .*OOMPolicy s kill/u)
        assert.notInclude(gate.calls, 'renice')
      }),
    )

    it.effect('a shell below a placed one is not moved again', () =>
      Effect.gen(function* () {
        assert.notInclude((yield* calls(HostSlice.gate, { NOTRECODE_HOST_SLICES: 'off' })).calls, 'busctl')
      }),
    )
  })
})
