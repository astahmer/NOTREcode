import { type InvokeError, ResolutionError } from '@notrecode/kernel/errors'
import { type Participant } from '@notrecode/kernel/invocation'
import { type OperationDef, type UnaryKind } from '@notrecode/kernel/operation'
import type { TransportClient } from '@notrecode/transport/client'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import type { SceneFixtureEntry, SceneReply } from './contracts.ts'

/**
 * The fake kernel a scene answers with ([plans/sandbox.md] §4.3): every call is answered from the scene's fixture, decoded
 * through the operation's real output Schema, and a call the scene does not answer is refused and logged. Nothing reaches
 * a socket, a file or a process: the fake is a `TransportClient`, which is what `KernelClient` is
 * (`apps/web/src/web/kernel-client.ts`), so a component that calls `KernelClient.invoke` runs unchanged on it.
 */

/** The person the fake kernel answers as: a client that reads `participant` reads a real value, not a made-up shape. */
const fixtureParticipant: Participant = { id: 'local', kind: 'human' }

/** What stops a faked call: the scene did not answer it, or its fixture does not decode as that operation's output. */
export class SceneRefusal extends Schema.TaggedError<SceneRefusal>()('SceneRefusal', {
  scene: Schema.String,
  operation: Schema.String,
  /** The call the UI sent, as JSON: `{ key }`, `{ includeRecovered: true }`, … */
  input: Schema.Json,
  reason: Schema.String,
  hint: Schema.String,
}) {}

/**
 * Why a faked call has no answer, as an operation the kernel could not resolve: a scene is not a live kernel, and this is
 * the wire error type the client's contract carries (`OperationFailed` wraps a plugin's own error instead).
 */
const unresolved = (operationId: string, scene: string, message: string): InvokeError =>
  new ResolutionError({
    operationId,
    kind: 'MissingImpl',
    involved: [scene],
    message,
    hint: `Fix scene ${scene} in its plugin's ui/scenes.ts: a scene answers every operation its UI calls, and a scene never falls through to a live kernel.`,
  })

/**
 * The refusal of a call the scene does not answer, which a caller sees fail. A scene is a stand-in for the client's
 * `invoke`, so its failures stay in that set: the kernel's resolution error, which names the scene and the fix.
 */
const unanswered = (operationId: string, scene: string, reason: string): InvokeError =>
  unresolved(operationId, scene, `${operationId} has no answer in scene ${scene}: ${reason}`)

/**
 * A surface a scene has no live kernel behind: generations and the connection status belong to the connection, and so
 * does a stream the scene does not answer. A scene hands back an empty stream, so a caller gets no made-up event instead
 * of a hang or invented data.
 * SAFETY: `Stream.empty` holds no element, so it is a `Stream<A>` for every `A`: the cast adds no value.
 */
const emptyStream = <A>(): Stream.Stream<A> => Stream.empty as Stream.Stream<A>

/** The watch of a shared panel (`@notrecode/runtime-contracts/shared-panel-feed`), named here so scenes need no contract. */
const sharedPanelWatch = 'sharedPanels.watch'

/** What a caller wants answered: the fixtures of its scene, or a script for a call the fixture leaves open. */
export interface SceneKernelInput {
  readonly scene: string
  readonly fixtures: ReadonlyArray<SceneFixtureEntry>
  /** Answers a call the fixtures do not name; `undefined` leaves that call refused. */
  readonly call?: ((operation: string, input: SceneRefusal['input']) => SceneReply | undefined) | undefined
  /**
   * Keeps one call open until the test settles it: the scene's `loading` state is the real UI waiting on a real read. A
   * parked call is never answered and never refused, so the test proves what the view shows while it waits.
   */
  readonly park?: ((operation: string) => boolean) | undefined
}

/** Each kernel's refusal log, kept out of the instance so two checkouts' copies of the class stay structurally equal. */
const logs = new WeakMap<SceneKernel, Queue.Queue<SceneRefusal>>()

/**
 * What a scene's kernel answers with, and the calls it refused: a test asserts the refusal, a browser scene renders it.
 * `SceneKernel.make` builds one from a scene's fixtures.
 */
export class SceneKernel {
  /** The fake kernel a component's `KernelClient` layer takes. */
  readonly client: TransportClient
  /** Waits for the first refused call, then takes every call refused so far, in call order: a test that expects none reads `refusedCalls()`. */
  readonly refusals: Effect.Effect<ReadonlyArray<SceneRefusal>>

  private constructor(client: TransportClient, log: Queue.Queue<SceneRefusal>) {
    this.client = client
    logs.set(this, log)
    this.refusals = Effect.map(Queue.takeAll(log), found => [...found])
  }

  /** Every call the scene refused so far, read without effect: a test that settled a call reads what it left behind. */
  refusedCalls(): ReadonlyArray<SceneRefusal> {
    const log = logs.get(this)
    if (log === undefined) return []
    const found: Array<SceneRefusal> = []
    for (let next = Effect.runSync(Queue.poll(log)); Option.isSome(next); next = Effect.runSync(Queue.poll(log))) found.push(next.value)
    return found
  }

  /** The message a faked call ended with, whatever kind of failure it is: the UI's `describeError` reads the same text. */
  static textOf(error: { readonly message: string }): string {
    return error.message
  }

  /**
   * The fake kernel for one scene. Every answer goes through the operation's output Schema, so a fixture that drifted from
   * its contract fails the scene with the field path instead of rendering a shape the real one never sends.
   */
  static readonly make = Effect.fn('ui scenes kernel')(function* (input: SceneKernelInput) {
    const log = yield* Queue.unbounded<SceneRefusal>()

    // The logged input is what the UI sent, typed as the JSON a scene's fixtures hold.
    const logRefusal = (operation: string, callInput: SceneRefusal['input'], reason: string) =>
      Queue.offer(
        log,
        new SceneRefusal({
          scene: input.scene,
          operation,
          input: callInput,
          reason,
          hint: `Add { operation: '${operation}' } to the fixtures of scene ${input.scene}, with the output this state should show, or use the scene that answers it.`,
        }),
      )

    const resolve = (operation: string, callInput: SceneRefusal['input']): SceneReply | undefined =>
      input.fixtures.find(
        fixture => fixture.operation === operation && (fixture.input === undefined || JSON.stringify(fixture.input) === JSON.stringify(callInput)),
      )?.reply ?? input.call?.(operation, callInput)

    // A fixture's answer is the operation's own value; a refusal is what a client can see fail (never the plugin's error).
    const invoke = <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, callInput: I): Effect.Effect<O, E | InvokeError> => {
      if (input.park?.(operation.id) === true) return Effect.never
      // SAFETY: every operation input crosses the transport as JSON (the wire encodes it with its input Schema).
      const reply = resolve(operation.id, callInput as SceneRefusal['input'])
      if (reply === undefined) {
        const reason = `${operation.id} is not in this scene's fixtures`
        // SAFETY: every operation input crosses the transport as JSON (the wire encodes it with its input Schema), and
        // `SceneRefusal.input` only logs it: nothing reads it back as a domain type.
        return Effect.andThen(logRefusal(operation.id, callInput as SceneRefusal['input'], reason), Effect.fail(unanswered(operation.id, input.scene, reason)))
      }
      // The fixture is the whole answer: a failure fixture fails where the caller waits, as the server's own error would.
      if (!reply.ok) return Effect.fail(unanswered(operation.id, input.scene, reply.error))
      return Schema.decodeUnknownEffect(operation.output)(reply.output).pipe(
        Effect.mapError((error: Schema.SchemaError) => unanswered(operation.id, input.scene, `the fixture does not match its output: ${error.message}`)),
      )
    }

    const client: TransportClient = {
      participant: fixtureParticipant,
      invoke,
      invokeById: (operation, callInput) => {
        const reply = resolve(operation, callInput)
        if (reply === undefined) {
          const reason = `${operation} is not in this scene's fixtures`
          return Effect.andThen(logRefusal(operation, callInput, reason), Effect.fail(unanswered(operation, input.scene, reason)))
        }
        return reply.ok ? Effect.succeed(reply.output) : Effect.fail(unanswered(operation, input.scene, reply.error))
      },
      // A stream the scene answers sends its fixture, then what the fixture lists after it, and stays open as a live watch does.
      stream: (operation, streamInput) => {
        // SAFETY: as `invoke`: a stream's input crosses the transport as JSON.
        const reply = resolve(operation.id, streamInput as SceneRefusal['input'])
        if (reply === undefined) return emptyStream()
        if (!reply.ok) return Stream.fail(unanswered(operation.id, input.scene, reply.error))
        return Stream.concat(
          Stream.fromIterable([reply.output, ...(reply.followedBy ?? [])]).pipe(
            Stream.mapEffect(sent =>
              Schema.decodeUnknownEffect(operation.output)(sent).pipe(
                Effect.mapError((error: Schema.SchemaError) =>
                  unanswered(operation.id, input.scene, `the fixture does not match its output: ${error.message}`),
                ),
              ),
            ),
          ),
          Stream.never,
        )
      },
      generations: emptyStream(),
      // A shared panel follows its values only on a live connection, so a scene that answers its watch stands for a
      // connected page. Every other scene keeps no connection status, as before.
      status: input.fixtures.some(each => each.operation === sharedPanelWatch)
        ? Stream.concat(Stream.succeed('connected' as const), Stream.never)
        : emptyStream(),
      nextAttempt: emptyStream(),
      retryNow: Effect.void,
      // A still kernel: the protocol and the backlog are the connection's, so a scene reports nothing rather than a number.
      protocol: Effect.succeed(0),
      backlog: Effect.succeed({ streams: 0, queued: 0 }),
    }

    return new SceneKernel(client, log)
  })
}
