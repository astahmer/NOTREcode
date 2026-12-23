import type { Page } from '@playwright/test'
import { Effect, Option, Schema } from 'effect'
import { click, openMenu } from './act.ts'
import type { Viewport } from './viewports.ts'

/**
 * `page.tools` and `page.call` answers as the server sends them: the kit reads the wire as any client does, so it needs no
 * dependency on the webmcp plugin. It leaves out the fields it never reads (the page target, the tool echo).
 */
const PageToolsReply = Schema.Struct({
  tools: Schema.Array(
    Schema.Struct({
      name: Schema.String,
      title: Schema.optionalKey(Schema.String),
      description: Schema.optionalKey(Schema.String),
      readOnly: Schema.Boolean,
      consequential: Schema.Boolean,
      inputSchema: Schema.optionalKey(Schema.Json),
    }),
  ),
})
const PageCallReply = Schema.Struct({ text: Schema.String, structuredContent: Schema.optionalKey(Schema.Json) })
const RefusalError = Schema.Struct({ error: Schema.Struct({ message: Schema.String }) })
const FlatRefusal = Schema.Struct({ message: Schema.String })
const decodeRefusalError = Schema.decodeUnknownOption(RefusalError)
const decodeFlatRefusal = Schema.decodeUnknownOption(FlatRefusal)

/** The server's own refusal message, for a reply the client would otherwise fail to decode. */
const refusalMessage = (body: Schema.Json): string => {
  const nested = decodeRefusalError(body)
  if (Option.isSome(nested)) return nested.value.error.message
  const flat = decodeFlatRefusal(body)
  return Option.isSome(flat) ? flat.value.message : JSON.stringify(body)
}

/** Node's own, for the test's requests: a page drawn in this process has its window's `fetch`, which logs a refusal as the page's error. */
const send = globalThis.fetch

/** A caller of one origin: one `POST /invoke/<operation>` per call, the input as its JSON body. */
export const callerAt = (options: { readonly origin: string; readonly token: string }) => (operation: string, input: Schema.Json) =>
  Effect.promise(async () => {
    const response = await send(`${options.origin}/invoke/${operation}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(input),
    })
    return { ok: response.ok, body: Schema.decodeUnknownSync(Schema.Json)(await response.json()) }
  })

/** The dev session's own caller: the origin and token its server injected as page metadata. */
export const pageCaller = (page: Page) =>
  Effect.promise(async () => {
    const meta = (name: string) => page.locator(`meta[name="${name}"]`).getAttribute('content')
    const ws = await meta('notrecode-ws')
    const token = await meta('notrecode-token')
    if (ws === null || token === null) throw new Error('Dev session is not authenticated')
    return callerAt({ origin: ws.replace(/^ws/u, 'http'), token })
  })

const pairPage = Effect.fn('page pair')(function* (page: Page, viewport: Viewport) {
  yield* openMenu(page, viewport)
  // The menu's row puts the phone's menu away as it pairs, as every rail-foot command does.
  yield* click(page, 'button', 'Pair WebMCP')
  return yield* Effect.promise(() => page.locator('#webmcp-pairing-id').innerText())
})

/** `page.tools` / `page.call` on one pairing, through `request`; a refused call answers `isError` with the server's body. */
export const pairingTools = (request: ReturnType<typeof callerAt>, pairing: string) => {
  const list = request('page.tools', { pairing }).pipe(
    Effect.flatMap(reply =>
      reply.ok ? Effect.sync(() => Schema.decodeUnknownSync(PageToolsReply)(reply.body).tools) : Effect.die(new Error(refusalMessage(reply.body))),
    ),
  )
  const call = (tool: string, input: Schema.Json = {}) =>
    request('page.call', { pairing, tool, input }).pipe(
      Effect.map(reply => {
        if (!reply.ok) return { isError: true, content: [{ text: JSON.stringify(reply.body) }], structuredContent: undefined }
        const output = Schema.decodeUnknownSync(PageCallReply)(reply.body)
        return { isError: false, content: [{ text: output.text }], structuredContent: output.structuredContent }
      }),
    )
  return { pairing, call, list, request }
}

const pairedWith = Effect.fn('page paired tools')(function* (page: Page, viewport: Viewport, caller: Effect.Effect<ReturnType<typeof callerAt>>) {
  const request = yield* caller

  return pairingTools(request, yield* pairPage(page, viewport))
})

export const pairedTools = (page: Page, viewport: Viewport) => pairedWith(page, viewport, pageCaller(page))

/**
 * What a person sees once a plugin generation swap withdrew the tab's pairing: the strip lets the id go and says to pair
 * again. The rail's Pair WebMCP always shows (a9d546fb5), so pairing again waits on this, not on the button.
 */
export const pairingWithdrawn = (page: Page) =>
  Effect.promise(async () => {
    await page.getByText('Tab pairing ended with the plugin reload. Pair again to reconnect.').waitFor()
    await page.locator('#webmcp-pairing-id').waitFor({ state: 'detached' })
  })

/**
 * A tab on the served UI, paired with a caller that holds that origin and a token of its own: a served page injects no
 * `notrecode-ws`/`notrecode-token` meta, so the pairing id comes from the page's strip while the calls go over the origin.
 */
export const servedPairedTools = (page: Page, viewport: Viewport, server: { readonly url: string; readonly token: string }) =>
  pairedWith(page, viewport, Effect.succeed(callerAt({ origin: server.url, token: server.token })))
