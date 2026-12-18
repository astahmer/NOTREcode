import { css } from '@notrecode/design/css'
import { Effect } from 'effect'
import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { copyText } from './clipboard.ts'
import { classes, truncate } from './design.ts'
import { iconMasks } from './icons.ts'

/**
 * A shell command as Claude Code, Codex and t3code draw one: mono, one line where space is short (its chained commands
 * on that line, their joiners dimmed), and whole on demand, one chained command per line with its joiner leading, beside
 * a copy button that hands over the exact command.
 */

type Joiner = '' | ';' | '|' | '||' | '&&' | '\n'

interface CommandPart {
  readonly joiner: Joiner
  readonly text: string
}

const joinerAt = (command: string, index: number): Exclude<Joiner, ''> | undefined => {
  const pair = command.slice(index, index + 2)
  if (pair === '&&' || pair === '||') return pair
  const char = command[index]
  if (char === ';' || char === '|' || char === '\n') return char
  return undefined
}

/**
 * The command split on its top-level `;`, `|`, `||`, `&&` and line breaks: never inside quotes, `$(…)`, backticks or a
 * backslash escape, and nothing after a heredoc (`<<`), whose body is text, not commands.
 */
const parts = (command: string): ReadonlyArray<CommandPart> => {
  const found: Array<CommandPart> = []
  let joiner: Joiner = ''
  let start = 0
  let quote: '"' | "'" | '`' | undefined
  let depth = 0
  const push = (end: number) => {
    const text = command.slice(start, end).trim()
    if (text !== '') found.push({ joiner: found.length === 0 ? '' : joiner, text })
  }
  for (let index = 0; index < command.length; index += 1) {
    const char = command[index]
    if (char === '\\') {
      index += 1
      continue
    }
    if (quote !== undefined) {
      if (char === quote) quote = undefined
      continue
    }
    if (char === '"' || char === "'" || char === '`') {
      quote = char
      continue
    }
    if (command.startsWith('$(', index)) {
      depth += 1
      index += 1
      continue
    }
    if (char === ')' && depth > 0) {
      depth -= 1
      continue
    }
    if (depth > 0) continue
    if (command.startsWith('<<', index)) break
    const next = joinerAt(command, index)
    if (next === undefined) continue
    push(index)
    // A line break after `&&` or `|` continues the chain the operator opened.
    if (next !== '\n' || command.slice(start, index).trim() !== '') joiner = next
    start = index + next.length
    index += next.length - 1
  }
  push(command.length)
  return found
}

const styles = {
  inline: css.class({ fontFamily: 'mono', fontSize: 'xs', minWidth: 0 }),
  joiner: css.class({ color: 'fg-subtle', paddingInline: 0.5 }),
  block: css.class({ display: 'flex', alignItems: 'flex-start', gap: 1, minWidth: 0 }),
  details: css.class({ flex: 1, minWidth: 0 }),
  summary: css.class({ display: 'flex', minWidth: 0, cursor: 'pointer', color: 'fg-muted', fontSize: 'xs' }),
  lines: css.class({ margin: 0, marginTop: 1, fontFamily: 'mono', fontSize: 'xs', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
  line: css.class({ display: 'block', '&[data-joined]': { marginLeft: 2 } }),
  copy: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '24px',
    height: '24px',
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
  }),
}

/**
 * Every command's copy button, answered by one listener on the document: the views redraw on every tick of a running
 * turn, so a handler bound to one button would leave with the render that drew it.
 */
let copying = false
const listenForCopies = (document: Document) => {
  if (copying) return
  copying = true
  document.addEventListener('click', event => {
    const clicked = event.target
    if (!(clicked instanceof Element)) return
    const button = clicked.closest('[data-copy-command]')
    if (!(button instanceof HTMLElement)) return
    event.stopPropagation()
    Effect.runFork(
      copyText(button.dataset['copyCommand'] ?? '').pipe(
        Effect.tap(copied => Effect.sync(() => button.setAttribute('data-tip', copied ? 'Copied' : 'Select the command and copy it by hand'))),
      ),
    )
  })
}

/** The command on one line, its chained commands' joiners dimmed and a line break read as `↵`; safe inside a button. */
const inline = <M>(h: Html.H<M>, command: string) =>
  h.span
    .class(classes(styles.inline, truncate))
    .attr('data-part', 'command-line')
    .children(
      ...parts(command).flatMap(part => [
        ...(part.joiner === ''
          ? []
          : [
              h.span
                .class(styles.joiner)
                .attr('data-joiner', part.joiner)
                .children(part.joiner === '\n' ? '↵' : part.joiner),
            ]),
        part.text.split('\n')[0] ?? '',
      ]),
    )

/** The copy button: its command rides on the button, so the delegated listener copies what the page shows now. */
const copyButton = <M>(h: Html.H<M>, command: string) => {
  if (globalThis.document !== undefined) listenForCopies(globalThis.document)
  return h.button
    .attr('type', 'button')
    .class(styles.copy)
    .attr('data-copy-command', command)
    .attr('aria-label', 'Copy command')
    .attr('data-tip', 'Copy command')
    .children(h.span.class(iconMasks.copy).attr('aria-hidden', 'true'))
}

/**
 * The command folded to its headline (`details`, so it opens without a message of its own) and, open, one chained
 * command per line with its joiner leading; the copy button beside it, never inside the fold's summary.
 */
const block = <M>(h: Html.H<M>, input: { readonly command: string; readonly description?: string }): View.Children<M>[number] => {
  const description = input.description?.trim() ?? ''
  return h.div
    .class(styles.block)
    .attr('data-part', 'command')
    .children(
      h.details.class(styles.details).children(
        h.summary.class(styles.summary).children(description === '' ? inline(h, input.command) : h.span.class(truncate).children(description)),
        h.pre
          .class(styles.lines)
          .attr('data-part', 'command-lines')
          .children(
            ...parts(input.command).map(part =>
              h.code
                .class(styles.line)
                .attr('data-joined', part.joiner === '' || part.joiner === '\n' ? undefined : '')
                .children(part.joiner === '' || part.joiner === '\n' ? part.text : `${part.joiner} ${part.text}`),
            ),
          ),
      ),
      copyButton(h, input.command),
    )
}

export const CommandLines = { parts, inline, block, copyButton } as const
