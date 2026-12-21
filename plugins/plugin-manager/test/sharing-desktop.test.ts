import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Host } from '@notrecode/host'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { renderOutput } from '@notrecode/runtime-contracts/render'
import { Effect, FileSystem, Path } from 'effect'
import { sharingStatus, type SharingStatus, SharingWords } from '../src/contracts.ts'
import { sharingStatusRender } from '../src/plugin.ts'
import { scratch, session } from './harness.ts'

/**
 * `notre sharing status` names the macOS desktop notifier (M62): on a shared Mac the owner decides a browser's sign-in
 * request, and the popup that lets them do it is an opt-in plugin, off until they turn it on. It is listed only where it
 * applies, so a Linux installation's status is exactly what it was. Its note promises only what turning it on changes:
 * the notifier pops `web.access-request` alone by default, so a join request stays in the inbox either way.
 */

const entry = { id: 'notification-os', name: 'OS notifications', description: 'OS notifications with one-click Approve / Deny.' }

const solo: SharingStatus = {
  on: false,
  reason: 'solo',
  summary: 'Solo: only you use this installation',
  adds: [],
  mode: 'solo',
  profile: null,
  holds: [],
}

const lines = (status: SharingStatus) => (renderOutput({ spec: sharingStatusRender, output: status, now: 0 })?.lines ?? []).map(line => line.text)

describe('the desktop notifier in sharing.status (M62)', () => {
  it('lists the notifier on macOS while it is off, with the command that turns it on', () => {
    assert.deepStrictEqual(SharingWords.desktopNotifierAdvice({ platform: 'darwin', entry, enabled: false }), [
      {
        id: 'notification-os',
        name: 'OS notifications',
        note: 'a browser’s sign-in request reaches the inbox only, not a macOS notification',
        command: 'notre plugins enable notification-os',
      },
    ])
  })

  it('lists nothing on Linux, once it is on, or when this build does not ship it', () => {
    assert.deepStrictEqual(SharingWords.desktopNotifierAdvice({ platform: 'linux', entry, enabled: false }), [])
    assert.deepStrictEqual(SharingWords.desktopNotifierAdvice({ platform: 'darwin', entry, enabled: true }), [])
    assert.deepStrictEqual(SharingWords.desktopNotifierAdvice({ platform: 'darwin', entry: undefined, enabled: false }), [])
  })

  it('prints one line for it, and none when the status carries no advice', () => {
    const advice = SharingWords.desktopNotifierAdvice({ platform: 'darwin', entry, enabled: false })
    assert.include(
      lines({ ...solo, optional: advice }),
      '  OS notifications (notification-os) is off: a browser’s sign-in request reaches the inbox only, not a macOS notification. Turn it on: `notre plugins enable notification-os`',
    )
    assert.deepStrictEqual(lines(solo), ['Solo: only you use this installation'])
  })

  // The manager reads the platform from the host and the switch from the config: a booted runtime, not the pure advice.
  const statusOn = (options: { readonly platform: string; readonly config?: object }) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      if (options.config !== undefined) {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        yield* fs.makeDirectory(dirs.home, { recursive: true })
        yield* fs.writeFileString(path.join(dirs.home, 'config.json'), JSON.stringify(options.config))
      }
      const host = yield* Effect.service(Host)
      return yield* session({ home: dirs.home, use: Effect.flatMap(Kernel, kernel => kernel.invoke(sharingStatus, {})) }).pipe(
        Effect.provideService(Host, { ...host, platform: options.platform }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

  it.live(
    'a booted runtime lists it on a Mac while it is off, and not once it is on nor on Linux',
    () =>
      Effect.gen(function* () {
        assert.deepStrictEqual(
          (yield* statusOn({ platform: 'darwin' })).optional,
          SharingWords.desktopNotifierAdvice({ platform: 'darwin', entry, enabled: false }),
        )
        assert.notProperty(yield* statusOn({ platform: 'linux' }), 'optional')
        const on = yield* statusOn({ platform: 'darwin', config: { plugins: { builtin: { 'notification-os': { enabled: true } } } } })
        assert.notProperty(on, 'optional')
      }),
    60_000,
  )
})
