import { assert, describe, it } from '@effect/vitest'
import { ReplacedRules, type BranchChange, type JudgedBranch } from '../replaced.ts'

/** `a1 b2`: change a in its version of second 1 (that is also its commit), change b in that of second 2; `-3` is a commit jj did not write, `a1!` another author's. */
const changes = (text: string): ReadonlyArray<BranchChange> =>
  text
    .split(' ')
    .filter(Boolean)
    .map(word => ({
      sha: word.replace('!', ''),
      id: word.startsWith('-') ? '' : word.slice(0, 1),
      at: Number(word.replace('!', '').slice(1)),
      mine: !word.endsWith('!'),
    }))

const judged = (branches: Readonly<Record<string, string>>) => Object.entries(branches).map(([name, text]): JudgedBranch => ({ name, changes: changes(text) }))

const replaced = (branches: Readonly<Record<string, string>>, main = '') =>
  Object.fromEntries(ReplacedRules.replacedAmong({ main: changes(main), branches: judged(branches) }))

/** `history`: each commit with the earlier versions jj's evolution log has of it. */
const proven = (
  branches: Readonly<Record<string, string>>,
  options: { readonly history?: Readonly<Record<string, string>>; readonly stays?: ReadonlyArray<string> } = {},
) =>
  Object.fromEntries(
    ReplacedRules.provenReplaced({
      branches: judged(branches),
      may: new Set(Object.keys(branches).filter(name => !(options.stays ?? []).includes(name))),
      history: new Map(Object.entries(options.history ?? {}).map(([sha, earlier]) => [sha, new Set(earlier.split(' '))])),
    }),
  )

describe('branches that look replaced', () => {
  it('names the newest version of a line for each older one, and keeps that one', () => {
    assert.deepStrictEqual(replaced({ 'l-x': 'a1 b1', 'l-x-2': 'a2 b2', 'l-x-3': 'a3 b3 c3' }), { 'l-x': 'l-x-3', 'l-x-2': 'l-x-3' })
  })

  it('a piece another branch carries as it is goes, the branch that carries more stays', () => {
    assert.deepStrictEqual(replaced({ 'l-piece': 'a1', 'l-both': 'a1 b1' }), { 'l-piece': 'l-both' })
  })

  it('keeps work found nowhere else: a change of its own, a newer version, a commit without a change id', () => {
    assert.deepStrictEqual(replaced({ 'l-own': 'a1 z1', 'l-new': 'a2' }), {})
    assert.deepStrictEqual(replaced({ 'l-reworked': 'a5 b1', 'l-other': 'a2 b2' }), {})
    assert.deepStrictEqual(replaced({ 'l-plain': 'a1 -1', 'l-new': 'a2 -2' }), {})
    // Spread over two branches, no single one replaces it.
    assert.deepStrictEqual(replaced({ 'l-x': 'a1 b1', 'l-a': 'a2', 'l-b': 'b2' }), {})
  })

  it('of two equal branches neither goes', () => {
    assert.deepStrictEqual(replaced({ 'l-x': 'a1', 'l-x-ready': 'a1' }), {})
  })

  it('passes over what main holds, but not a version amended after it landed, and leaves landed branches alone', () => {
    assert.deepStrictEqual(replaced({ 'l-x': 'a1 b1', 'l-x-2': 'b2' }, 'a4'), { 'l-x': 'l-x-2' })
    assert.deepStrictEqual(replaced({ 'l-x': 'a5 b1', 'l-x-2': 'b2' }, 'a4'), {})
    assert.deepStrictEqual(replaced({ 'l-x': 'a1', 'l-x-2': 'b2' }, 'a4'), {})
  })
})

describe('branches proven replaced', () => {
  it('of a chain only the last stays, and it holds every one of them', () => {
    assert.deepStrictEqual(proven({ 'l-a': 'a1', 'l-b': 'a1 b1', 'l-c': 'a1 b1 c1' }), { 'l-a': 'l-c', 'l-b': 'l-c' })
    // The last one dropped a commit: what it does not hold stays, and holds the first.
    assert.deepStrictEqual(proven({ 'l-a': 'a1', 'l-b': 'a1 b1', 'l-c': 'b1 c1' }), { 'l-a': 'l-b' })
  })

  it('a middle version is no proof when it goes itself and the last one is not proven to hold the first', () => {
    const history = { a2: 'a1', a3: 'a2' }
    assert.deepStrictEqual(proven({ 'l-x': 'a1', 'l-x-2': 'a2', 'l-x-3': 'a3' }, { history }), { 'l-x-2': 'l-x-3' })
    assert.deepStrictEqual(proven({ 'l-x': 'a1', 'l-x-2': 'a2', 'l-x-3': 'a3' }, { history: { ...history, a3: 'a2 a1' } }), {
      'l-x': 'l-x-3',
      'l-x-2': 'l-x-3',
    })
  })

  it('an edited commit goes only when the evolution log shows it as the earlier version, however old it looks', () => {
    assert.deepStrictEqual(proven({ 'l-x': 'a1', 'l-x-2': 'a2' }), {}, 'a later commit time proves nothing')
    assert.deepStrictEqual(proven({ 'l-x': 'a1', 'l-x-2': 'a2' }, { history: { a2: 'a1' } }), { 'l-x': 'l-x-2' })
    // An older text rebased later: the branch that looks older is the newer version.
    assert.deepStrictEqual(proven({ 'l-fixed': 'a5', 'l-merged': 'a9 b9' }, { history: { a9: 'a1', a5: 'a1' } }), {})
    assert.deepStrictEqual(proven({ 'l-x': 'a1 b1', 'l-x-2': 'a2 b2' }, { history: { a2: 'a1' } }), {}, 'every commit needs its proof')
  })

  it('the same commit is proof enough without a change id, and two names of one tip both stay', () => {
    assert.deepStrictEqual(proven({ 'l-plain': '-1', 'l-more': '-1 a2' }), { 'l-plain': 'l-more' })
    assert.deepStrictEqual(proven({ 'l-x': 'a1', 'l-y': 'a1' }), {})
    assert.deepStrictEqual(proven({ 'l-landed': '', 'l-y': 'a1' }), {}, 'nothing left to prove is the landed rule')
  })

  it('a branch that must stay stays and can replace, and another author never goes nor replaces', () => {
    assert.deepStrictEqual(proven({ 'l-a': 'a1', 'l-b': 'a1 b1', 'l-c': 'a1 b1 c1' }, { stays: ['l-a'] }), { 'l-b': 'l-c' })
    assert.deepStrictEqual(proven({ 'l-theirs': 'a1!', 'l-more': 'a1! b1' }), {})
    assert.deepStrictEqual(proven({ 'l-mine': 'a1', 'l-theirs': 'a1 b1!' }), {})
  })

  it('asks for the history of the newer versions only, and only where every commit has a match', () => {
    const branches = judged({ 'l-x': 'a1', 'l-x-2': 'a2', 'l-y': 'b1 c1', 'l-y-2': 'b2' })
    assert.deepStrictEqual(ReplacedRules.historyWanted({ branches, may: new Set(['l-x', 'l-y']) }), ['a2'])
  })
})

describe('what the sweep reads', () => {
  it('a workspace stands on the first branch below it, on each side of a merge', () => {
    const graph = ReplacedRules.parseGraph('w @ m\nm - c d\nc - b\nb - a\na - main\nd - main\nv @ main\n')
    assert.deepStrictEqual([...ReplacedRules.workspaceBases(graph, new Set(['a', 'b', 'd']))].toSorted(), ['b', 'd'])
    assert.deepStrictEqual([...ReplacedRules.workspaceBases(graph, new Set(['w', 'b']))], ['w'], 'also the branch it is editing')
  })

  it('a tip keeps the time it was first seen until it moves', () => {
    const seen = ReplacedRules.tipsSeen({
      before: 'l-x s1 5\nl-gone s2 5\nl-moved s3 5\n',
      tips: [
        { name: 'l-x', sha: 's1' },
        { name: 'l-moved', sha: 's4' },
      ],
      now: 9,
    })
    assert.deepStrictEqual(
      [...seen.since],
      [
        ['l-x', 5],
        ['l-moved', 9],
      ],
    )
    assert.strictEqual(seen.text, 'l-x s1 5\nl-moved s4 9\n')
  })

  it('reads only the branches printed to their end', () => {
    assert.deepStrictEqual(ReplacedRules.parseChanges('l-x s1 abc 12 1\nl-x s2 - 13 0\nend l-x\nl-cut s3 abc 12 1\n'), [
      {
        name: 'l-x',
        changes: [
          { sha: 's1', id: 'abc', at: 12, mine: true },
          { sha: 's2', id: '', at: 13, mine: false },
        ],
      },
    ])
  })
})

describe('a withdrawn branch that holds what went earlier', () => {
  const last = (branches: Readonly<Record<string, string>>, going: ReadonlyArray<string>, history: Readonly<Record<string, string>> = {}) =>
    Object.fromEntries(
      ReplacedRules.lastWith({
        branches: judged(branches),
        going: new Set(going),
        kept: [{ name: 'l-keys', sha: 'a1' }],
        history: new Map(Object.entries(history).map(([sha, earlier]) => [sha, new Set(earlier.split(' '))])),
      }),
    )

  it('stays while no other branch that stays has that work, as the same commit or a later version', () => {
    assert.deepStrictEqual(last({ 'l-lane': 'a1 b1' }, ['l-lane']), { 'l-lane': 'l-keys' })
    assert.deepStrictEqual(last({ 'l-lane': 'a2 b1' }, ['l-lane'], { a2: 'a1' }), { 'l-lane': 'l-keys' })
    assert.deepStrictEqual(last({ 'l-lane': 'a1 b1', 'l-both': 'a1 c1' }, ['l-lane', 'l-both']), { 'l-lane': 'l-keys', 'l-both': 'l-keys' })
  })

  it('goes when another branch has it, and when it never held it', () => {
    assert.deepStrictEqual(last({ 'l-lane': 'a1 b1', 'l-next': 'a1 c1' }, ['l-lane']), {})
    assert.deepStrictEqual(last({ 'l-lane': 'b1' }, ['l-lane']), {})
    assert.deepStrictEqual(last({ 'l-keys': 'a1' }, ['l-keys']), {})
  })
})
