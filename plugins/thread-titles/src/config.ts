import { PickedRoute } from '@notrecode/models/picker-contracts'
import { settingKindKey } from '@notrecode/runtime-contracts/settings'
import { Schema } from 'effect'

export const defaultMaxOutputTokens = 200

const TitleModel = PickedRoute.annotate({
  [settingKindKey]: 'title-model',
  description:
    'The model that writes thread titles, with its account and reasoning effort. Generate title needs one; Automatic below says when new threads use it.',
})

const AutomaticTitles = Schema.Union([
  Schema.Literal('model').annotate({ title: 'When a title model is chosen' }),
  Schema.Literal('always').annotate({ title: 'Always' }),
  Schema.Literal('asked').annotate({ title: 'Only when asked' }),
])

/** `plugins.builtin.thread-titles.config`; every field is optional. */
export const ThreadTitlesConfig = Schema.Struct({
  model: Schema.optionalKey(TitleModel).annotate({
    description:
      'The model that writes thread titles, with its account and reasoning effort. Generate title needs one; Automatic below says when new threads use it.',
  }),
  automatic: Schema.optionalKey(AutomaticTitles).annotate({
    description:
      'When new threads are named automatically after their first answer. When a title model is chosen (default): only while a title model is set. Always: the cheapest available model when none is chosen, else the answering agent names the thread. Only when asked: titles only when a person asks.',
    default: 'model',
  }),
  /** Output tokens one title may spend. Default 200: a title is a line, the rest is room for a model that thinks first. */
  maxOutputTokens: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 16, maximum: 4_000 }))).annotate({
    description: 'Output tokens one title may spend (16–4000). Default 200.',
    default: defaultMaxOutputTokens,
  }),
})
export type ThreadTitlesConfig = typeof ThreadTitlesConfig.Type

export const titlesAutomatically = (config: ThreadTitlesConfig): boolean =>
  config.automatic === 'always' || (config.automatic !== 'asked' && config.model !== undefined)
