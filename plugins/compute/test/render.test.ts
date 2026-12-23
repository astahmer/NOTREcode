import { assert, describe, it } from '@effect/vitest'
import { fleetRun } from '@notrecode/fleet'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { Config, Effect, FileSystem, Option, Path } from 'effect'
import { computeGet, computeList, computeProviders, computeProvision, computeRelease } from '../src/contracts.ts'
import { computeRender } from '../src/index.ts'
import { boot, coordinator, platformLayer, scratch } from './harness.ts'

/** What a channel prints for one call: the exposure's render spec over the real output (status lines on stderr, marked `!`). */
const printed = <Output, Input>(operation: string, output: Output, input: Input) => {
  const spec = computeRender(operation)
  assert.isDefined(spec, `${operation} declares a render spec`)
  const rendered = spec === undefined ? undefined : renderOutput({ spec, output, input })
  return (rendered?.lines ?? []).map(line => (line.status ? `! ${line.text}` : line.text)).join('\n')
}

/**
 * Recorded CLI output (golden rule 9) for the `notre compute` commands: the same render specs the hand-written commands,
 * the TUI and the web palette use, over a real provision → run → release session. Written to
 * `plugins/compute/artifacts/compute-session.txt` only with `NOTRECODE_SCREENSHOTS=1`.
 */
const record = (text: string) =>
  Effect.gen(function* () {
    const enabled = Option.getOrUndefined(yield* Config.option(Config.String('NOTRECODE_SCREENSHOTS')).pipe(Effect.orElseSucceed(() => Option.none())))
    if (enabled !== '1') return
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    yield* fs.writeFileString(path.resolve(import.meta.dirname, '..', 'artifacts', 'compute-session.txt'), text)
  })

describe('compute renderings', () => {
  it.live(
    'providers, provision, list, show and release print readable lines on every channel',
    () =>
      Effect.gen(function* () {
        const kernel = yield* boot({ dir: yield* scratch, coordinator: yield* coordinator })
        const providers = yield* kernel.invoke(computeProviders, {})
        const provisionInput = { provider: 'local', machineId: 'gpu-1', spec: { labels: ['gpu'], cpu: 2, idleTtlMs: 600_000 } }
        const machine = yield* kernel.invoke(computeProvision, provisionInput)
        yield* kernel.invoke(fleetRun, { command: 'true', labels: ['gpu'] })
        const listed = yield* kernel.invoke(computeList, {})
        const shown = yield* kernel.invoke(computeGet, { machineId: 'gpu-1' })
        const released = yield* kernel.invoke(computeRelease, { machineId: 'gpu-1', confirm: true })

        const session = [
          ['notre compute providers', printed(computeProviders.id, providers, {})],
          [
            'notre compute provision --provider local --id gpu-1 --labels gpu --cpu 2 --idle-ttl-ms 600000',
            printed(computeProvision.id, machine, provisionInput),
          ],
          ['notre compute list', printed(computeList.id, listed, {})],
          ['notre compute show gpu-1', printed(computeGet.id, shown, { machineId: 'gpu-1' })],
          ['notre compute release gpu-1 --confirm', printed(computeRelease.id, released, { machineId: 'gpu-1' })],
        ]
          .map(([command, text]) => `$ ${command}\n${text}`)
          .join('\n\n')

        assert.include(session, 'provisioned gpu-1 on local: ready')
        assert.include(session, 'worker gpu-1')
        assert.include(session, 'labels gpu')
        assert.include(session, '! provisioning run compute-provision-gpu-1 (notre runs timeline compute-provision-gpu-1)')
        assert.include(session, 'released gpu-1 on local: released')
        assert.include(session, 'reason: released on request')
        assert.match(session, /local\s+yes\s+\$0\.10/)
        assert.include(session, 'cost $0.00 at $0.10/h')
        yield* record(`${session}\n`)
      }).pipe(Effect.scoped, Effect.provide(platformLayer)),
    // 4 s: one real WebSocket worker joins; the kernel boots runs, compute and sqlite.
    4_000,
  )
})
