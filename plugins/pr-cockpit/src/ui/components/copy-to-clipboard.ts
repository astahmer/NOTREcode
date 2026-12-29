import { Effect, Schema } from 'effect'

export class ClipboardUnavailable extends Schema.TaggedError<ClipboardUnavailable, { readonly brand: unique symbol }>()('ClipboardUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const copyThroughSelection = (text: string): boolean => {
  const area = document.createElement('textarea')
  area.value = text
  area.setAttribute('readonly', '')
  area.style.position = 'fixed'
  area.style.opacity = '0'
  document.body.append(area)
  area.select()
  // The only copy a page without a secure context has: deprecated, still supported by every browser.
  const copied = document.execCommand('copy')
  area.remove()
  return copied
}

const selectionCopy = (text: string) =>
  Effect.flatMap(
    Effect.sync(() => copyThroughSelection(text)),
    copied =>
      copied
        ? Effect.void
        : Effect.fail(
            new ClipboardUnavailable({
              message: 'Clipboard unavailable here: select the link and copy it by hand.',
              hint: 'Allow clipboard access for this page in the browser, then retry.',
            }),
          ),
  )

export const copyTextToClipboard = (text: string): Effect.Effect<void, ClipboardUnavailable> =>
  Effect.suspend(() => {
    // `navigator.clipboard` is missing outside a secure context, though the DOM types say it is always there.
    if (!('clipboard' in navigator)) {
      return selectionCopy(text)
    }
    const { clipboard } = navigator
    return Effect.tryPromise({ try: () => clipboard.writeText(text), catch: cause => String(cause) }).pipe(Effect.catch(() => selectionCopy(text)))
  })
