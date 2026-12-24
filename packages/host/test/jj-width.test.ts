import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { JjWidth } from '../src/jj-width.ts'
import { Host, layerNode } from '../src/host.ts'

const optionsOf = (command: ChildProcess.Command) => (ChildProcess.isStandardCommand(command) ? command.options : undefined)

describe('JjWidth', () => {
  it('gives a jj its width and leaves every other start as it was', () => {
    assert.deepStrictEqual(optionsOf(JjWidth.set(ChildProcess.make('/opt/bin/jj', ['log'])))?.env, { COLUMNS: '80' })
    assert.isTrue(optionsOf(JjWidth.set(ChildProcess.make('jj', ['log'])))?.extendEnv)
    // An environment that replaced the inherited one still does.
    const own = optionsOf(JjWidth.set(ChildProcess.make('jj', ['log'], { env: { HOME: '/h' } })))
    assert.deepStrictEqual(own?.env, { COLUMNS: '80', HOME: '/h' })
    assert.isUndefined(own?.extendEnv)
    for (const same of [
      ChildProcess.make('git', ['log']),
      ChildProcess.make('jj', ['log'], { stdout: 'inherit' }),
      ChildProcess.make('jj', ['log'], { env: { COLUMNS: '200' } }),
    ])
      assert.strictEqual(JjWidth.set(same), same)
  })

  it.live('a jj whose output is read starts no tput, and prints the same', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const inherited = yield* (yield* Host).env
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-jj-width-' })
      const bin = path.join(directory, 'bin')
      const calls = path.join(directory, 'calls')
      yield* fs.makeDirectory(bin)
      yield* fs.writeFileString(path.join(bin, 'tput'), `#!/bin/sh\necho "$1" >> '${calls}'\necho 80\n`)
      yield* fs.chmod(path.join(bin, 'tput'), 0o755)
      const env = { PATH: `${bin}:${inherited['PATH'] ?? ''}`, HOME: directory }
      const jj = (args: ReadonlyArray<string>) => ChildProcess.make('jj', ['--no-pager', '--color=never', ...args], { cwd: directory, env, stdin: 'ignore' })
      yield* spawner.string(JjWidth.set(jj(['git', 'init', 'repo'])))
      const log = jj(['-R', 'repo', 'log'])

      const text = yield* spawner.string(JjWidth.set(log))
      assert.isFalse(yield* fs.exists(calls))
      // Without it jj asks: the day this is red, jj no longer needs the width and `JjWidth` can go.
      assert.strictEqual(yield* spawner.string(log), text)
      assert.isTrue(yield* fs.exists(calls))
    }).pipe(Effect.scoped, Effect.provide([NodeServices.layer, layerNode])),
  )
})
