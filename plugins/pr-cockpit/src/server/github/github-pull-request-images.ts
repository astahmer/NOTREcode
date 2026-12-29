import { Schema } from 'effect'

export const GITHUB_DESCRIPTION_HTML_QUERY = `query PrCockpitDescriptionHtml($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id bodyHTML } }
}`

export const GITHUB_REMARK_HTML_QUERY = `query PrCockpitRemarkHtml($owner: String!, $name: String!, $number: Int!, $subjectId: ID!) {
  repository(owner: $owner, name: $name) { pullRequest(number: $number) { id } }
  node(id: $subjectId) {
    ... on IssueComment { bodyHTML ofComment: pullRequest { id } }
    ... on PullRequestReviewComment { bodyHTML ofThreadComment: pullRequest { id } }
    ... on PullRequestReview { bodyHTML ofReview: pullRequest { id } }
  }
}`

const PullRequestOfRemark = Schema.optionalKey(Schema.NullOr(Schema.Struct({ id: Schema.String })))

export const GitHubRenderedTextData = Schema.Struct({
  repository: Schema.NullOr(Schema.Struct({ pullRequest: Schema.NullOr(Schema.Struct({ id: Schema.String, bodyHTML: Schema.optionalKey(Schema.String) })) })),
  node: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        bodyHTML: Schema.optionalKey(Schema.String),
        ofComment: PullRequestOfRemark,
        ofThreadComment: PullRequestOfRemark,
        ofReview: PullRequestOfRemark,
      }),
    ),
  ),
})

// oxlint-disable-next-line antislop/no-export-bag -- the GitHub rendered image seam: the GitHub strategy and pull request image tests share the description and remark queries, rendered text data, HTML parsing and image extraction helpers
export const remarkHtmlOf = (data: typeof GitHubRenderedTextData.Type, pullRequestId: string): string | null => {
  const node = data.node ?? null
  const of = node?.ofComment ?? node?.ofThreadComment ?? node?.ofReview ?? null
  return of?.id === pullRequestId ? (node?.bodyHTML ?? null) : null
}

export interface GitHubRenderedImage {
  readonly address: string
  readonly written: string | null
}

const NAMED_ENTITIES = new Map<string, string>([
  ['amp', '&'],
  ['lt', '<'],
  ['gt', '>'],
  ['quot', '"'],
  ['apos', "'"],
])

const decodeEntities = (text: string): string =>
  text.replaceAll(
    /&(?:#x(?<hex>[\da-f]{1,6})|#(?<decimal>\d{1,7})|(?<named>amp|lt|gt|quot|apos));/giu,
    (entity, hex?: string, decimal?: string, named?: string) => {
      if (named !== undefined) {
        return NAMED_ENTITIES.get(named.toLowerCase()) ?? entity
      }
      const point = hex === undefined ? Number(decimal) : Number.parseInt(hex, 16)
      return point <= 0x10_ff_ff ? String.fromCodePoint(point) : entity
    },
  )

const COMMENT_OR_TAG = /<!--[\s\S]*?-->|<(?<tag>[a-z][^\s/>]*)(?<attributes>(?:[^"'>]|"[^"]*"|'[^']*')*)>/giu
const ATTRIBUTE = /(?<name>[^\s"'<>/=]+)(?:\s*=\s*(?:"(?<double>[^"]*)"|'(?<single>[^']*)'|(?<bare>[^\s"'>]+)))?/gu

const attributesOf = (source: string): ReadonlyMap<string, string> => {
  const attributes = new Map<string, string>()
  for (const { groups } of source.matchAll(ATTRIBUTE)) {
    const name = groups?.['name']?.toLowerCase() ?? ''
    // As in a browser, the first of two attributes of one name counts.
    if (!attributes.has(name)) {
      attributes.set(name, decodeEntities(groups?.['double'] ?? groups?.['single'] ?? groups?.['bare'] ?? ''))
    }
  }
  return attributes
}

export const gitHubRenderedImagesOf = (html: string): ReadonlyArray<GitHubRenderedImage> =>
  [...html.matchAll(COMMENT_OR_TAG)].flatMap(({ groups }) => {
    const tag = groups?.['tag']?.toLowerCase()
    if (tag !== 'img' && tag !== 'source') {
      return []
    }
    const attributes = attributesOf(groups?.['attributes'] ?? '')
    const address = tag === 'img' ? attributes.get('src') : attributes.get('srcset')?.trim().split(/\s/u)[0]
    return address === undefined || address === '' ? [] : [{ address, written: attributes.get('data-canonical-src') ?? null }]
  })

const normalized = (address: string): string => URL.parse(address)?.href ?? address

const UUID = /[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}/iu
const ATTACHMENT_PATH = /^\/(?:user-attachments\/assets|[^/]+\/[^/]+\/assets\/\d+)\/(?<uuid>[\da-f-]{36})$/iu

const attachmentIdOf = (address: string): string | null => {
  const url = URL.parse(address)
  const uuid = url?.hostname === 'github.com' ? ATTACHMENT_PATH.exec(url.pathname)?.groups?.['uuid'] : undefined
  return uuid !== undefined && UUID.test(uuid) ? uuid.toLowerCase() : null
}

const escapedMarkdownDestination = (address: string): string =>
  address
    .replaceAll('\\', String.raw`\\`)
    .replaceAll('&', String.raw`\&`)
    .replaceAll('<', String.raw`\<`)
    .replaceAll('>', String.raw`\>`)
    .replaceAll(/\p{Cc}/gu, character => encodeURIComponent(character))

export const gitHubUnsentImageMarkdown = (address: string): string => `![](<${escapedMarkdownDestination(address)}>)`

export const gitHubImageAddressOf = (images: ReadonlyArray<GitHubRenderedImage>, written: string): string | null => {
  const sought = normalized(written)
  const attachment = attachmentIdOf(written)
  const found =
    images.find(image => image.written !== null && normalized(image.written) === sought) ??
    images.find(image => normalized(image.address) === sought) ??
    (attachment === null ? undefined : images.find(image => URL.parse(image.address)?.pathname.toLowerCase().includes(attachment)))
  return found?.address ?? null
}
