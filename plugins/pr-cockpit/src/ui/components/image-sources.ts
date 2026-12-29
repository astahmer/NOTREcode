import { Schema } from 'effect'

export const PageScheme = Schema.Literals(['light', 'dark'])
export type PageScheme = typeof PageScheme.Type

export const ImageSource = Schema.Struct({ scheme: Schema.NullOr(PageScheme), address: Schema.String })
export type ImageSource = typeof ImageSource.Type

const SCHEME_QUERY = /^\s*\(\s*prefers-color-scheme\s*:\s*(?<scheme>light|dark)\s*\)\s*$/iu

// oxlint-disable-next-line antislop/no-export-bag -- the image source helpers: markdown and pull request image components plus the image source tests share scheme checks, srcset, image addresses and scheme dependency rules
export const schemeOfMedia = (media: string | undefined): PageScheme | 'any' | 'unsupported' => {
  if (media === undefined || media.trim() === '') {
    return 'any'
  }
  const scheme = SCHEME_QUERY.exec(media)?.groups?.['scheme']?.toLowerCase()
  return scheme === 'light' || scheme === 'dark' ? scheme : 'unsupported'
}

export const firstAddressOfSrcset = (srcset: string): string => srcset.trim().split(/\s/u)[0]?.replace(/,$/u, '') ?? ''

export const imageAddressIn = (scheme: PageScheme, image: { readonly sources: ReadonlyArray<ImageSource>; readonly address: string }): string =>
  image.sources.find(source => source.scheme === null || source.scheme === scheme)?.address ?? image.address

export const dependsOnScheme = (image: { readonly sources: ReadonlyArray<ImageSource>; readonly address: string }): boolean =>
  imageAddressIn('light', image) !== imageAddressIn('dark', image)
