import { css } from '@notrecode/design/css'
import type { Tone } from './highlight.ts'

/**
 * The page's colour for each highlighter tone. Kept apart from `highlight.ts` so the highlighter's worker, which imports
 * that module, never loads the stylesheet runtime (in the dev server it pulls the page client into the worker).
 *
 * GitHub's code palette, read from the page's tokens: keywords in the danger ink (GitHub's red), strings in the accent
 * ink (its navy), functions violet, constants azure, parameters amber, comments and punctuation muted.
 */
export const toneClasses = {
  keyword: css.class({ color: 'danger-ink' }),
  string: css.class({ color: 'accent-ink' }),
  comment: css.class({ color: 'fg-subtle' }),
  constant: css.class({ color: 'agent-1' }),
  function: css.class({ color: 'agent-4' }),
  parameter: css.class({ color: 'warning-ink' }),
  punctuation: css.class({ color: 'fg-muted' }),
  link: css.class({ color: 'accent-ink', textDecoration: 'underline' }),
} satisfies Readonly<Record<Tone, string>>
