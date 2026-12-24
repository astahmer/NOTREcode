import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Schema, Stream } from 'effect'
import { InvalidTrigger, type MissedPolicy, type SourceEvent, type SourceFailed, triggersCheck, triggersSource, triggersSources } from './contracts.ts'
import type { Json } from './template.ts'

export interface SourceContext {
  readonly triggerId: string
  /** Where the previous run of this source stopped (the last handled event's `cursor`), or null on first start. */
  readonly cursor: Json | null
  readonly createdAt: number
  /** What a repeating time source does with the instants it missed. */
  readonly onMissed?: MissedPolicy | undefined
  /** Whether the trigger waits for one event only: a wait whose target is gone ends, a standing watch goes on. */
  readonly once: boolean
  /** How long a wait may see nothing move, or fail to look, before what it waits for counts as gone (`quietLimitMillis`). */
  readonly quietMillis: number
}

/** A trigger younger than this may be armed ahead of its target: a run not started yet, a bookmark not queued yet. */
const headStart = 3_600_000

/** What a source says once nothing can fire its trigger any more; `why` completes "it ended: …". */
const endedEvent = (why: string): SourceEvent => ({ key: null, subject: null, summary: why, data: null, ended: true })

export class SourceEnd {
  static readonly quietDefault = 86_400_000
  static readonly event = endedEvent
  static readonly mayBeAhead = (input: { readonly createdAt: number; readonly now: number }) => input.now - input.createdAt < headStart
}

interface SourceDescription {
  /** One line a human reads in `triggers.list` (`every 30 minutes`, `PR astahmer/notrecode#12`). */
  readonly summary: string
  /** One-shot sources disable their trigger after the first fire unless the trigger says otherwise. */
  readonly once?: boolean
  /** Operation ids the source observes (the `operation` source); the triggers plugin taps them only while some trigger needs it. */
  readonly operations?: ReadonlyArray<string>
}

interface SourceDefinition<C> {
  readonly type: string
  readonly description: string
  readonly config: Schema.Codec<C, unknown>
  /**
   * The shape of the `data` every event of this source carries. `triggers.create` checks each `{{event.data…}}`
   * template path against it and a fire fails on a path its event lacks, so a typo is refused with the paths that do
   * exist instead of silently rendering empty. Omit it only for a payload nothing can enumerate.
   */
  readonly eventData?: Schema.Constraint
  readonly describe: (config: C) => SourceDescription
  /** A problem the Schema cannot express (exactly one of two fields, a bad regular expression), as a message. */
  readonly validate?: (config: C) => string | null
  readonly events: (config: C, context: SourceContext) => Stream.Stream<SourceEvent, SourceFailed, Kernel>
}

const decodeJsonText = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

/** A JSON Schema document as plain JSON: the round trip drops what `toJsonSchemaDocument` attaches but JSON cannot carry. */
const configDocument = (schema: Schema.Constraint): Json => {
  try {
    return decodeJsonText(JSON.stringify(Schema.toJsonSchemaDocument(schema)))
  } catch {
    return null
  }
}

/**
 * Registers a trigger source type: an `impl` of the internal `triggers.source` subscription and `triggers.check` query
 * matched on `type`, plus its entry in `triggers.sources`. Put the result in a plugin's setup; two plugins registering
 * one type is an `ImplConflict`, like run kinds.
 */
export const triggerSource = <C>(definition: SourceDefinition<C>): ReadonlyArray<Contribution> => {
  const decode = Schema.decodeUnknownEffect(definition.config)
  const invalid = (error: Schema.SchemaError) =>
    new InvalidTrigger({
      message: `invalid ${definition.type} source config: ${error.message}`,
      hint: `Read the config Schema of ${definition.type} with triggers.sources, then fix source.config.`,
    })
  return [
    contribute(triggersSource).impl({
      name: definition.type,
      match: { keys: [definition.type] },
      run: input =>
        Stream.unwrap(
          Effect.map(Effect.mapError(decode(input.config), invalid), config =>
            definition.events(config, {
              triggerId: input.triggerId,
              cursor: input.cursor,
              createdAt: input.createdAt,
              onMissed: input.onMissed,
              once: input.once ?? false,
              quietMillis: input.quietMillis ?? SourceEnd.quietDefault,
            }),
          ),
        ),
    }),
    contribute(triggersCheck).impl({
      name: definition.type,
      match: { keys: [definition.type] },
      run: input =>
        Effect.gen(function* () {
          const config = yield* Effect.mapError(decode(input.config), invalid)
          const problem = definition.validate?.(config) ?? null
          if (problem !== null)
            return yield* new InvalidTrigger({
              message: `invalid ${definition.type} source config: ${problem}`,
              hint: `Fix source.config; triggers.sources lists what ${definition.type} accepts.`,
            })

          const described = definition.describe(config)
          return {
            summary: described.summary,
            once: described.once ?? false,
            operations: described.operations ?? [],
            eventData: definition.eventData === undefined ? null : configDocument(definition.eventData),
          }
        }),
    }),
    contribute(triggersSources).finalize({
      name: definition.type,
      map: sources => Effect.succeed([...sources, { type: definition.type, description: definition.description, config: configDocument(definition.config) }]),
    }),
  ]
}
