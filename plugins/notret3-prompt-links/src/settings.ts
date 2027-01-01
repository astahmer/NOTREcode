import { Schema } from 'effect'

/** Characters a prompt link carries by default (t3code's 8,000). */
export const defaultMaxPromptLength = 8_000

/** The plugin configuration (`plugins.builtin.notret3-prompt-links.config`). */
export const PromptLinksOptions = Schema.Struct({
  maxPromptLength: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))).annotate({
    title: 'Longest prompt',
    description:
      'How many characters a prompt link may carry (default 8,000). A longer prompt is refused with a hint to shorten it, by both opening and building a link.',
    default: defaultMaxPromptLength,
  }),
})
export type PromptLinksOptions = typeof PromptLinksOptions.Type
