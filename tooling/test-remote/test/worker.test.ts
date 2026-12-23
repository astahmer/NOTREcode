import { assert, describe, it } from '@effect/vitest'
import { parseRemoteWorkers, parseWorkerList, parseWorkersFile } from '../worker.ts'

describe('the workers a run enrolls', () => {
  it('refuses to invent one: nothing configured names no machine and says where to put one', () => {
    const parsed = parseRemoteWorkers({ workers: '', worker: '', ssh: '', file: undefined })
    assert.equal(parsed._tag, 'Unconfigured')
    const hint = parsed._tag === 'Unconfigured' ? parsed.hint : ''
    assert.include(hint, 'NOTRECODE_TEST_REMOTE_WORKERS')
    assert.include(hint, 'mkdir -p .notrecode && echo \'{"workers":[{"name":"<host>","ssh":"<user@host>"}]}\' > .notrecode/test-workers.json')
    assert.notInclude(hint, '\n', 'one line to copy')
  })

  it('keeps the one-worker pair working and refuses half of it', () => {
    assert.deepEqual(parseRemoteWorkers({ workers: '', worker: 'worker-b', ssh: 'worker-b-lan', file: undefined }), {
      _tag: 'Workers',
      workers: [{ workerId: 'worker-b', sshTarget: 'worker-b-lan' }],
    })
    const noTarget = parseRemoteWorkers({ workers: '', worker: 'worker-b', ssh: '', file: undefined })
    assert.equal(noTarget._tag, 'Invalid')
    assert.include(noTarget._tag === 'Invalid' ? noTarget.message : '', 'NOTRECODE_TEST_REMOTE_SSH is not')

    const noName = parseRemoteWorkers({ workers: '', worker: '', ssh: 'you@worker-b', file: undefined })
    assert.equal(noName._tag, 'Invalid')
    assert.include(noName._tag === 'Invalid' ? noName.message : '', 'NOTRECODE_TEST_REMOTE_WORKER is not')
  })

  it('reads several workers from name=ssh-target pairs, in order', () => {
    assert.deepEqual(parseRemoteWorkers({ workers: ' worker-a=you@worker-a , worker-b=worker-b ', worker: 'ignored', ssh: 'ignored', file: undefined }), {
      _tag: 'Workers',
      workers: [
        { workerId: 'worker-a', sshTarget: 'you@worker-a' },
        { workerId: 'worker-b', sshTarget: 'worker-b' },
      ],
    })
  })

  it('refuses a pair without a target, a repeated name and an unusable name', () => {
    const noTarget = parseWorkerList('worker-b')
    assert.equal(noTarget._tag, 'Invalid')
    assert.include(noTarget._tag === 'Invalid' ? noTarget.message : '', 'names no ssh target')

    const repeated = parseWorkerList('worker-b=worker-b,worker-b=worker-b')
    assert.equal(repeated._tag, 'Invalid')
    assert.include(repeated._tag === 'Invalid' ? repeated.message : '', 'names "worker-b" twice')

    const unusable = parseWorkerList(' worker-b=worker-b,worker b=x')
    assert.equal(unusable._tag, 'Invalid')
    assert.include(unusable._tag === 'Invalid' ? unusable.message : '', 'unusable worker')
  })

  it('reads the untracked file, and says so when it is not that list', () => {
    assert.deepEqual(parseRemoteWorkers({ workers: '', worker: '', ssh: '', file: '{"workers":[{"name":"worker-a","ssh":"you@worker-a"}]}' }), {
      _tag: 'Workers',
      workers: [{ workerId: 'worker-a', sshTarget: 'you@worker-a' }],
    })

    const notJson = parseWorkersFile('worker-a=you@worker-a')
    assert.equal(notJson._tag, 'Invalid')
    assert.include(notJson._tag === 'Invalid' ? notJson.message : '', '.notrecode/test-workers.json is not a list of workers')

    const empty = parseWorkersFile('{"workers":[]}')
    assert.equal(empty._tag, 'Invalid')
    assert.include(empty._tag === 'Invalid' ? empty.message : '', 'names no worker')
  })

  it('reads a list that still names the slots and join timeout of the shards: each host measures its own room', () => {
    assert.deepEqual(parseWorkersFile('{"workers":[{"name":"build-box","ssh":"you@build-box","slots":1,"joinTimeoutSeconds":120}]}'), {
      _tag: 'Workers',
      workers: [{ workerId: 'build-box', sshTarget: 'you@build-box' }],
    })
  })

  it('lets the environment win over the file', () => {
    assert.deepEqual(
      parseRemoteWorkers({
        workers: 'worker-c=worker-c',
        worker: '',
        ssh: '',
        file: '{"workers":[{"name":"worker-a","ssh":"you@worker-a"}]}',
      }),
      { _tag: 'Workers', workers: [{ workerId: 'worker-c', sshTarget: 'worker-c' }] },
    )
  })

  it('reads the user-level file when the workspace has none, and lets the workspace file win over it', () => {
    const userFile = '{"workers":[{"name":"worker-user","ssh":"you@worker-user"}]}'
    assert.deepEqual(parseRemoteWorkers({ workers: '', worker: '', ssh: '', file: undefined, userFile }), {
      _tag: 'Workers',
      workers: [{ workerId: 'worker-user', sshTarget: 'you@worker-user' }],
    })
    assert.deepEqual(
      parseRemoteWorkers({
        workers: '',
        worker: '',
        ssh: '',
        file: '{"workers":[{"name":"worker-ws","ssh":"you@worker-ws"}]}',
        userFile,
      }),
      { _tag: 'Workers', workers: [{ workerId: 'worker-ws', sshTarget: 'you@worker-ws' }] },
    )
    const invalidWorkspace = parseRemoteWorkers({ workers: '', worker: '', ssh: '', file: 'not json', userFile })
    assert.equal(invalidWorkspace._tag, 'Invalid')
  })
})
