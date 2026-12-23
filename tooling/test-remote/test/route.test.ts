import { assert, describe, it } from '@effect/vitest'
import { allowLocalFrom, fromSelection, localSteps, parseRequest, queuedRuns, routeWithoutWorkers, type TestRequest, usage } from '../route.ts'

describe('what a test:remote run asks for', () => {
  it('takes the unit project, file filters and --typecheck in any order', () => {
    assert.deepEqual(parseRequest(['--', 'unit', 'a.test.ts', '--typecheck', 'b.test.ts']), {
      _tag: 'Request',
      project: 'unit',
      typecheck: true,
      changed: false,
      files: ['a.test.ts', 'b.test.ts'],
    })
  })

  it('refuses a whole-project run with no file filters: a full gate', () => {
    for (const project of ['unit', 'system', 'acceptance']) {
      const whole = parseRequest([project])
      assert.equal(whole._tag, 'Usage')
      assert.include(whole._tag === 'Usage' ? whole.message : '', 'full gate')
    }
    assert.equal(parseRequest(['unit', '--typecheck', '--allow-local'])._tag, 'Usage')
    assert.equal(parseRequest(['system', 'a.system.test.ts'])._tag, 'Request')
  })

  it('takes the nightly run of every system file on main only as the pair --nightly-main --report', () => {
    const nightly = parseRequest(['system', '--nightly-main', '--report', 'f', '--fresh'])
    assert.deepEqual(nightly, { _tag: 'Request', project: 'system', typecheck: false, changed: false, files: [], report: 'f', fresh: true })
    for (const refused of [
      ['system', '--nightly-main'],
      ['system', '--report', 'f'],
      ['system', 'a.system.test.ts', '--report', 'f'],
      ['system', '--nightly-main', '--report'],
      ['unit', '--nightly-main', '--report', 'f'],
      ['system', '--nightly-main', '--report', 'f', 'a.system.test.ts'],
      ['system', '--nightly-main', '--report', 'f', '--typecheck'],
      ['system', '--nightly-main', '--report', 'f', '--allow-local'],
    ])
      assert.equal(parseRequest(refused)._tag, 'Usage', refused.join(' '))
  })

  it('reads a bare preflight as the static landing checks, and --fresh as a repeat', () => {
    assert.deepEqual(parseRequest(['preflight']), { _tag: 'Request', project: 'preflight', typecheck: false, changed: false, files: [] })
    assert.deepEqual(parseRequest(['preflight', '--fresh']), {
      _tag: 'Request',
      project: 'preflight',
      typecheck: false,
      changed: false,
      files: [],
      fresh: true,
    })
    assert.equal(parseRequest(['preflight', 'a.ts'])._tag, 'Usage')
  })

  it('never runs the preflight on this machine, even with local fallback allowed', () => {
    const route = routeWithoutWorkers({ request: { project: 'preflight', typecheck: false, files: [] }, reason: 'no worker connected', allowLocal: true })
    assert.equal(route._tag, 'Refuse')
    assert.deepEqual(localSteps({ project: 'preflight', typecheck: false, files: [] }), [])
  })

  it('reads a bare typecheck as the typecheck alone', () => {
    assert.deepEqual(parseRequest(['typecheck']), { _tag: 'Request', project: 'none', typecheck: true, changed: false, files: [] })
  })

  it('takes --allow-local for a unit run or typecheck, and reads the environment opt-in', () => {
    const unit = parseRequest(['unit', '--allow-local', 'a.test.ts'])
    assert.equal(unit._tag === 'Request' ? unit.allowLocal : undefined, true)
    const typecheck = parseRequest(['typecheck', '--allow-local'])
    assert.equal(typecheck._tag === 'Request' ? typecheck.allowLocal : undefined, true)
    const plain = parseRequest(['unit', 'a.test.ts'])
    assert.equal(plain._tag === 'Request' ? plain.allowLocal : 'not-request', undefined)
    assert.isTrue(allowLocalFrom({ env: '1' }))
    assert.isTrue(allowLocalFrom({ env: 'true' }))
    assert.isFalse(allowLocalFrom({ env: '0' }))
    assert.isTrue(allowLocalFrom({ flag: true, env: '' }))
    assert.include(usage, '--allow-local')
  })

  it('takes --changed for unit alone, and refuses it beside file filters or another project', () => {
    assert.deepEqual(parseRequest(['unit', '--changed', '--typecheck']), { _tag: 'Request', project: 'unit', typecheck: true, changed: true, files: [] })
    assert.equal(parseRequest(['unit', '--changed', 'a.test.ts'])._tag, 'Usage')
    assert.equal(parseRequest(['system', '--changed'])._tag, 'Usage')
  })

  it('answers help, and refuses an unknown project or flag with the usage', () => {
    assert.equal(parseRequest(['--help'])._tag, 'Help')
    const unknown = parseRequest(['browser', 'x.test.ts'])
    assert.equal(unknown._tag, 'Usage')
    const flag = parseRequest(['unit', '--watch'])
    assert.equal(flag._tag, 'Usage')
    assert.include(flag._tag === 'Usage' ? flag.message : '', '--watch')
    assert.equal(parseRequest([])._tag, 'Usage')
  })
})

describe('when no worker answers', () => {
  it('refuses a unit batch by default, naming the workers tried and how to retry', () => {
    const route = routeWithoutWorkers({
      request: { project: 'unit', typecheck: true, files: ['a.test.ts'] },
      reason: 'emi: SSH ended (exit 255)',
      workersTried: ['emi', 'm1'],
    })
    assert.equal(route._tag, 'Refuse')
    const message = route._tag === 'Refuse' ? route.message : ''
    const hint = route._tag === 'Refuse' ? route.hint : ''
    assert.include(message, 'emi: SSH ended (exit 255)')
    assert.include(message, '(workers tried: emi, m1)')
    assert.include(message, 'local fallback is off')
    assert.include(hint, 'node --run test:remote')
    assert.include(hint, '--allow-local')
    assert.include(hint, 'NOTRECODE_TEST_REMOTE_ALLOW_LOCAL')
  })

  it('refuses a typecheck too, and names the source hint when no worker is configured', () => {
    const route = routeWithoutWorkers({
      request: { project: 'none', typecheck: true, files: [] },
      reason: 'no remote worker is configured',
      workersTried: [],
      contextHint: 'Write .notrecode/test-workers.json',
    })
    assert.equal(route._tag, 'Refuse')
    const hint = route._tag === 'Refuse' ? route.hint : ''
    assert.include(hint, 'Write .notrecode/test-workers.json')
    assert.include(hint, 'rerun the same `node --run test:remote` command')
  })

  it('runs a unit batch or typecheck here only with explicit opt-in', () => {
    const unit = routeWithoutWorkers({ request: { project: 'unit', typecheck: true, files: ['a.test.ts'] }, reason: 'no worker connected', allowLocal: true })
    assert.equal(unit._tag, 'Local')
    assert.include(unit._tag === 'Local' ? unit.note : '', 'explicitly allowed')
    assert.include(unit._tag === 'Local' ? unit.note : '', 'no worker connected')
    const typecheck = routeWithoutWorkers({ request: { project: 'none', typecheck: true, files: [] }, reason: 'no worker connected', allowLocal: true })
    assert.equal(typecheck._tag, 'Local')
  })

  it('refuses a system or acceptance run here by default', () => {
    // The default stays the fleet even though the opt-in can take it; only `--allow-local` moves it (2026-12-20).
    for (const project of ['system', 'acceptance'] as const) {
      const route = routeWithoutWorkers({ request: { project, typecheck: false, files: [] }, reason: 'every worker stayed busy' })
      assert.equal(route._tag, 'Refuse')
      assert.include(route._tag === 'Refuse' ? route.hint : '', '--allow-local')
    }
  })

  it('runs a system or acceptance file here when the person explicitly allowed it', () => {
    // The refusal above is the default; an explicit opt-in is the person saying this machine may take it (2026-12-20).
    const system = routeWithoutWorkers({
      request: { project: 'system', typecheck: false, files: ['apps/web/test/offline-shell.system.test.ts'] },
      reason: 'emi: busy (a landing gate runs on this host)',
      allowLocal: true,
    })
    assert.equal(system._tag, 'Local')
    assert.include(system._tag === 'Local' ? system.note : '', 'explicitly allowed')
    const acceptance = routeWithoutWorkers({ request: { project: 'acceptance', typecheck: false, files: [] }, reason: 'busy', allowLocal: true })
    assert.equal(acceptance._tag, 'Local')
  })
})

describe('the local fallback', () => {
  it('typechecks what changed, then runs the selected unit files', () => {
    assert.deepEqual(localSteps({ project: 'unit', typecheck: true, files: ['a.test.ts'] }), [
      { label: 'typecheck', binary: 'node', args: ['tooling/typecheck/main.ts', '--allow-local'] },
      { label: 'unit', binary: 'node', args: ['node_modules/vitest/vitest.mjs', 'run', '--project', 'unit', 'a.test.ts'] },
    ])
    assert.deepEqual(localSteps({ project: 'none', typecheck: true, files: [] }), [
      { label: 'typecheck', binary: 'node', args: ['tooling/typecheck/main.ts', '--allow-local'] },
    ])
    assert.deepEqual(localSteps({ project: 'system', typecheck: false, files: ['apps/web/test/x.system.test.ts'] }), [
      { label: 'system', binary: 'node', args: ['node_modules/vitest/vitest.mjs', 'run', '--project', 'system', 'apps/web/test/x.system.test.ts'] },
    ])
  })
})

describe('what --changed runs, from the answer checks.select gave', () => {
  const request: TestRequest = { project: 'unit', typecheck: true, files: [] }

  it('runs the selected files', () => {
    const chosen = fromSelection({ request, files: ['a.test.ts', 'b.test.ts'] })
    assert.deepEqual(chosen.request, { project: 'unit', typecheck: true, files: ['a.test.ts', 'b.test.ts'] })
    assert.include(chosen.note, '2 unit files')
  })

  it('runs no test when nothing is selected, and keeps the typecheck', () => {
    const chosen = fromSelection({ request, files: [] })
    assert.deepEqual(chosen.request, { project: 'none', typecheck: true, files: [] })
  })
})

describe('the requests the detached queue takes', () => {
  const unit: TestRequest = { project: 'unit', typecheck: true, files: ['a.test.ts'] }

  it('takes named unit files and the typecheck, as one run each', () => {
    assert.deepEqual(queuedRuns(unit), [['unit', 'a.test.ts'], ['typecheck']])
    assert.deepEqual(queuedRuns({ project: 'none', typecheck: true, files: [] }), [['typecheck']])
  })

  it('splits many files into runs that each end in time, and drops none', () => {
    const files = Array.from({ length: 101 }, (_, index) => `${String(index)}.test.ts`)
    const runs = queuedRuns({ ...unit, typecheck: false, files })
    assert.deepEqual(
      runs.map(run => run.length - 1),
      [50, 50, 1],
    )
    assert.deepEqual(
      runs.flatMap(run => run.slice(1)),
      files,
    )
  })

  it('keeps a short batch in one run however many files it has, and cuts a long one by its recorded seconds', () => {
    const files = Array.from({ length: 80 }, (_, index) => `${String(index)}.test.ts`)
    const cut = (seconds: number) =>
      queuedRuns({ ...unit, typecheck: false, files }, Object.fromEntries(files.map(file => [file, seconds]))).map(run => run.length - 1)
    assert.deepEqual(cut(1), [80])
    assert.deepEqual(cut(19), [20, 20, 20, 20])
    assert.deepEqual(
      cut(900),
      Array.from({ length: 80 }, () => 1),
    )
  })

  it('sends the preflight as its test plan and one run of the static checks, each repeated by --fresh', () => {
    const request = { project: 'preflight', typecheck: false, files: ['a.test.ts'] } as const
    assert.deepEqual(queuedRuns(request), [['unit', 'a.test.ts'], ['preflight']])
    assert.deepEqual(queuedRuns({ ...request, fresh: true }), [
      ['unit', 'a.test.ts', '--fresh'],
      ['preflight', '--fresh'],
    ])
  })

  it('takes system and acceptance files too, few enough for the time limit', () => {
    const files = Array.from({ length: 13 }, (_, index) => `${String(index)}.system.test.ts`)
    for (const project of ['system', 'acceptance'] as const) {
      const runs = queuedRuns({ project, typecheck: true, files })
      assert.deepEqual(runs, [[project, ...files.slice(0, 12)], [project, ...files.slice(12)], ['typecheck']])
    }
  })

  it('refuses the shard options, naming the command that works: the queue splits a run', () => {
    for (const project of ['unit', 'system', 'acceptance'])
      for (const option of ['--shards', '--state', '--durations', '--yield-lane']) {
        const refused = parseRequest([project, 'a.test.ts', option, option === '--shards' ? '2' : 'f'])
        assert.include(refused._tag === 'Usage' ? refused.message : '', `node --run test:remote -- ${project} <test files>`)
      }
  })
})
