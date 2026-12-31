import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { detectEditors } from '../src/detect.ts'

/**
 * `machine.editors`: the editors installed on the machine notrecode runs on. Detection is server-side and reads the filesystem
 * only (no spawn, no `which`): a scratch `PATH` of stub programs is the whole search space, so the answer is exactly
 * what the test wrote and no editor installed on this Mac leaks in.
 */

/** One stub program a test puts on its scratch `PATH`, executable or (deliberately) not. */
const stub = (name: string, executable = true) => ({ name, executable })

const scratchPath = (programs: ReadonlyArray<{ readonly name: string; readonly executable: boolean }>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: 'host-open-path-' })
    yield* Effect.forEach(programs, program =>
      Effect.gen(function* () {
        const file = path.join(dir, program.name)
        yield* fs.writeFileString(file, '#!/bin/sh\nexit 0\n')
        if (program.executable) yield* fs.chmod(file, 0o755)
      }),
    )

    return dir
  })

const onLinux = (env: Readonly<Record<string, string | undefined>>) => detectEditors({ platform: 'linux', env })

describe('machine.editors detection', () => {
  it.live('lists only the editors whose CLI is on PATH, in table order', () =>
    Effect.gen(function* () {
      const path = yield* scratchPath([stub('zed'), stub('code')])
      // Zed's row comes after VS Code's in the table, whatever order the directory lists them in.
      const found = yield* onLinux({ PATH: path, HOME: '' })
      assert.deepStrictEqual(
        found.map(editor => editor.id),
        ['vscode', 'zed'],
      )
      assert.deepStrictEqual(
        found.map(editor => editor.label),
        ['VS Code', 'Zed'],
      )
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('treats a program file that is not executable as not installed', () =>
    Effect.gen(function* () {
      const path = yield* scratchPath([stub('cursor', false)])
      assert.deepStrictEqual(yield* onLinux({ PATH: path, HOME: '' }), [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live('lists nothing when PATH has no editor, and no file manager without xdg-open', () =>
    Effect.gen(function* () {
      const empty = yield* scratchPath([])
      assert.deepStrictEqual(yield* onLinux({ PATH: empty, HOME: '' }), [])
    }).pipe(Effect.provide(NodeServices.layer)),
  )

  it.live("finds a macOS app bundle's own CLI when PATH has none (a Finder-launched server)", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const applications = yield* fs.makeTempDirectoryScoped({ prefix: 'host-open-apps-' })
      const cli = path.join(applications, 'Cursor.app', 'Contents', 'Resources', 'app', 'bin', 'cursor')
      yield* fs.makeDirectory(path.dirname(cli), { recursive: true })
      yield* fs.writeFileString(cli, '#!/bin/sh\nexit 0\n')
      yield* fs.chmod(cli, 0o755)
      const found = yield* detectEditors({ platform: 'darwin', env: { PATH: '', HOME: '' }, applicationsDirs: [applications] })
      assert.deepStrictEqual(
        found.map(editor => editor.id),
        ['cursor', 'file-manager'],
      )
      assert.strictEqual(found[0]?.command, cli)
    }).pipe(Effect.provide(NodeServices.layer)),
  )
})
