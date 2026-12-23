import { assert, describe, it } from '@effect/vitest'
import type { TreeRule } from '../rule.ts'
import { diskFloor, watchTail } from '../rules/calls.ts'
import { oneHighlighter } from '../rules/highlighter.ts'
import { conflictMarkers, jjSpawns } from '../rules/scripts.ts'

const flags = (rule: TreeRule<ReadonlyArray<string>>, path: string, text: string) => rule.scan({ path, text }) !== undefined

describe('jj spawns', () => {
  it('flags each spawn shape without the scripted flags, and a file that carries them passes', () => {
    const spawns = [`ChildProcess.make('jj', args)`, `run({ command: 'jj', args })`, `execFile('jj', args)`, `text('jj', args)`, `attempt('jj', args)`]
    for (const spawn of spawns) {
      assert.isTrue(flags(jjSpawns, 'tooling/x.ts', spawn), spawn)
      assert.isTrue(flags(jjSpawns, 'tooling/x.ts', `${spawn}\nconst flags = ['--no-pager']`), `${spawn} without --color`)
      assert.isFalse(flags(jjSpawns, 'tooling/x.ts', `${spawn}\nconst flags = ['--no-pager', '--color=never']`), spawn)
    }
    assert.isFalse(flags(jjSpawns, 'tooling/x.ts', `ChildProcess.make('git', ['log'])`))
  })

  it('reads a shell call and passes a comment', () => {
    for (const line of ['jj log -r @', 'head=$(jj log)', 'cd x && jj st', 'command jj diff']) assert.isTrue(flags(jjSpawns, 'tooling/x.sh', line), line)
    for (const line of ['# jj log', 'echo jj', 'command jj --no-pager --color=never diff']) assert.isFalse(flags(jjSpawns, 'tooling/x.sh', line), line)
  })

  it('reads plugin sources and tooling, not tests', () => {
    assert.deepStrictEqual(
      ['plugins/a/src/b.ts', 'tooling/land/x.sh', 'plugins/a/test/b.ts', 'tooling/a/b.test.ts', 'packages/a/src/b.ts'].filter(jjSpawns.reads),
      ['plugins/a/src/b.ts', 'tooling/land/x.sh'],
    )
  })
})

describe('conflict markers', () => {
  it('matches git and jj marker lines and nothing else', () => {
    const markers = ['<<<<<<< conflict 1 of 1', '>>>>>>> conflict 1 of 1 ends', '> > > > > > > conflict 1 of 1 ends', '||||||| base']
    for (const line of markers) assert.deepStrictEqual(conflictMarkers.scan({ path: 'a.md', text: `# a\n${line}` }), ['a.md:2 is a conflict marker line'])
    for (const line of ['=======', '> a quote', '| ID  | Claim |', '<<<< not seven']) assert.isFalse(flags(conflictMarkers, 'a.md', line), line)
  })
})

describe('fleet coordinators in tests', () => {
  it('names the production constructors and lets the test ones through', () => {
    const path = 'plugins/a/test/b.test.ts'
    for (const call of ['yield* makeCoordinator({ leaseTtlMs: 10_000 })', 'plugins: [hostedFleetPlugin({ listen: { port: 0 } })]'])
      assert.isTrue(flags(diskFloor, path, call), call)
    for (const call of ['yield* makeTestCoordinator({ leaseTtlMs: 10_000 })', 'plugins: [hostedTestFleetPlugin({})]'])
      assert.isFalse(flags(diskFloor, path, call), call)
  })
})

describe('messages.watch in a view', () => {
  it('asks for a tail, also when the call spans lines', () => {
    assert.isTrue(flags(watchTail, 'plugins/a/src/ui/b.ts', 'client.stream(messagesWatch, { thread })'))
    assert.isTrue(flags(watchTail, 'plugins/a/src/ui/b.ts', 'client.stream(\n  messagesWatch,\n  { thread },\n)'))
    assert.isFalse(flags(watchTail, 'plugins/a/src/ui/b.ts', 'client.stream(messagesWatch, { thread, tail: 50 })'))
  })
})

describe('one highlighter', () => {
  it('names each way to load shiki and reads every source but the highlighter', () => {
    const path = 'plugins/a/src/ui/b.ts'
    for (const load of [`import { createHighlighterCore } from 'shiki/core'`, `import 'shiki'`, `import('@shikijs/langs/typescript')`])
      assert.isTrue(flags(oneHighlighter, path, load), load)
    assert.isFalse(flags(oneHighlighter, path, `import { Highlight } from '@notrecode/web-plugin/highlight'`))
    assert.deepStrictEqual([path, 'packages/web-plugin/src/highlight.ts', 'plugins/a/test/b.ts'].filter(oneHighlighter.reads), [path])
  })
})
