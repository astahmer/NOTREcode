import { agentRun } from '@notrecode/agent-loop/contracts'
import { backlogClaim, backlogComment, backlogDone, backlogGet, backlogList, backlogMove, backlogReady, backlogRelease } from '@notrecode/backlog/contracts'
import { KeyIdentities, loadInstallationIdentity } from '@notrecode/federation'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, type Invocation, type Participant, Participants, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { type Message, messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Duration, Effect, Exit, Layer, Option, PubSub, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { SecureRandom, Signature } from 'effect/crypto'
import {
  type Contribution,
  operations,
  ReceiptBody,
  type Task,
  type TaskChange,
  TaskFailure,
  TaskNotFound,
  TaskRefused,
  type TaskReceipt,
  tasksCancel,
  tasksClaim,
  tasksContribute,
  tasksGet,
  tasksList,
  tasksPublish,
  tasksReceipts,
  tasksVerify,
  tasksWatch,
  type Verification,
  type VerificationResult,
} from './contracts.ts'
import { makeStore, type ReceiptRow } from './store.ts'
import { tasksPanel } from './ui-metadata.ts'
import { tasksWorkSource } from './work-source.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { callerDecides } from '@notrecode/runtime-contracts/person-only'

export interface TaskCollabOptions {
  /** A contributor's claim length when tasks.claim names none. Default 120 minutes. */
  readonly leaseMinutes?: number
  /** Contributors one task allows when tasks.publish names none. Default 4. */
  readonly maxContributors?: number
}

const cryptoLayer = KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provideMerge(SecureRandom.layerWebCrypto))

const ShellCompleted = Schema.Struct({
  _tag: Schema.Literal('Completed'),
  exitCode: Schema.NullOr(Schema.Number),
  stdout: Schema.String,
  stderr: Schema.String,
})
const decodeShell = Schema.decodeUnknownOption(ShellCompleted)

const itemIdOf = (ref: string) => (ref.startsWith('b:') ? ref.slice(2) : ref)

const failure = (what: string, hint: string) => (error: { readonly _tag: string; readonly message?: unknown; readonly hint?: unknown }) =>
  new TaskFailure({
    message: `${what} failed: ${error._tag}${typeof error.message === 'string' ? `: ${error.message}` : ''}`,
    hint: typeof error.hint === 'string' ? error.hint : hint,
  })

const textOf = (message: Message) =>
  message.parts
    .flatMap(part => (part._tag === 'Text' ? [part.text] : []))
    .join('\n')
    .trim()

const verdictPasses = (answer: string) => /\bVERDICT:\s*PASS\b/iu.test(answer)

/**
 * Task collaboration on the backlog: `tasks.publish` turns an item into a task a pool of agents works on together
 * (several claims, one contribution each or more), `tasks.verify` runs a command or a reviewer agent before the task
 * counts as complete, and every contribution and verification gets a receipt signed with the installation key (the
 * identity pools and federation sign with). The backlog is reached through the kernel only.
 */
export const taskCollabPlugin = (options: TaskCollabOptions = {}) =>
  definePlugin({
    id: 'task-collab',
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const changes = yield* PubSub.sliding<TaskChange>(256)
      const written = yield* makeStore
      /** Every write that moves a task is told to `tasks.watch`, whoever makes it. */
      const told =
        <Input, A, E, R>(idOf: (input: Input) => string, write: (input: Input) => Effect.Effect<A, E, R>) =>
        (input: Input) =>
          Effect.tap(write(input), () => PubSub.publish(changes, { _tag: 'Changed', id: idOf(input) }))
      const store = {
        ...written,
        saveTask: told(({ id }) => id, written.saveTask),
        saveContributor: told(({ task }) => task, written.saveContributor),
        saveContribution: told(({ task }) => task, written.saveContribution),
        setState: told(({ id }) => id, written.setState),
      }
      const sql = yield* SqlClient.SqlClient
      /**
       * The installation key and federation's tables exist once a receipt needs signing: loading them in setup ran the
       * federation migrations and read or created the key on every command, 47-75 ms of the boot for commands that never
       * sign. A success is kept for the generation's life; a failure is retried on the next sign instead of poisoning it.
       */
      const cacheLoaded = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        Effect.cachedWithTTL(effect, exit => (Exit.isSuccess(exit) ? Duration.infinity : Duration.zero))
      const cachedIdentity = yield* cacheLoaded(loadInstallationIdentity.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.provide(cryptoLayer)))
      const cachedKeys = yield* cacheLoaded(KeyIdentities.pipe(Effect.provideService(SqlClient.SqlClient, sql), Effect.provide(cryptoLayer)))
      // A storage failure is not an operation error: the task failure names the missing thing and where to look.
      const signingIdentity = cachedIdentity.pipe(
        Effect.mapError(failure('loading the installation key', 'Check the SQLite file the installation keeps its data in (notre doctor), then retry.')),
      )
      const verifyingKeys = cachedKeys.pipe(
        Effect.mapError(failure('loading the installation keys', 'Check the SQLite file the installation keeps its data in (notre doctor), then retry.')),
      )
      const defaultLease = options.leaseMinutes ?? 120
      const defaultMax = options.maxContributors ?? 4

      const taskParticipant = (id: string, behalf: Participant): Participant => ({ id: `task:${id}`, kind: 'automation', onBehalfOf: behalf })
      const asTask = (id: string, invocation: Invocation) => withInvocation({ ...invocation, participant: taskParticipant(id, invocation.participant) })

      const sign = (body: ReceiptBody) =>
        Effect.flatMap(signingIdentity, identity =>
          Effect.map(identity.sign(Schema.encodeSync(ReceiptBody)(body)), signature => ({ ...body, signature }) satisfies ReceiptRow),
        )

      const verify = (row: ReceiptRow): Effect.Effect<TaskReceipt, TaskFailure> =>
        Effect.flatMap(verifyingKeys, keys =>
          Effect.map(keys.verify({ did: row.signer, payload: Schema.encodeSync(ReceiptBody)(row), signature: row.signature }), verified => ({
            ...row,
            verified,
          })),
        )

      const receipt = (input: {
        readonly task: string
        readonly kind: ReceiptBody['kind']
        readonly subject: string
        readonly participant: Participant
        readonly text: string
        readonly at: number
      }) =>
        Effect.gen(function* () {
          const signer = (yield* signingIdentity).did
          const row = yield* sign({
            id: WallClock.randomId(),
            task: input.task,
            kind: input.kind,
            subject: input.subject,
            participant: { id: input.participant.id, kind: input.participant.kind },
            text: input.text,
            at: input.at,
            signer,
          })
          yield* store.saveReceipt(row)
          return yield* verify(row)
        })

      const loadNow = (ref: string) =>
        Effect.flatMap(Clock.currentTimeMillis, now => Effect.flatMap(store.task(itemIdOf(ref), now), Effect.fromOption)).pipe(
          Effect.mapError(() => new TaskNotFound({ id: ref, hint: 'List tasks with tasks.list; publish a backlog item with tasks.publish.' })),
        )

      const requireOpen = (task: Task) =>
        task.state === 'open'
          ? Effect.void
          : Effect.fail(
              new TaskRefused({ reason: 'notOpen', message: `task b:${task.id} is ${task.state}`, hint: 'Pick another task (tasks.list state: open).' }),
            )

      const publish = (input: typeof tasksPublish.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const id = itemIdOf(input.item)
          const existing = yield* store.task(id, yield* Clock.currentTimeMillis)
          if (Option.isSome(existing) && existing.value.state !== 'cancelled')
            return yield* new TaskRefused({
              reason: 'alreadyPublished',
              message: `b:${id} is already a ${existing.value.state} task`,
              hint: 'Read it with tasks.get.',
            })
          if (input.doneWhen === 'verified' && !(yield* callerDecides))
            return yield* new TaskRefused({
              reason: 'notAPerson',
              message: `${invocation.participant.id} cannot let a verification mark b:${id} done`,
              hint: 'Publish with doneWhen: review (a person marks it done after the review), or ask a person with a question to publish it with doneWhen: verified.',
            })
          const detail = yield* kernel
            .invoke(backlogGet, { id })
            .pipe(Effect.mapError(failure(`backlog.get b:${id}`, 'Create the item first (backlog.create), or enable the backlog plugin.')))
          // The task holds the item: nobody starts it alone (backlog.start) while the pool works on it.
          yield* kernel
            .invoke(backlogClaim, { id, holder: taskParticipant(id, invocation.participant), leaseMinutes: 10_080 })
            .pipe(
              asTask(id, invocation),
              Effect.mapError(failure(`backlog.claim b:${id}`, 'Release the item (backlog.release) or wait for its claim to end, then publish again.')),
            )
          const at = yield* Clock.currentTimeMillis
          yield* store.saveTask({
            id,
            title: detail.item.title,
            pool: input.pool ?? [],
            verification: input.verification,
            maxContributors: input.maxContributors ?? defaultMax,
            doneWhen: input.doneWhen ?? 'review',
            publishedBy: { id: invocation.participant.id, kind: invocation.participant.kind },
            at,
          })
          if (input.notify === true)
            yield* Effect.forEach(
              input.pool ?? [],
              agent =>
                kernel
                  .invokeEncoded('agents.send', {
                    to: `agent:${agent}`,
                    body: `Task b:${id} is published for you: ${detail.item.title}\n\n${detail.item.body}\n\nJoin it with tasks_claim { "task": "${id}" }, then record your work with tasks_contribute.`.slice(
                      0,
                      20_000,
                    ),
                  })
                  .pipe(Effect.mapError(failure('agents.send', 'Enable the agent-mail plugin to notify the pool, or publish without notify.'))),
              { discard: true },
            )
          return yield* loadNow(id)
        }).pipe(Effect.withSpan('task publish', { attributes: { pool: input.pool?.length ?? 0 } }))

      /**
       * The item's open blockers, through `backlog.ready`: a published task holds its own item (`task:<id>`), so its own
       * `Claimed` reason is expected and only a `BlockedBy` one keeps contributors off.
       */
      const openBlockers = (id: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const entries = yield* kernel
            .invoke(backlogReady, { id })
            .pipe(Effect.mapError(failure(`backlog.ready b:${id}`, 'Enable the backlog plugin, or check the item with backlog.ready.')))

          const reasons = entries.find(entry => entry.id === itemIdOf(id))?.reasons ?? []
          return reasons.flatMap(reason => (reason._tag === 'BlockedBy' ? [reason.item] : []))
        })

      const claim = (input: typeof tasksClaim.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const participant = invocation.participant
          const task = yield* loadNow(input.task)
          yield* requireOpen(task)
          const agent = participant.kind === 'agent' && participant.id.startsWith('agent:') ? participant.id.slice('agent:'.length) : undefined
          if (task.pool.length > 0 && !Participants.actsAsPerson(participant) && (agent === undefined || !task.pool.includes(agent)))
            return yield* new TaskRefused({
              reason: 'notInPool',
              message: `${participant.id} is not in the pool of b:${task.id} (${task.pool.join(', ')})`,
              hint: 'Pick a task published for you (tasks.list), or ask the publisher to add you.',
            })
          const blocked = yield* openBlockers(task.id)
          if (blocked.length > 0)
            return yield* new TaskRefused({
              reason: 'blocked',
              message: `b:${task.id} waits on ${blocked.map(id => `b:${id}`).join(', ')}`,
              hint: 'Pick other work (tasks.list state: open); claim it once those items are done.',
            })
          const now = yield* Clock.currentTimeMillis
          const others = (yield* store.contributors(task.id)).filter(row => row.until > now && row.participant.id !== participant.id)
          if (others.length >= task.maxContributors)
            return yield* new TaskRefused({
              reason: 'full',
              message: `b:${task.id} already has ${others.length} active contributors (max ${task.maxContributors})`,
              hint: 'Do not retry: pick other work (tasks.list state: open).',
            })
          return yield* store.saveContributor({
            task: task.id,
            participant: { id: participant.id, kind: participant.kind },
            claimedAt: now,
            until: now + (input.leaseMinutes ?? defaultLease) * 60_000,
          })
        })

      const contributeTo = (input: typeof tasksContribute.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const participant = invocation.participant
          const task = yield* loadNow(input.task)
          yield* requireOpen(task)
          const now = yield* Clock.currentTimeMillis
          const held = (yield* store.contributors(task.id)).some(row => row.participant.id === participant.id && row.until > now)
          if (!held)
            return yield* new TaskRefused({
              reason: 'notClaimed',
              message: `${participant.id} holds no claim on b:${task.id}`,
              hint: `Claim it first: tasks.claim { task: "${task.id}" }.`,
            })
          const id = WallClock.randomId()
          const signed = yield* receipt({ task: task.id, kind: 'contribution', subject: id, participant, text: input.summary, at: now })
          const contribution: Contribution = {
            id,
            task: task.id,
            participant: { id: participant.id, kind: participant.kind },
            summary: input.summary,
            ref: input.ref ?? null,
            at: now,
            receipt: signed,
          }
          yield* store.saveContribution({ ...contribution, receipt: signed.id })

          return contribution
        }).pipe(Effect.withSpan('task contribute'))

      const runCommand = (verification: Extract<Verification, { readonly _tag: 'Command' }>) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const shell = {
            command: verification.command,
            // The verdict is this command's exit code, so it is never moved to the background.
            onTimeout: 'kill',
            ...(verification.timeoutMs === undefined ? {} : { timeoutMs: verification.timeoutMs }),
          }
          const raw = yield* kernel
            .invokeEncoded('shell.run', shell)
            .pipe(Effect.mapError(failure('shell.run', 'Load tools-core (it runs the verification command), or verify with a reviewer agent.')))

          const result = decodeShell(raw)
          if (Option.isNone(result)) return { passed: false, output: 'the command did not complete', thread: null }
          const output = [result.value.stdout, result.value.stderr]
            .filter(text => text !== '')
            .join('\n')
            .slice(-4_000)
          return { passed: result.value.exitCode === 0, output: `exit ${result.value.exitCode ?? 'none'}${output === '' ? '' : `\n${output}`}`, thread: null }
        })

      const runReviewer = (input: {
        readonly task: Task
        readonly reviewer: Extract<Verification, { readonly _tag: 'Reviewer' }>
        readonly invocation: Invocation
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const contributions = yield* store.contributions(input.task.id)
          const thread = yield* kernel
            .invoke(threadsCreate, { title: `Review · task b:${input.task.id} ${input.task.title}`.slice(0, 200) })
            .pipe(Effect.mapError(failure('threads.create', 'Check the threads plugin, then verify again.')))
          const brief = [
            `Review task b:${input.task.id}: ${input.task.title}`,
            '',
            ...contributions.map(row => `- ${row.participant.id}${row.ref === null ? '' : ` (${row.ref})`}: ${row.summary}`),
            '',
            'Answer with VERDICT: PASS when the contributions complete the task, else VERDICT: FAIL and what is missing.',
          ].join('\n')
          yield* kernel
            .invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: brief }] })
            .pipe(asTask(input.task.id, input.invocation), Effect.mapError(failure('messages.send', 'Check the threads plugin, then verify again.')))
          const base = { threadId: thread.id, agent: input.reviewer.agent, wait: true }
          const turn = input.reviewer.model === undefined ? base : { ...base, model: input.reviewer.model }
          const run = yield* kernel
            .invoke(agentRun, turn)
            .pipe(
              asTask(input.task.id, input.invocation),
              Effect.mapError(failure('agent.run', 'Check agents.list for the reviewer agent, then verify again.')),
            )
          const page = yield* kernel
            .invoke(messagesList, { thread: thread.id, order: 'desc', limit: 20 })
            .pipe(Effect.mapError(failure('messages.list', 'Retry.')))

          const answer = page.messages.find(message => message.author.kind === 'agent' && textOf(message) !== '')
          const output = answer === undefined ? `the reviewer's turn ended ${run.state} without an answer` : textOf(answer).slice(0, 4_000)
          return { passed: run.state === 'completed' && verdictPasses(output), output, thread: thread.id }
        })

      /** Passing completes the task and hands the item back to the board: a comment, the review column, the claim released. */
      const handBack = (input: { readonly task: Task; readonly result: VerificationResult; readonly invocation: Invocation }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const as = asTask(input.task.id, input.invocation)
          const verdict = input.result.passed ? 'passed' : 'failed'
          yield* kernel
            .invoke(backlogComment, {
              id: input.task.id,
              body: `Task verification ${input.result.attempt} ${verdict}:\n\n${input.result.output}`.slice(0, 20_000),
            })
            .pipe(as)
          if (!input.result.passed) return
          const board = yield* kernel.invoke(backlogList, {})
          const done = board.columns.find(column => column.category === 'done')
          if (input.task.doneWhen === 'verified' && done !== undefined) {
            // The person who published the task chose this (people only); the move is theirs, recorded as it: the activity
            // names the agent that ran the verification as the actor, the publisher as `onBehalfOf`, and the reason.
            yield* kernel
              .invoke(backlogDone, {
                id: input.task.id,
                status: done.id,
                onBehalfOf: input.task.publishedBy,
                reason: `verified task b:${input.task.id}`,
              })
              .pipe(
                withInvocation({
                  ...input.invocation,
                  correlationId: `task:${input.task.id}:${input.result.id}`,
                }),
              )
            return
          }
          const review = board.columns.find(column => column.category === 'review')
          if (review !== undefined) yield* kernel.invoke(backlogMove, { id: input.task.id, status: review.id }).pipe(as)
          yield* kernel.invoke(backlogRelease, { id: input.task.id }).pipe(as)
        }).pipe(
          Effect.catch(error =>
            Effect.logWarning(
              `task b:${input.task.id}: updating the backlog item failed (${error._tag}); the verification is recorded, update the item by hand.`,
            ),
          ),
        )

      const verifyTask = (input: typeof tasksVerify.input.Type) =>
        Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          const task = yield* loadNow(input.task)
          yield* requireOpen(task)
          if (task.contributions === 0)
            return yield* new TaskRefused({
              reason: 'noContributions',
              message: `b:${task.id} has no contribution to verify`,
              hint: 'Claim it and record your work with tasks.contribute first.',
            })
          // One verification at a time: the state moves to verifying only from open.
          if (!(yield* store.setState({ id: task.id, from: 'open', to: 'verifying' })))
            return yield* new TaskRefused({ reason: 'notOpen', message: `b:${task.id} is being verified`, hint: 'Wait for that verification (tasks.get).' })
          const check: Effect.Effect<{ readonly passed: boolean; readonly output: string; readonly thread: string | null }, TaskFailure, Kernel> =
            task.verification._tag === 'Command' ? runCommand(task.verification) : runReviewer({ task, reviewer: task.verification, invocation })
          const outcome = yield* check.pipe(
            Effect.onExit(exit => (exit._tag === 'Failure' ? Effect.ignore(store.setState({ id: task.id, from: 'verifying', to: 'open' })) : Effect.void)),
          )
          const at = yield* Clock.currentTimeMillis
          const id = WallClock.randomId()
          const attempt = (yield* store.verifications(task.id)).length + 1
          const signed = yield* receipt({
            task: task.id,
            kind: 'verification',
            subject: id,
            participant: invocation.participant,
            text: `${outcome.passed ? 'passed' : 'failed'}: ${outcome.output}`,
            at,
          })
          const result: VerificationResult = {
            id,
            task: task.id,
            attempt,
            passed: outcome.passed,
            output: outcome.output,
            thread: outcome.thread,
            at,
            receipt: signed,
          }
          yield* store.saveVerification({ ...result, receipt: signed.id })
          yield* store.setState({ id: task.id, from: 'verifying', to: outcome.passed ? 'completed' : 'open', at })
          yield* handBack({ task, result, invocation })

          return result
        }).pipe(Effect.withSpan('task verify'))

      const cancel = (input: typeof tasksCancel.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const invocation = yield* CurrentInvocation
          const task = yield* loadNow(input.task)
          yield* requireOpen(task)
          yield* store.setState({ id: task.id, from: 'open', to: 'cancelled' })
          yield* Effect.ignore(kernel.invoke(backlogRelease, { id: task.id }).pipe(asTask(task.id, invocation)))
          return yield* loadNow(task.id)
        })

      const detail = (input: typeof tasksGet.input.Type) =>
        Effect.gen(function* () {
          const task = yield* loadNow(input.task)
          const receipts = new Map((yield* Effect.forEach(yield* store.receipts(task.id), verify)).map(row => [row.id, row]))

          const of = (id: string) => Effect.fromNullishOr(receipts.get(id)).pipe(Effect.orDie)
          return {
            task,
            contributors: yield* store.contributors(task.id),
            contributions: yield* Effect.forEach(yield* store.contributions(task.id), row =>
              Effect.map(of(row.receipt), signed => ({ ...row, receipt: signed })),
            ),
            verifications: yield* Effect.forEach(yield* store.verifications(task.id), row =>
              Effect.map(of(row.receipt), signed => ({ ...row, receipt: signed })),
            ),
          }
        })

      const taskLine =
        'b:{id}\t{state}\t{activeContributors}/{maxContributors} contributors\t{contributions} contributions[[\tverification {lastVerification}]]\t{title}'
      const receiptLine = '{kind}\t{participant.id}\t{verified|yes:signed}{verified|no:FORGED}\t{at|time}\t{text}'
      const exposures = exposeTools({
        name: 'task-collab',
        entries: [
          { _tag: 'Tool', operation: tasksPublish.id, cli: { positional: ['item'] }, render: { _tag: 'Text', lines: [taskLine] } },
          {
            _tag: 'Tool',
            operation: tasksList.id,
            cli: { capabilities: [] },
            render: { _tag: 'Text', lines: [{ each: '', lines: [taskLine], empty: 'no tasks published.' }] },
          },
          { _tag: 'Tool', operation: tasksGet.id, cli: { capabilities: [], positional: ['task'] } },
          {
            _tag: 'Tool',
            operation: tasksClaim.id,
            cli: { positional: ['task'] },
            render: { _tag: 'Text', lines: ['{participant.id} contributes to b:{task} until {until|time}'] },
          },
          {
            _tag: 'Tool',
            operation: tasksContribute.id,
            cli: { positional: ['task'] },
            render: { _tag: 'Text', lines: ['contribution {id} to b:{task} by {participant.id}', 'receipt {receipt.id} signed by {receipt.signer}'] },
          },
          {
            _tag: 'Tool',
            operation: tasksVerify.id,
            cli: { positional: ['task'] },
            render: {
              _tag: 'Text',
              lines: [
                'verification {attempt} of b:{task}: {passed|yes:passed}{passed|no:failed}',
                '{output}',
                'receipt {receipt.id} signed by {receipt.signer}',
              ],
            },
          },
          {
            _tag: 'Tool',
            operation: tasksReceipts.id,
            cli: { capabilities: [], positional: ['task'] },
            render: { _tag: 'Text', lines: [{ each: '', lines: [receiptLine], empty: 'no receipts.' }] },
          },
          { _tag: 'Tool', operation: tasksCancel.id, destructive: true, cli: { positional: ['task'] }, render: { _tag: 'Text', lines: [taskLine] } },
          {
            _tag: 'Internal',
            operation: tasksWatch.id,
            reason: 'subscription: the joined work list follows it; tasks.list is the exposed read',
          },
        ],
      })

      return [
        contribute(tasksPublish).impl({ name: 'task-collab', run: publish }),
        contribute(tasksList).impl({
          name: 'task-collab',
          run: input => Effect.flatMap(Clock.currentTimeMillis, now => store.tasks({ state: input.state, now })),
        }),
        contribute(tasksGet).impl({ name: 'task-collab', run: detail }),
        contribute(tasksClaim).impl({ name: 'task-collab', run: claim }),
        contribute(tasksContribute).impl({ name: 'task-collab', run: contributeTo }),
        contribute(tasksVerify).impl({ name: 'task-collab', run: verifyTask }),
        contribute(tasksReceipts).impl({
          name: 'task-collab',
          run: input => Effect.flatMap(loadNow(input.task), task => Effect.flatMap(store.receipts(task.id), rows => Effect.forEach(rows, verify))),
        }),
        contribute(tasksCancel).impl({ name: 'task-collab', run: cancel }),
        contribute(tasksWatch).impl({
          name: 'task-collab',
          run: () =>
            Stream.unwrap(
              Effect.map(PubSub.subscribe(changes), subscription =>
                Stream.concat(Stream.succeed({ _tag: 'Subscribed' as const }), Stream.fromSubscription(subscription)),
              ),
            ),
        }),
        ...tasksWorkSource.map(whenLoaded),
        whenLoaded(exposures),
        contributeUi({ plugin: 'task-collab', entries: [tasksPanel] }),
      ]
    }),
  })
