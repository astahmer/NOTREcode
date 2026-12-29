import { Component, Mount } from '@effect/ui'
import { Effect, Schema } from 'effect'

interface ScreenshotSaveArgs {
  readonly bytes: Uint8Array
  readonly fileName: string
}

const saveScreenshotToBrowser = (input: ScreenshotSaveArgs, documentOverride?: Document): boolean => {
  const doc = documentOverride ?? globalThis.document
  if (doc === undefined) {
    return false
  }
  const url = URL.createObjectURL(new Blob([new Uint8Array(input.bytes)], { type: 'image/png' }))
  const anchor = doc.createElement('a')
  anchor.href = url
  anchor.download = input.fileName
  anchor.style.display = 'none'
  doc.body.append(anchor)
  anchor.click()
  anchor.remove()
  globalThis.setTimeout(() => URL.revokeObjectURL(url), 60_000)
  return true
}

export const SaveScreenshot = Mount.make('SaveScreenshot', { args: { bytes: Schema.Uint8Array, fileName: Schema.String } }, (_node, args) =>
  Effect.sync(() => {
    saveScreenshotToBrowser(args)
    return Component.noop
  }),
)
