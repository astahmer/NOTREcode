import { assert, describe, it } from '@effect/vitest'
import type { TreeRule } from '../rule.ts'
import { diskFloor, watchTail } from '../rules/calls.ts'
import { oneHighlighter } from '../rules/highlighter.ts'
import { conflictMarkers, jjSpawns, shellPolls, shellSleeps } from '../rules/scripts.ts'
import { threadReads } from '../rules/thread-reads.ts'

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

describe('shell polls', () => {
  it('flags a loop that sleeps in a script nobody listed', () => {
    for (const line of ['while ! ready; do sleep 1; done', '  sleep 0.1', 'until [ -f x ]; do cat y; sleep "$poll"; done', 'while sleep "$n" && alive; do'])
      assert.isTrue(flags(shellPolls, 'tooling/x.sh', line), line)
    for (const line of ['# sleep 1', 'inhibit --what=sleep:idle true', 'perl -MTime::HiRes=sleep -e 1'])
      assert.isFalse(flags(shellPolls, 'tooling/x.sh', line), line)
  })

  it('lets a listed script keep the sleeps it has, and flags one more', () => {
    const path = 'tooling/test-remote/host.sh'
    const kept = 'sleep 1\n'.repeat(shellSleeps.get(path)?.count ?? 0)
    assert.isFalse(flags(shellPolls, path, kept))
    assert.isTrue(flags(shellPolls, path, `${kept}sleep 1`))
  })

  it('reads shipped scripts, not the stubs of tests', () => {
    assert.deepStrictEqual(['tooling/a/b.sh', 'tooling/a/test/b-stub.sh', 'tooling/a/b.ts'].filter(shellPolls.reads), ['tooling/a/b.sh'])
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

describe('reading a thread', () => {
  const path = 'plugins/a/src/b.ts'
  const read = 'yield* kernel.invoke(messagesList, { thread, cursor })'

  it('refuses each way to walk messages.list by hand', () => {
    for (const loop of [
      `function* f() { while (true) { const page = ${read} } }`,
      `function* f() { do { const page = ${read} } while (cursor !== null) }`,
      `function* f() { for (let page = 0; page < 20; page++) { const page = ${read} } }`,
      `function* f() { while (true) { yield* kernel.invokeEncoded('messages.list', { thread, cursor }) } }`,
      `const all = Stream.paginate(0, cursor => kernel.invoke(messagesList, { thread, cursor }))`,
    ])
      assert.isTrue(flags(threadReads, path, loop), loop)
  })

  it('passes one page, a page of each thread, the shared reader and the operation id', () => {
    for (const text of [
      `function* f() { ${read} }`,
      `function* f() { for (const thread of threads) { ${read} } }`,
      `const all = MessagePages.whole(input => kernel.invoke(messagesList, input), { query: { thread }, why: 'an export' })`,
      `while (at !== undefined) { if (at.name === messagesList.id) return at }`,
    ])
      assert.isFalse(flags(threadReads, path, text), text)
  })

  it('leaves the messages table to the threads plugin', () => {
    const query = 'sql`SELECT id FROM messages WHERE thread_id = ${thread}`'
    assert.isTrue(flags(threadReads, path, query))
    assert.isFalse(flags(threadReads, 'plugins/threads/src/store.ts', query))
    assert.isFalse(flags(threadReads, path, 'sql`SELECT id FROM messages_seen`'))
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
