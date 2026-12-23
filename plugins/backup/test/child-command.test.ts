import { assert, describe, it } from '@effect/vitest'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import { Effect, Layer, Path } from 'effect'
import { Child } from '../src/child-command.ts'

/**
 * Where a child of this plugin runs from. A checkout ships `backup-main.ts` beside the module that starts it; a shipped
 * bundle ships chunks, so the file is not there and the running bundle has to re-enter itself with a hidden command, as
 * `notre __keeper` does. The live server runs the bundle, so these two shapes are the difference between a gate backup
 * that runs and one that raises before it starts.
 */

const node = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)

/** A bundle's chunk, beside which no `.ts` entry exists: what `import.meta.url` is on the live server. */
const chunkUrl = 'file:///opt/notre/dist/chunks/index-4f2a.mjs'

describe('how this build starts one of its children', () => {
  it('a source checkout runs the entry beside the module, whatever the running script is', () => {
    const command = Child.command({
      source: '/repo/plugins/backup/src/backup-main.ts',
      sourceExists: true,
      execPath: '/usr/bin/node',
      script: '/repo/apps/cli/dist/main.mjs',
      entry: Child.backup,
    })
    assert.deepStrictEqual(command, { execPath: '/usr/bin/node', args: ['/repo/plugins/backup/src/backup-main.ts'] })
  })

  it('a bundle re-enters itself with the hidden command, because no entry sits beside its chunks', () => {
    const command = Child.command({
      source: '/opt/notre/dist/chunks/backup-main.ts',
      sourceExists: false,
      execPath: '/usr/bin/node',
      script: '/opt/notre/dist/main.mjs',
      entry: Child.backup,
    })
    assert.deepStrictEqual(command, { execPath: '/usr/bin/node', args: ['/opt/notre/dist/main.mjs', '__backup'] })
    assert.deepStrictEqual(
      Child.command({
        source: undefined,
        sourceExists: false,
        execPath: '/usr/bin/node',
        script: '/opt/notre/dist/main.mjs',
        entry: Child.check,
      })?.args,
      ['/opt/notre/dist/main.mjs', '__check-archive'],
      'the check child has a hidden command of its own',
    )
  })

  it('a compiled binary re-enters its own embedded entry, whose `$bunfs` path names no file to spawn', () => {
    assert.deepStrictEqual(
      Child.command({
        source: '/repo/plugins/backup/src/check-archive-main.ts',
        sourceExists: false,
        execPath: '/home/alex/.notrecode/bin/notre',
        script: '/$bunfs/root/notre',
        entry: Child.check,
      }),
      { execPath: '/home/alex/.notrecode/bin/notre', args: ['__check-archive'] },
    )
  })

  it('a build that can reach the entry neither way names no command, so the caller refuses out loud', () => {
    assert.isUndefined(
      Child.command({
        source: '/opt/notre/dist/chunks/backup-main.ts',
        sourceExists: false,
        execPath: '/usr/bin/node',
        script: '/repo/tools/run.ts',
        entry: Child.backup,
      }),
      'a script that is neither a bundle nor a binary has no entry to re-enter',
    )
    assert.isUndefined(
      Child.command({
        source: undefined,
        sourceExists: false,
        execPath: '/usr/bin/node',
        script: undefined,
        entry: Child.backup,
      }),
      'a runtime with no script (a worker, a bare kernel) re-enters nothing',
    )
  })

  it('what this process answers for each child: the source file when it is here, else what the bundle allows', () =>
    Effect.gen(function* () {
      const path = yield* Path.Path
      // This test runs from the checkout, so both entries exist beside their module and win over any running script.
      const fromSource = yield* Child.of({ entry: Child.backup, execPath: '/usr/bin/node', script: '/opt/notre/dist/main.mjs' })
      assert.isTrue(fromSource?.args[0]?.endsWith('backup-main.ts'), `the source entry is started, not the bundle: ${String(fromSource?.args[0])}`)
      assert.isTrue(path.isAbsolute(fromSource?.args[0] ?? ''), 'a child is started by an absolute path')
      assert.deepStrictEqual(fromSource?.execPath, '/usr/bin/node')
      // The same reader from a bundle: nothing sits beside the chunk, so the running binary re-enters itself.
      assert.deepStrictEqual(
        (yield* Child.of({ entry: Child.check, execPath: '/home/alex/.notrecode/bin/notre', script: '/$bunfs/root/notre', moduleUrl: chunkUrl }))?.args,
        ['__check-archive'],
      )
      assert.deepStrictEqual(
        Child.marks(Child.backup),
        ['backup-main', '__backup'],
        '`ps` recognises a child by the file it runs or the hidden command that re-entered the bundle',
      )
    }).pipe(Effect.provide(node)))

  it('a child’s own arguments drop the hidden command a bundle re-enters it with', () => {
    const args = ['__backup', '/home/alex/.notrecode', '/home/alex/.notrecode/data', 'notrecode.sqlite']
    assert.deepStrictEqual(Child.args({ args, entry: Child.backup }), args.slice(1), 'the bundle path carries its own name')
    assert.deepStrictEqual(Child.args({ args: args.slice(1), entry: Child.backup }), args.slice(1), 'the source path carries the arguments alone')
  })
})
