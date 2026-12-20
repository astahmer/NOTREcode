import { assert, describe, it } from '@effect/vitest'
import { HeavyTsc } from '../src/heavy-tsc.ts'

const native = '/Users/me/dev/repo/node_modules/.pnpm/@typescript+typescript-darwin-arm64@7.0.2/node_modules/@typescript/typescript-darwin-arm64/lib/tsc'
const gib = 1024 * 1024

describe('heavy tsc watch', () => {
  const rows = HeavyTsc.parseCommRows(
    [
      '    1     0    9000 /sbin/launchd',
      '  700     1   80000 /Applications/Claude.app/Contents/MacOS/claude',
      '  710   700    4000 /bin/zsh',
      `  720   710 ${19 * gib} ${native}`,
      `  730   710 ${1 * gib} ${native}`,
      `  740   710 ${6 * gib} /usr/local/bin/tsrs`,
      `  750     1 ${5 * gib} /opt/tool/tsc-helper`,
    ].join('\n'),
  )

  it('reads pid, parent, resident KiB and the executable with its spaces', () => {
    assert.deepStrictEqual(HeavyTsc.parseCommRows('  42   7  1024 /Applications/Visual Studio Code.app/Contents/MacOS/Code Helper\n'), [
      { pid: 42, ppid: 7, rssKib: 1024, comm: '/Applications/Visual Studio Code.app/Contents/MacOS/Code Helper' },
    ])
  })

  it('names each tsc past the threshold with its parent chain, and nothing else', () => {
    assert.deepStrictEqual(HeavyTsc.heavyTscChains({ rows, thresholdKib: 4 * gib }), [
      {
        pid: 720,
        rssKib: 19 * gib,
        comm: native,
        parents: [
          { pid: 710, comm: '/bin/zsh' },
          { pid: 700, comm: '/Applications/Claude.app/Contents/MacOS/claude' },
          { pid: 1, comm: '/sbin/launchd' },
        ],
      },
    ])
  })

  it('stops at a parent that points at itself', () => {
    const looped = HeavyTsc.parseCommRows([`  5   6 ${5 * gib} tsc`, '  6   6 1 init'].join('\n'))
    assert.deepStrictEqual(HeavyTsc.heavyTscChains({ rows: looped, thresholdKib: 4 * gib })[0]?.parents, [{ pid: 6, comm: 'init' }])
  })
})
