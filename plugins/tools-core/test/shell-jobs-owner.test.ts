import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Effect } from 'effect'
import { shellEndThreadJobs, shellKill, shellOutput, shellRun, shellThreadJobs } from '../src/contracts.ts'
import { agentIn, alice, workspace } from './harness.ts'

/**
 * A background job belongs to the thread whose agent started it. Its output is a build or a deploy log, and its process
 * is that thread's server, so another thread's agent can neither read what it printed nor stop it. A person reaches
 * every job — the owner's CLI and the web UI are how a person manages a job a thread left behind — and a job started
 * outside any thread belongs to nobody in particular, as it always has.
 */
describe('a background job and the thread that started it', () => {
  it.live(
    'an agent in another thread reads and kills nothing, and the refusal is the one an unknown id gives',
    () =>
      Effect.gen(function* () {
        const { kernel } = yield* workspace()
        const started = yield* kernel.invoke(shellRun, { command: '/bin/sleep 30', background: true }).pipe(withInvocation(agentIn('t1')))
        if (started._tag !== 'Started') return assert.fail('a background job answers with its id')

        // The answer an id that never existed gives, to compare against: a job's existence never crosses threads.
        const unknown = yield* Effect.flip(kernel.invoke(shellOutput, { jobId: 'job-nobody' }).pipe(withInvocation(agentIn('t2'))))
        const read = yield* Effect.flip(kernel.invoke(shellOutput, { jobId: started.jobId }).pipe(withInvocation(agentIn('t2'))))
        assert.strictEqual(read._tag, 'JobNotFound')
        assert.strictEqual(read.hint, unknown.hint, 'a job held by another thread is not found, exactly as a missing one')
        const killed = yield* Effect.flip(kernel.invoke(shellKill, { jobId: started.jobId }).pipe(withInvocation(agentIn('t2'))))
        assert.strictEqual(killed._tag, 'JobNotFound')
        assert.strictEqual(killed.hint, unknown.hint)

        // Both refusals left the job alone: the thread that started it still reads a running job.
        const running = yield* kernel.invoke(shellOutput, { jobId: started.jobId }).pipe(withInvocation(agentIn('t1')))
        assert.strictEqual(running.status, 'running')

        // A person reaches every job, from the CLI or the web.
        const stopped = yield* kernel.invoke(shellKill, { jobId: started.jobId }).pipe(withInvocation(alice))
        assert.strictEqual(stopped.status, 'killed')
      }),
    20_000,
  )

  it.live('ending the jobs of a thread names them, and leaves those of another thread and of nobody', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace()
      const start = (command: string, by: typeof alice) =>
        Effect.gen(function* () {
          const started = yield* kernel.invoke(shellRun, { command, background: true }).pipe(withInvocation(by))

          return started._tag === 'Started' ? started.jobId : yield* Effect.die('a background job answers with its id')
        })
      const mine = yield* start('/bin/sleep  30', agentIn('t1'))
      const others = yield* start('/bin/sleep 31', agentIn('t2'))
      const nobodys = yield* start('/bin/sleep 32', alice)
      const jobs = yield* kernel.invoke(shellThreadJobs, { threadId: 't1' })
      assert.deepStrictEqual(jobs, { own: [{ jobId: mine, name: '/bin/sleep 30' }], unattributed: [{ jobId: nobodys, name: '/bin/sleep 32' }] })
      assert.deepStrictEqual(yield* kernel.invoke(shellEndThreadJobs, { threadId: 't1' }), { ended: jobs.own })
      const status = (jobId: string) => Effect.map(kernel.invoke(shellOutput, { jobId }).pipe(withInvocation(alice)), job => job.status)
      assert.deepStrictEqual(yield* Effect.forEach([mine, others, nobodys], status), ['killed', 'running', 'running'])
      assert.deepStrictEqual(yield* kernel.invoke(shellEndThreadJobs, { threadId: 't1' }), { ended: [] }, 'an ended job is not named twice')
    }),
  )

  it.live('a job started outside any thread stays readable and killable from every thread', () =>
    Effect.gen(function* () {
      const { kernel } = yield* workspace()
      const started = yield* kernel.invoke(shellRun, { command: '/bin/sleep 30', background: true }).pipe(withInvocation(alice))
      if (started._tag !== 'Started') return assert.fail('a background job answers with its id')

      const reading = yield* kernel.invoke(shellOutput, { jobId: started.jobId }).pipe(withInvocation(agentIn('t2')))
      assert.strictEqual(reading.status, 'running')
      const stopped = yield* kernel.invoke(shellKill, { jobId: started.jobId }).pipe(withInvocation(agentIn('t2')))
      assert.strictEqual(stopped.status, 'killed')
    }),
  )
})
