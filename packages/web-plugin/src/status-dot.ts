import { css } from '@notrecode/design/css'

const base = {
  display: 'inline-block',
  flex: 'none',
  width: '8px',
  height: '8px',
  borderRadius: 'round',
  borderWidth: '1.5px',
  borderStyle: 'solid',
} as const

/**
 * The status dot (Tailscale's machine list, Linear's status column): the one place status colour shows in a row. Only
 * `live` moves; `unknown` is hollow, so a state nobody read never passes for idle. The row's words sit beside it or in
 * its `data-tip`; the dot itself is `aria-hidden`.
 */
export const statusDot = {
  neutral: css.class(base, { backgroundColor: 'fg-subtle', borderColor: 'fg-subtle' }),
  accent: css.class(base, { backgroundColor: 'accent', borderColor: 'accent' }),
  success: css.class(base, { backgroundColor: 'success', borderColor: 'success' }),
  warning: css.class(base, { backgroundColor: 'warning', borderColor: 'warning' }),
  danger: css.class(base, { backgroundColor: 'danger', borderColor: 'danger' }),
  live: css.class(base, { backgroundColor: 'accent', borderColor: 'accent', animation: 'pulse 1.4s ease-in-out infinite' }),
  unknown: css.class(base, { backgroundColor: 'transparent', borderColor: 'fg-subtle' }),
}
