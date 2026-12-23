import type { Html } from '@effect/ui/html'
import type { Schema } from 'effect'

/** Where a link or a clickable row opens its target: here, in a new background tab, or in a split beside. */
export type LinkIntent = 'current' | 'newTab' | 'split'

export interface LinkModifiers {
  readonly shift?: boolean | undefined
  readonly ctrl?: boolean | undefined
  readonly meta?: boolean | undefined
  readonly alt?: boolean | undefined
  readonly button?: number | undefined
}

export interface LinkCommandTarget {
  readonly command: string
  readonly input: Readonly<Record<string, Schema.Json>>
}

export interface LinkBindingOptions<Msg> {
  readonly activate: (intent: LinkIntent) => Msg | undefined
  /** A native button keeps its own role and keyboard activation; anything else becomes a keyboard-reachable link. */
  readonly as?: 'link' | 'button' | undefined
  readonly tabIndex?: number | undefined
  readonly disabled?: boolean | undefined
  /**
   * What a primary mouse or pen press starts, for a link that also drags (a launcher tile sends
   * `IslandEvents.PressedSource`). Effect UI hands a press only to the innermost element with a handler, and the link
   * has one for the middle button, so nothing around the link hears its press.
   */
  readonly press?: ((pointer: Html.PointerPayload) => Msg | undefined) | undefined
}

/**
 * The web app's one activation vocabulary, shared by every clickable row, card and link: a plain click or Enter/Space
 * opens in place, Cmd/Ctrl+click, middle-click or Cmd/Ctrl+Enter opens in a new background tab, and Shift+click or
 * Shift+Enter opens in a split beside the current tab. Every view and plugin UI binds its links through this module so
 * the same modifiers mean the same thing on the whole surface.
 */
export class Link {
  /** The intent a pointer gesture asks for, or `undefined` when the gesture is not an activation (Alt, right button). */
  static readonly intent = (input: LinkModifiers): LinkIntent | undefined => {
    if (input.button !== undefined && input.button !== 0) return input.button === 1 ? 'newTab' : undefined
    if (input.alt === true) return undefined
    if (input.meta === true || input.ctrl === true) return input.shift === true ? 'split' : 'newTab'
    if (input.shift === true) return 'split'
    return 'current'
  }

  /** The intent a keyboard activation asks for: Enter or Space, with the same modifiers as a pointer click. */
  static readonly keyIntent = (input: Pick<Html.KeyPayload, 'key' | 'shift' | 'ctrl' | 'meta' | 'alt' | 'composing' | 'repeat'>): LinkIntent | undefined => {
    if (input.composing || input.repeat || input.alt) return undefined
    if (input.key !== 'Enter' && input.key !== ' ') return undefined
    if (input.meta === true || input.ctrl === true) return input.shift === true ? 'split' : 'newTab'
    if (input.shift === true) return 'split'
    return 'current'
  }

  /**
   * Rewrites a page command for an activation intent: `thread.open` and `panel.open` open a background tab with
   * Cmd/Ctrl or middle click and a split beside with Shift; every other command runs unchanged.
   */
  static readonly command = (target: LinkCommandTarget, intent: LinkIntent): LinkCommandTarget => {
    const input = { ...target.input }
    if (intent === 'current') return { command: target.command, input }
    const name =
      target.command === 'page.thread.open' || target.command === 'thread.open'
        ? 'thread.open'
        : target.command === 'page.panel.open' || target.command === 'panel.open'
          ? 'panel.open'
          : target.command
    if (name === 'thread.open')
      return intent === 'newTab'
        ? { command: target.command, input: { ...input, newTab: true, background: true } }
        : { command: target.command, input: { ...input, newTab: false, beside: true } }
    if (name === 'panel.open')
      return intent === 'newTab'
        ? { command: target.command, input: { ...input, background: true } }
        : { command: target.command, input: { ...input, beside: true } }
    return { command: target.command, input }
  }

  /**
   * Binds a built element as a link: click, middle-click and keyboard activation all resolve to one `activate(intent)`.
   * A `link` gains `role="link"` and a roving tabindex (pass `tabIndex: -1` for rows a list manages); a `button` keeps
   * its native semantics and only adds the modifier shortcuts. The handler returns `undefined` for gestures it ignores,
   * so Effect UI leaves the browser's default alone for those.
   */
  static readonly on = <Msg, R, E extends Html.Events, Node, Tag extends string>(
    element: Html.Element<Msg, R, E, Node, Tag>,
    options: LinkBindingOptions<Msg>,
  ): Html.Element<Msg, R, E, Node, Tag> => {
    const as = options.as ?? 'link'
    const disabled = options.disabled === true
    const activate = (intent: LinkIntent | undefined): Msg | undefined => (disabled || intent === undefined ? undefined : options.activate(intent))
    const bound =
      as === 'link'
        ? element
            .attr('role', 'link')
            .attr('tabindex', disabled ? '-1' : String(options.tabIndex ?? 0))
            .on('keydown', (payload: Html.KeyPayload) => activate(Link.keyIntent(payload)), { preventDefault: true })
        : element.on(
            'keydown',
            (payload: Html.KeyPayload) =>
              payload.key === 'Enter' && (payload.meta || payload.ctrl || payload.shift) ? activate(Link.keyIntent(payload)) : undefined,
            { preventDefault: true },
          )
    const pressed = (payload: Html.PointerPayload): Msg | undefined => {
      if (disabled) return undefined
      if (payload.button === 1) return options.activate('newTab')
      return payload.button === 0 && (payload.pointerType === 'mouse' || payload.pointerType === 'pen') ? options.press?.(payload) : undefined
    }
    return bound.on('click', (payload: Html.PointerPayload) => activate(Link.intent(payload))).on('pointerdown', pressed, { preventDefault: true })
  }
}
