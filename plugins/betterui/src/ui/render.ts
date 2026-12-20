import type { View } from '@effect/ui'
import { isComponent, text } from '../lang/coerce.ts'
import type { Value } from '../lang/types.ts'
import { rendererOf } from './registry.ts'
import type { Drawn, RenderContext } from './render-types.ts'

/**
 * Draws an evaluated value through the catalog. A component draws through its renderer with a context whose `path`
 * names it; a list draws each item; text and numbers draw as text; maps, actions and bindings draw nothing. A renderer
 * that throws is left out (upstream: "unknown or broken parts are simply left out"), so one bad argument never blanks
 * the card.
 */

type Host<M> = Omit<RenderContext<M>, 'render' | 'path'>

const flatten = <M>(drawn: Drawn<M>): ReadonlyArray<View.Content<M> | string> =>
  drawn === null ? [] : Array.isArray(drawn) ? (drawn as ReadonlyArray<View.Content<M> | string>) : [drawn as View.Content<M> | string]

export const renderValue = <M>(host: Host<M>, value: Value | undefined, path: string): ReadonlyArray<View.Content<M> | string> => {
  if (value === undefined || value === null) return []
  if (Array.isArray(value)) return value.flatMap((item, index) => renderValue(host, item as Value, `${path}/${String(index)}`))
  if (typeof value === 'string' || typeof value === 'number') return [text(value)]
  if (!isComponent(value)) return []
  const renderer = rendererOf(value.name)
  if (renderer === null) return []
  const ctx: RenderContext<M> = { ...host, path, render: (child, key) => renderValue(host, child, `${path}/${key}`) }
  try {
    return flatten(renderer(ctx, value.args))
  } catch {
    return []
  }
}
