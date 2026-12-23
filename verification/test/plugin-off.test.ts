import { describe, expect, it } from '@effect/vitest'
import {
  closureOf,
  dependentsFromRefusal,
  judgeCommand,
  judgeDoctor,
  judgePage,
  judgeReads,
  judgeRecovery,
  matrixRows,
  renderReport,
  type RowResult,
} from '../src/plugin-off/matrix.ts'

/**
 * The data half of the any-plugin-off matrix (`verification/src/plugin-off/matrix.ts`): which rows exist, what a refusal
 * means, and how each surface is judged. The process half is `plugin-off.system.test.ts` and the periodic `plugins/any-off`.
 */
describe('the any-plugin-off matrix', () => {
  it('derives the defaults, every enabled built-in, the core pairs, the core ones by hand, every built-in at once and each one turned off live', () => {
    const rows = matrixRows(['threads', 'activity', 'config', 'web-auth'])
    expect(rows.map(row => row.id)).toEqual([
      'baseline',
      'off:threads',
      'off:activity',
      'off:config',
      'off:web-auth',
      'off:threads+web-auth',
      'off:threads+config',
      'off:web-auth+config',
      'raw:threads',
      'raw:web-auth',
      'raw:config',
      'optional-off',
      'all-off',
      'live:threads',
      'live:activity',
      'live:config',
      'live:web-auth',
    ])
    expect(rows.find(row => row.id === 'optional-off')).toEqual({ id: 'optional-off', off: ['activity'], raw: true })
    expect(rows.find(row => row.id === 'all-off')?.off).toEqual(['threads', 'activity', 'config', 'web-auth'])
    // A live row boots the defaults and turns its plugin off through the running server (`plugins.disable`, make-before-break).
    expect(rows.at(-1)).toEqual({ id: 'live:web-auth', off: ['web-auth'], live: true })
  })

  it('draws twenty groups of eight, the same on every run and without a repeat inside one', () => {
    const ids = Array.from({ length: 30 }, (_, index) => `plugin-${index}`)
    const groups = matrixRows(ids).filter(row => row.id.startsWith('group:'))
    expect(groups).toHaveLength(20)
    expect(groups.every(row => row.raw === true && new Set(row.off).size === 8)).toBe(true)
    expect(new Set(groups.map(row => row.off.toSorted().join(' '))).size).toBe(20)
    expect(matrixRows(ids).filter(row => row.id.startsWith('group:'))).toEqual(groups)
  })

  it('holds a row to the reads the defaults answer', () => {
    const reads = (status: number, body: string) => ({ answers: [{ id: 'inbox.list', status, body }], unresolved: [] })
    const baseline = reads(200, '[]')
    expect(judgeReads({ baseline, seen: baseline }).verdict).toBe('ok')
    // The plugin that owned the read is off: the read is gone, not broken.
    expect(judgeReads({ baseline, seen: { answers: [], unresolved: [] } }).verdict).toBe('ok')
    expect(judgeReads({ baseline, seen: reads(400, 'Enable it: notre plugins enable runs') }).verdict).toBe('guided')
    expect(judgeReads({ baseline, seen: reads(500, 'UnknownOperation runs.list') }).verdict).toBe('broken')
    expect(judgeReads({ baseline: reads(500, 'x'), seen: reads(500, 'x') }).verdict).toBe('broken')
    expect(judgeReads({ baseline, seen: { ...baseline, unresolved: ['runs.start'] } }).verdict).toBe('broken')
  })

  it('reads the dependents a refusal names, and none from any other sentence', () => {
    expect(dependentsFromRefusal('runs', 'inbox, triggers, agent-loop require runs')).toEqual(['inbox', 'triggers', 'agent-loop'])
    expect(dependentsFromRefusal('threads', 'web-app requires threads')).toEqual(['web-app'])
    expect(dependentsFromRefusal('runs', 'inbox require threads')).toEqual([])
    expect(dependentsFromRefusal('runs', 'plugins.disable: UnknownOperation')).toEqual([])
  })

  it('closes a row over everything that requires it, transitively and once', () => {
    const graph = new Map([
      ['threads', ['runs', 'web-app']],
      ['runs', ['agent-loop']],
      ['agent-loop', ['threads']],
    ])
    expect(closureOf(['threads'], graph)).toEqual(['agent-loop', 'runs', 'threads', 'web-app'])
    expect(closureOf(['activity'], graph)).toEqual(['activity'])
  })

  it('tells a guided refusal from a crash and from a bare error', () => {
    expect(judgeCommand({ exitCode: 0, stdout: 'ok', stderr: '' }).verdict).toBe('ok')
    expect(judgeCommand({ exitCode: 2, stdout: '', stderr: 'error: doctor is disabled\nhint: notre plugins enable doctor' }).verdict).toBe('guided')
    expect(judgeCommand({ exitCode: 1, stdout: '', stderr: 'error: boom' }).verdict).toBe('broken')
    expect(judgeCommand({ exitCode: 1, stdout: '', stderr: 'Error: x\n    at run (file.ts:1:2)\nhint: y' }).verdict).toBe('broken')
    expect(judgeCommand({ exitCode: 1, stdout: '', stderr: '', acceptExit: [1] }).verdict).toBe('ok')
  })

  it('blames a row for a fatal doctor finding only when the defaults pass it', () => {
    const run = (status: string) => ({
      exitCode: 1,
      stdout: JSON.stringify({
        worst: status,
        findings: [
          { check: 'plugins', status },
          { check: 'tools', status: 'fail' },
        ],
      }),
      stderr: '',
    })
    expect(judgeDoctor({ run: run('ok'), baselineFails: ['tools'] }).verdict).toBe('ok')
    expect(judgeDoctor({ run: run('fail'), baselineFails: ['tools'] }).verdict).toBe('broken')
    expect(judgeDoctor({ run: run('fail'), baselineFails: ['tools', 'plugins'] }).verdict).toBe('ok')
  })

  it('judges a page by what a person can do on it', () => {
    const page = { status: 200, pageErrors: [], connected: false, signIn: false, palette: false, text: '' }
    expect(judgePage({ ...page, connected: true, palette: true }).verdict).toBe('ok')
    expect(judgePage({ ...page, connected: true }).verdict).toBe('broken')
    expect(judgePage({ ...page, signIn: true }).verdict).toBe('guided')
    expect(judgePage(page).verdict).toBe('broken')
    expect(judgePage({ ...page, text: 'Turn the web app on: notre plugins enable web-app' }).verdict).toBe('guided')
    expect(judgePage({ ...page, connected: true, palette: true, pageErrors: ['TypeError: x'] }).verdict).toBe('broken')
  })

  it('counts only a recovery that ran as a way back', () => {
    expect(judgeRecovery({ id: 'activity', run: { exitCode: 0, stdout: '', stderr: '' } }).verdict).toBe('ok')
    const circular = { exitCode: 4, stdout: '', stderr: 'error: plugins.enable is not registered\nhint: notre plugins enable plugin-manager' }
    expect(judgeRecovery({ id: 'plugin-manager', run: circular }).verdict).toBe('broken')
  })

  it('reports each broken surface under its row', () => {
    const ok = { verdict: 'ok', note: '' } as const
    const result: RowResult = {
      row: { id: 'off:threads', off: ['threads'] },
      closure: ['threads', 'web-app'],
      refusals: [],
      outcomes: { help: ok, doctor: ok, serve: ok, reads: ok, web: { verdict: 'broken', note: 'blank page (HTTP 200)' }, mcp: ok, tui: ok, recover: ok },
    }
    const report = renderReport([result])
    expect(report).toContain('1 configurations, 1 with a broken surface')
    expect(report).toContain('| off:threads | 2 | ✓ | ✓ | ✓ | ✓ | ✗ | ✓ | ✓ | ✓ |')
    expect(report).toContain('- web: blank page (HTTP 200)')
  })
})
