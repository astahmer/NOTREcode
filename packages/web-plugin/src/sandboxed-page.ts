import { Component, Mount } from '@effect/ui'
import { Effect, Option, Schema } from 'effect'

/**
 * The one document agent-made HTML is drawn in (a stored page's card, the Deliverables preview, a question's preview): an `iframe sandbox`
 * `srcdoc` on an opaque origin that cannot reach the page, the kernel or the user's cookies, and whose content policy
 * allows no network at all. The frame is its own document, so the page's `--notre-*` tokens are copied in as values,
 * with system colours standing in when the page cannot be read; under `:where(body)` the stored page's own CSS still wins.
 */

const themeFallbacks = {
  '--notre-color-bg': 'Canvas',
  '--notre-color-bg-raised': 'Canvas',
  '--notre-color-bg-muted': 'Canvas',
  '--notre-color-fg': 'CanvasText',
  '--notre-color-fg-muted': 'GrayText',
  '--notre-color-border': 'ButtonBorder',
  '--notre-color-border-strong': 'ButtonBorder',
  '--notre-color-accent': 'Highlight',
  '--notre-color-accent-subtle': 'Canvas',
  '--notre-color-success': 'CanvasText',
  '--notre-color-warning': 'CanvasText',
  '--notre-color-danger': 'CanvasText',
  '--notre-font-sans': 'system-ui, sans-serif',
  '--notre-font-mono': 'ui-monospace, monospace',
}

const policy = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:"

const themeStyle = (): string => {
  const root = globalThis.document?.documentElement
  const style = root === undefined ? undefined : globalThis.getComputedStyle(root)
  const declarations = Object.entries(themeFallbacks)
    .map(([name, fallback]) => `${name}: ${style?.getPropertyValue(name).trim() || fallback}`)
    .join(';')
  const scheme = root?.dataset['scheme'] ?? 'light dark'
  return (
    `<style>:root{${declarations}}html{color-scheme:${scheme}}` +
    `:where(body){margin:0;background:var(--notre-color-bg);color:var(--notre-color-fg);font:14px var(--notre-font-sans)}</style>`
  )
}

// The page's own height, each time it changes: the root box, not the viewport, so a short page lets its frame shrink.
const heightReporter =
  `<script>(()=>{const root=document.documentElement;const post=()=>parent.postMessage({type:'notre.frame-height',height:Math.ceil(root.getBoundingClientRect().height)},'*');` +
  `new ResizeObserver(post).observe(root);addEventListener('load',post)})()</script>`

/** A stored page as the sandboxed frame's `srcdoc`: the no-network policy, the page's theme, its height reporter, then the page. */
export const sandboxedPage = (source: string): string =>
  `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">${themeStyle()}${heightReporter}${source}`

const FrameHeight = Schema.Struct({ type: Schema.Literal('notre.frame-height'), height: Schema.Finite })
const decodeFrameHeight = Schema.decodeUnknownOption(FrameHeight)

/** The height a frame takes for what its page reported, kept between the frame's bounds; anything else changes nothing. */
export const fittedHeight = (input: { readonly data: unknown; readonly min: number; readonly max: number }): Option.Option<number> =>
  decodeFrameHeight(input.data).pipe(Option.map(message => Math.min(input.max, Math.max(input.min, message.height))))

/**
 * A sandboxed frame as tall as its page, between `min` and `max` pixels; past `max` the page scrolls inside it. Only the
 * frame's own window is listened to, and only for a height: the page can size its frame, nothing else. `label` is the
 * frame's accessible name, so two frames in one view are two mounts.
 */
export const FitFrame = Mount.make('FitFrame', { args: { label: Schema.String, min: Schema.Number, max: Schema.Number } }, (frame: HTMLIFrameElement, args) =>
  Effect.acquireRelease(
    Effect.sync(() => {
      const onMessage = (event: MessageEvent) => {
        if (event.source !== frame.contentWindow) return
        const height = fittedHeight({ data: event.data, min: args.min, max: args.max })
        if (Option.isSome(height)) frame.style.height = `${height.value}px`
      }
      globalThis.addEventListener('message', onMessage)
      return onMessage
    }),
    onMessage => Effect.sync(() => globalThis.removeEventListener('message', onMessage)),
  ).pipe(Effect.as(Component.noop)),
)
