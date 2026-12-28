import { Option, Schema } from 'effect'

/**
 * The shapes the plan route sends, decoded once at the boundary from the text of one body or event. Each decode reads one
 * field or one group of fields: a field of the wrong type reads as absent and no other field is lost. Extra fields never
 * make a decode fail. Callers take the decoded values only; nothing here echoes a body or a decode error.
 */

/** Text that is JSON, as a value. `None` when the text is not JSON at all. */
export const jsonOf = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/** The model list of `GET /v1/models`; fails when the text is not JSON or the list has no readable shape. */
export const decodeModelList = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      models: Schema.Array(
        Schema.Struct({
          slug: Schema.String,
          display_name: Schema.optionalKey(Schema.String),
          visibility: Schema.String,
        }),
      ),
    }),
  ),
)

/** The fields of a failed response body this app reads, each on its own. The text beside them is not read. */
export interface FailureBody {
  readonly code?: string | undefined
  readonly param?: string | undefined
}

const codeAt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ code: Schema.optionalKey(Schema.String) }) })))
const paramAt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ error: Schema.Struct({ param: Schema.optionalKey(Schema.String) }) })))
const eventCodeAt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ code: Schema.optionalKey(Schema.String) })))
const eventParamAt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ param: Schema.optionalKey(Schema.String) })))
const responseCodeAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ response: Schema.Struct({ error: Schema.Struct({ code: Schema.optionalKey(Schema.String) }) }) })),
)
const responseParamAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ response: Schema.Struct({ error: Schema.Struct({ param: Schema.optionalKey(Schema.String) }) }) })),
)
const eventTypeAt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ type: Schema.optionalKey(Schema.String) })))
const deltaAt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ delta: Schema.optionalKey(Schema.String) })))
const outputItemTypeAt = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ item: Schema.Struct({ type: Schema.optionalKey(Schema.String) }) })))
const functionCallAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ item: Schema.Struct({ call_id: Schema.String, name: Schema.String, arguments: Schema.String }) })),
)
const incompleteReasonAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ response: Schema.Struct({ incomplete_details: Schema.Struct({ reason: Schema.optionalKey(Schema.String) }) }) })),
)
const inputTotalAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ response: Schema.Struct({ usage: Schema.Struct({ input_tokens: Schema.optionalKey(Schema.Number) }) }) })),
)
const inputCachedAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      response: Schema.Struct({
        usage: Schema.Struct({ input_tokens_details: Schema.Struct({ cached_tokens: Schema.optionalKey(Schema.Number) }) }),
      }),
    }),
  ),
)
const outputTotalAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ response: Schema.Struct({ usage: Schema.Struct({ output_tokens: Schema.optionalKey(Schema.Number) }) }) })),
)
const outputReasoningAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      response: Schema.Struct({
        usage: Schema.Struct({ output_tokens_details: Schema.Struct({ reasoning_tokens: Schema.optionalKey(Schema.Number) }) }),
      }),
    }),
  ),
)

const pick = <A, B>(decoded: Option.Option<A>, field: (value: A) => B | undefined): B | undefined => Option.getOrUndefined(Option.map(decoded, field))

/** The text readers of the plan route: one decode per field group, each reading a text as far as its shape goes. */
export class PlanWire {
  /** The failure fields of a failed response body (`{ "error": { "code", "param" } }`). */
  static failureBodyOf(text: string): FailureBody {
    return {
      code: pick(codeAt(text), body => body.error.code),
      param: pick(paramAt(text), body => body.error.param),
    }
  }

  /**
   * The failure fields of a `response.failed` or `error` event: its own `error`, else the response's `error`, else the fields
   * the event itself carries.
   */
  static failedEventBodyOf(text: string): FailureBody {
    return {
      code:
        pick(codeAt(text), body => body.error.code) ??
        pick(responseCodeAt(text), body => body.response.error.code) ??
        pick(eventCodeAt(text), body => body.code),
      param:
        pick(paramAt(text), body => body.error.param) ??
        pick(responseParamAt(text), body => body.response.error.param) ??
        pick(eventParamAt(text), body => body.param),
    }
  }

  /** The `type` of an event; `undefined` when the event has none (it is ignored). */
  static eventTypeOf(text: string): string | undefined {
    return pick(eventTypeAt(text), event => event.type)
  }

  /** The text of a text or refusal delta, or `undefined` when the delta is missing or not text (the event is skipped). */
  static deltaOf(text: string): string | undefined {
    return pick(deltaAt(text), event => event.delta)
  }

  /** The `type` of the item an `response.output_item.done` event carries; `undefined` when it has none. */
  static outputItemTypeOf(text: string): string | undefined {
    return pick(outputItemTypeAt(text), event => event.item.type)
  }

  /** A function call item with its id, name and arguments text; `None` when one of the three is missing or not text. */
  static functionCallOf(text: string) {
    return Option.map(functionCallAt(text), event => event.item)
  }

  /** The four counts of a `response.completed` usage, each read on its own; a count the route does not send is `undefined`. */
  static usageOf(text: string) {
    return {
      inputTotal: pick(inputTotalAt(text), event => event.response.usage.input_tokens),
      inputCached: pick(inputCachedAt(text), event => event.response.usage.input_tokens_details.cached_tokens),
      outputTotal: pick(outputTotalAt(text), event => event.response.usage.output_tokens),
      outputReasoning: pick(outputReasoningAt(text), event => event.response.usage.output_tokens_details.reasoning_tokens),
    }
  }

  /** The reason an incomplete answer names, as the route wrote it; `undefined` when it names none. */
  static incompleteReasonOf(text: string): string | undefined {
    return pick(incompleteReasonAt(text), event => event.response.incomplete_details.reason)
  }
}
