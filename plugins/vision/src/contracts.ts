import { defineOperation } from '@notrecode/kernel/operation'
import { ModelError, ModelId } from '@notrecode/models/contracts'
import { Schema } from 'effect'

/**
 * `vision.look`: a model that cannot read images (DeepSeek V4 Pro, a coder model, a text-only CLI runtime) asks one
 * that can for a description of an image, or an answer to a question about it. The default implementation
 * (`vision/model`) runs the configured `vision.model`, else the cheapest available model with vision; a plugin replaces it
 * (a local captioner, OCR) with an `impl` that overrides that name.
 */

/** No model that reads images can answer on this installation. */
export class VisionUnavailable extends Schema.TaggedError<VisionUnavailable>()('VisionUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The image could not be read: not found, not an image, too large, or a path the caller may not read. */
export class VisionImageUnreadable extends Schema.TaggedError<VisionImageUnreadable>()('VisionImageUnreadable', {
  image: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const VisionAnswer = Schema.Struct({
  /** The description, or the answer to `question`. */
  text: Schema.String,
  /** The model that looked (`provider/model`), so every answer names who saw the image. */
  model: Schema.String,
  /** The image as stored: its artifact id (`sha256:<hex>`) and type. */
  image: Schema.Struct({ id: Schema.String, mediaType: Schema.String }),
  /** True when the same image, question and model were answered before: nothing was spent. */
  cached: Schema.Boolean,
  /** What this call spent, in micro-dollars; 0 on a cache hit. */
  costMicros: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type VisionAnswer = typeof VisionAnswer.Type

export const visionLook = defineOperation({
  id: 'vision.look',
  kind: 'query',
  description:
    'Look at an image for a model that cannot read images: a model with vision (`vision.model`, else the cheapest available one) describes it — regions, every visible text verbatim, layout, spacing, states, anything broken — or answers `question` about it. Use it when an image, a screenshot or an attachment was not shown to you. Answers are cached per image, question and model; the call spends a few cents at most and its cost is counted in usage.',
  input: Schema.Struct({
    image: Schema.NonEmptyString.annotate({
      description:
        'The image: an artifact id or `artifact:` URI (as an attachment notification or `notre artifacts list` names it), or a file path on the server (agents: inside the workspace).',
    }),
    question: Schema.optionalKey(Schema.String).annotate({
      description: 'What to find out about the image. Omitted: a full description a text-only reviewer can judge the image from.',
    }),
    model: Schema.optionalKey(ModelId).annotate({
      description: 'The model that looks; defaults to `vision.model`, else the cheapest available model with vision.',
    }),
  }),
  output: VisionAnswer,
  error: Schema.Union([VisionUnavailable, VisionImageUnreadable, ModelError]),
})

export const operations = [visionLook] as const
