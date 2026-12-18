import type { View } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { InlineRefs } from './inline-refs.ts'
import { linkStyle, linkTarget } from './markdown-blocks.ts'

/** `label` as a link that opens `url` in a new browser tab, or `null` when `url` is no http(s) address. */
export const externalLink = <Msg>(h: Html.H<Msg>, url: string, label: View.Children<Msg>): View.Children<Msg>[number] | null => {
  const target = linkTarget(url)
  if (target._tag !== 'External') return null
  return h.a
    .attr('href', target.href)
    .attr('target', '_blank')
    .attr('rel', 'noopener')
    .class(linkStyle)
    .children(...label)
}

/**
 * Plain text with every http(s) address in it clickable: a command's output, a log, a comment. Nothing else is read as
 * markup, and the text stays exactly as written, so a copy and a selection read the same.
 */
export const linkNodes = <Msg>(h: Html.H<Msg>, text: string): View.Children<Msg> =>
  text
    .split(InlineRefs.url)
    // `split` puts the captured addresses at the odd indexes.
    .flatMap<View.Children<Msg>[number]>((part, index) => (part === '' ? [] : [(index % 2 === 1 ? externalLink(h, part, [part]) : null) ?? part]))
