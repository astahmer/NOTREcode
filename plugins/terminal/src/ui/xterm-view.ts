import { openLink } from '@notrecode/web-plugin/open-link'
import { FitAddon } from '@xterm/addon-fit'
import { WebLinksAddon } from '@xterm/addon-web-links'
import { Terminal } from '@xterm/xterm'
import '@xterm/xterm/css/xterm.css'
import { excerptOf, type TerminalExcerpt } from './excerpt.ts'

/**
 * The terminal emulator, xterm.js (MIT, what DSH's and VS Code's terminals draw with): its own chunk, fetched only when a
 * terminal panel mounts, so the page's entry never carries it. Colours and font come from the panel's computed style,
 * so the theme tokens reach the screen.
 */
export interface AttachedTerminal {
  readonly write: (text: string) => void
  readonly focus: () => void
  readonly excerpt: () => TerminalExcerpt | undefined
  readonly size: () => { readonly cols: number; readonly rows: number }
  readonly dispose: () => void
}

export const attach = (
  node: HTMLElement,
  handlers: {
    readonly onData: (data: string) => void
    readonly onResize: (size: { readonly cols: number; readonly rows: number }) => void
    readonly onSelection: (excerpt: TerminalExcerpt | undefined) => void
    /** ⌘⇧E / Ctrl+Shift+E, DSH's Add selection to chat. */
    readonly onSendSelection: () => void
  },
): AttachedTerminal => {
  const style = getComputedStyle(node)
  const terminal = new Terminal({
    cursorBlink: true,
    fontFamily: style.getPropertyValue('--font-mono').trim() || 'ui-monospace, SFMono-Regular, Menlo, monospace',
    fontSize: 12.5,
    scrollback: 5_000,
    allowProposedApi: false,
    theme: { background: style.backgroundColor, foreground: style.color, cursor: style.color, selectionBackground: 'rgba(127, 127, 127, 0.35)' },
  })
  const fit = new FitAddon()
  terminal.loadAddon(fit)
  // An http(s) address the shell printed opens in a new tab on a click; dragging over one to select it does not.
  terminal.loadAddon(
    new WebLinksAddon((_event, url) => {
      if (!terminal.hasSelection()) openLink(url)
    }),
  )
  terminal.open(node)
  terminal.attachCustomKeyEventHandler(event => {
    const send = event.type === 'keydown' && event.shiftKey && (event.metaKey || event.ctrlKey) && event.code === 'KeyE'
    if (send) handlers.onSendSelection()
    return !send
  })
  const subscriptions = [
    terminal.onData(handlers.onData),
    terminal.onResize(size => handlers.onResize({ cols: size.cols, rows: size.rows })),
    terminal.onSelectionChange(() => handlers.onSelection(excerptOf(terminal))),
  ]
  // Fit on every size change of the panel (a dock drag, a phone rotation); the first fit gives the shell its size.
  const observer = new ResizeObserver(() => {
    if (node.clientWidth > 0 && node.clientHeight > 0) fit.fit()
  })
  observer.observe(node)
  if (node.clientWidth > 0 && node.clientHeight > 0) fit.fit()
  return {
    write: text => terminal.write(text),
    focus: () => terminal.focus(),
    excerpt: () => excerptOf(terminal),
    size: () => ({ cols: terminal.cols, rows: terminal.rows }),
    dispose: () => {
      observer.disconnect()
      for (const subscription of subscriptions) subscription.dispose()
      terminal.dispose()
    },
  }
}
