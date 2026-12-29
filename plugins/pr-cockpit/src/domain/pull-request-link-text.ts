import { Option, Schema } from 'effect'
import { ForgeHost } from './forge-repository.ts'
import { PullRequestNumber } from './pull-request.ts'

export type PullRequestLinkText =
  | { readonly _tag: 'Url'; readonly url: string; readonly host: ForgeHost }
  | { readonly _tag: 'Number'; readonly number: PullRequestNumber }
  | { readonly _tag: 'Invalid'; readonly message: string }

const BARE_NUMBER = /^#?\s*(?<digits>\d{1,9})$/u
const WEB_ADDRESS = /^https?:\/\//iu

const decodePullRequestNumber = Schema.decodeUnknownOption(PullRequestNumber)
const decodeForgeHost = Schema.decodeUnknownOption(ForgeHost)

const neither: PullRequestLinkText = { _tag: 'Invalid', message: 'Paste a pull request’s web address, or its number such as #42.' }

const parseWebAddress = (text: string): Option.Option<URL> => (URL.canParse(text) ? Option.some(new URL(text)) : Option.none())

export const parsePullRequestLinkText = (text: string): PullRequestLinkText => {
  const trimmed = text.trim()
  if (trimmed === '') {
    return { _tag: 'Invalid', message: 'Paste a pull request’s web address, or type its number such as #42.' }
  }
  const digits = BARE_NUMBER.exec(trimmed)?.groups?.digits
  if (digits !== undefined) {
    return Option.match(decodePullRequestNumber(Number(digits)), {
      onNone: (): PullRequestLinkText => ({ _tag: 'Invalid', message: 'A pull request number starts at 1.' }),
      onSome: number => ({ _tag: 'Number', number }),
    })
  }
  if (!WEB_ADDRESS.test(trimmed)) {
    return neither
  }
  return Option.match(
    Option.flatMap(parseWebAddress(trimmed), url => Option.map(decodeForgeHost(url.hostname.toLowerCase()), host => ({ url, host }))),
    {
      onNone: () => neither,
      onSome: ({ url, host }): PullRequestLinkText => ({ _tag: 'Url', url: url.href, host }),
    },
  )
}
