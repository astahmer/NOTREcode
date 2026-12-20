import { assert, describe, it } from '@effect/vitest'
import { allowLocalFrom, fromSelection, localSteps, parseRequest, routeWithoutWorkers, type TestRequest, typecheckWorker, usage } from '../route.ts'

describe('what a test:remote run asks for', () => {
  it('takes the unit project, file filters and --typecheck in any order', () => {
    assert.deepEqual(parseRequest(['--', 'unit', 'a.test.ts', '--typecheck', 'b.test.ts']), {
      _tag: 'Request',
      project: 'unit',
      typecheck: true,
      changed: false,
      files: ['a.test.ts', 'b.test.ts'],
    })
    assert.deepEqual(parseRequest(['system']), { _tag: 'Request', project: 'system', typecheck: false, changed: false, files: [] })
  })

  it('reads a bare preflight as the static landing checks on one worker', () => {
    assert.deepEqual(parseRequest(['preflight']), { _tag: 'Request', project: 'preflight', typecheck: false, changed: false, files: [] })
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
    const unit = parseRequest(['unit', '--allow-local'])
    assert.equal(unit._tag === 'Request' ? unit.allowLocal : undefined, true)
    const typecheck = parseRequest(['typecheck', '--allow-local'])
    assert.equal(typecheck._tag === 'Request' ? typecheck.allowLocal : undefined, true)
    const plain = parseRequest(['unit'])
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

  it('keeps refusing the heavy projects even with local opt-in', () => {
    for (const project of ['system', 'acceptance'] as const) {
      const route = routeWithoutWorkers({ request: { project, typecheck: false, files: [] }, reason: 'no worker connected', allowLocal: true })
      assert.equal(route._tag, 'Refuse')
    }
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
  })
})

describe('what --changed runs, from the answer checks.select gave', () => {
  const request: TestRequest = { project: 'unit', typecheck: true, files: [] }

  it('runs the selected files', () => {
    const chosen = fromSelection({ request, selection: { _tag: 'Selected', files: ['a.test.ts', 'b.test.ts'], recorded: 2, unrecorded: [] } })
    assert.deepEqual(chosen.request, { project: 'unit', typecheck: true, files: ['a.test.ts', 'b.test.ts'] })
    assert.include(chosen.note, '2 unit files')
  })

  it('runs the whole unit project when the selector chose a full run', () => {
    const chosen = fromSelection({ request, selection: { _tag: 'Full', reason: 'no-record', paths: [] } })
    assert.deepEqual(chosen.request, { project: 'unit', typecheck: true, files: [] })
    assert.include(chosen.note, 'no-record')
  })

  it('runs no test when nothing is selected, and keeps the typecheck', () => {
    const chosen = fromSelection({ request, selection: { _tag: 'Selected', files: [], recorded: 0, unrecorded: [] } })
    assert.deepEqual(chosen.request, { project: 'none', typecheck: true, files: [] })
  })
})

describe('the worker that takes the typecheck', () => {
  it('is the connected worker with the most slots, the first configured on a tie', () => {
    const workers = [
      { workerId: 'a', sshTarget: 'a', slots: 2 },
      { workerId: 'b', sshTarget: 'b', slots: 4 },
      { workerId: 'c', sshTarget: 'c', slots: 4 },
    ]
    assert.equal(typecheckWorker(workers)?.workerId, 'b')
    assert.equal(typecheckWorker(workers.slice(0, 0)), undefined)
  })
})
