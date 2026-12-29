import '../../support/no-network.ts'
import { fromMarkdown } from 'mdast-util-from-markdown'
import { gfmFromMarkdown } from 'mdast-util-gfm'
import { gfm } from 'micromark-extension-gfm'
import { describe, expect, it } from '@effect/vitest'
import { Effect } from 'effect'
import { TestClock } from 'effect/testing'
import type { PullRequestImageText, PullRequestImageUnavailableReason } from '../../../src/domain/pull-request-image.ts'
import { PullRequestImageRefusal } from '../../../src/domain/pull-request-image.ts'
import { makePng } from '../../support/image-fixtures.ts'
import { makePullRequestTarget } from '../../support/pull-request-fixtures.ts'
import { makeReplayingGitHubPort } from '../../support/replaying-github-port.ts'
import type { MarkdownReplay, ReplayedGraphqlCall } from '../../support/replaying-github-port.ts'
import { GitHubRequestFailed } from '../../../src/server/github/github-port.ts'
import { readPullRequestImage } from '../../../src/server/pull-requests/pull-request-image.ts'
import { makeForgeRegistry } from '../../../src/server/forge/forge-registry.ts'
import type { DownloadGitHubImage } from '../../../src/server/github/github-image-download.ts'
import { makeGitHubImageDownload } from '../../../src/server/github/github-image-download.ts'
import { gitHubImageAddressOf, gitHubRenderedImagesOf, gitHubUnsentImageMarkdown } from '../../../src/server/github/github-pull-request-images.ts'
import { makeGitHubStrategy } from '../../../src/server/github/github-strategy.ts'

const PNG = makePng(24, 16)
const UUID = '0f1e2d3c-4b5a-6978-8796-a5b4c3d2e1f0'
const ATTACHMENT = `https://github.com/user-attachments/assets/${UUID}`
const signed = (jwt: string) => `https://private-user-images.githubusercontent.com/1/2-${UUID}.png?jwt=${jwt}`
const target = makePullRequestTarget(7)
const description: PullRequestImageText = { _tag: 'Description' }
const unsent: PullRequestImageText = { _tag: 'Unsent' }
const remark = (id: string): PullRequestImageText => ({ _tag: 'Remark', id })

const camo = (hex: string) => `https://camo.githubusercontent.com/${hex}/${hex}`
const camoImage = (hex: string, written: string) => `<img src="${camo(hex)}" alt="" data-canonical-src="${written}" style="max-width: 100%;">`
const crossTextHtml = ({ operationName }: ReplayedGraphqlCall) => ({
  html:
    operationName === 'PrCockpitDescriptionHtml' ? camoImage('d1', 'https://example.com/description.png') : camoImage('c1', 'https://example.com/comment.png'),
})

const makeGitHub = (options: {
  readonly htmlOf?: (call: ReplayedGraphqlCall, nth: number) => { readonly html: string; readonly pullRequestId?: string } | null
  readonly respond?: (url: string) => Response
  readonly answerMarkdown?: (request: { readonly text: string; readonly mode: 'gfm'; readonly context: string }) => MarkdownReplay
}) =>
  Effect.gen(function* () {
    let reads = 0
    const urls: Array<string> = []
    const replay = makeReplayingGitHubPort({
      viewer: 'ada',
      answer: call => {
        reads += 1
        const text = options.htmlOf?.(call, reads) ?? null
        return {
          _tag: 'Answer',
          data:
            call.operationName === 'PrCockpitDescriptionHtml'
              ? { repository: { pullRequest: { id: 'PR_7', bodyHTML: text?.html ?? '' } } }
              : {
                  repository: { pullRequest: { id: 'PR_7' } },
                  node: text === null ? null : { bodyHTML: text.html, ofComment: { id: text.pullRequestId ?? 'PR_7' } },
                },
        }
      },
      ...(options.answerMarkdown === undefined ? null : { answerMarkdown: options.answerMarkdown }),
    })
    const download = yield* makeGitHubImageDownload({
      fetch: async input => {
        urls.push(String(input))
        return await Promise.resolve(options.respond?.(String(input)) ?? new Response(PNG))
      },
    })
    const registry = makeForgeRegistry([yield* makeGitHubStrategy(replay.port, download)])

    return {
      image: (text: PullRequestImageText, address: string) => readPullRequestImage(registry, { pullRequest: target, text, address }),
      calls: replay.graphqlCalls,
      markdownCalls: replay.markdownCalls,
      urls,
    }
  })

const found = { _tag: 'Found', mediaType: 'image/png', bytes: PNG }
const unavailable = (reason: PullRequestImageUnavailableReason) => ({ _tag: 'Unavailable', reason })

describe('gitHubRenderedImagesOf', () => {
  it('reads the images and the sources of a picture, whatever the order of their attributes', () => {
    const html = [
      '<p><a href="https://example.com"><picture>',
      `<source media="(prefers-color-scheme: dark)" srcset="${camo('d1')}" data-canonical-src="https://example.com/dark.svg?a=1&amp;b=2">`,
      `<img data-canonical-src='https://example.com/light.svg' alt="a > b" src=${camo('e1')} />`,
      '</picture></a></p>',
    ].join('\n')
    expect(gitHubRenderedImagesOf(html)).toEqual([
      { address: camo('d1'), written: 'https://example.com/dark.svg?a=1&b=2' },
      { address: camo('e1'), written: 'https://example.com/light.svg' },
    ])
  })

  it('takes no image out of a comment, an attribute or a text', () => {
    const image = camoImage('a1', 'https://example.com/a.png')
    const inAttribute = image.replaceAll('"', '&quot;')
    expect(gitHubRenderedImagesOf(`<!-- ${image} --><a title="<img src='${camo('a1')}'>">x</a><b title="${inAttribute}"></b>&lt;img src="x"&gt;`)).toEqual([])
  })
})

describe('gitHubImageAddressOf', () => {
  it('finds an image by the address written, by its own, or by its attachment', () => {
    const raw = 'https://raw.githubusercontent.com/octo-org/octo-repo/main/a.png'
    const images = [
      { address: camo('a1'), written: 'https://example.com/a b.png' },
      { address: raw, written: null },
      { address: signed('x'), written: null },
    ]
    expect(gitHubImageAddressOf(images, 'https://example.com/a%20b.png')).toBe(camo('a1'))
    expect(gitHubImageAddressOf(images, raw)).toBe(raw)
    expect(gitHubImageAddressOf(images, ATTACHMENT)).toBe(signed('x'))
    expect(gitHubImageAddressOf(images, `https://github.com/octo-org/octo-repo/assets/1/${UUID}`)).toBe(signed('x'))
    expect(gitHubImageAddressOf(images, `https://example.com/user-attachments/assets/${UUID}`)).toBeNull()
    expect(gitHubImageAddressOf(images, 'https://example.com/other.png')).toBeNull()
  })
})

type MarkdownNode = ReturnType<typeof fromMarkdown> | ReturnType<typeof fromMarkdown>['children'][number]

const imageUrlInTree = (node: MarkdownNode): string | null => {
  if (node.type === 'image') {
    return node.url
  }
  if ('children' in node) {
    for (const child of node.children) {
      const found = imageUrlInTree(child)
      if (found !== null) {
        return found
      }
    }
  }
  return null
}

const imageUrlIn = (markdown: string): string => {
  const tree = fromMarkdown(markdown, { extensions: [gfm()], mdastExtensions: [gfmFromMarkdown()] })
  const found = imageUrlInTree(tree)
  if (found === null) {
    throw new Error(`no image in ${markdown}`)
  }
  return found
}

const htmlAttribute = (value: string): string => value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

describe('gitHubUnsentImageMarkdown', () => {
  it('writes only the image address, escaped so it cannot become other Markdown', () => {
    expect(gitHubUnsentImageMarkdown('https://example.com/a (1).png')).toBe('![](<https://example.com/a (1).png>)')
    expect(gitHubUnsentImageMarkdown('https://example.com/a.png)\n\n# hi')).toBe('![](<https://example.com/a.png)%0A%0A# hi>)')
    expect(gitHubUnsentImageMarkdown('https://example.com/a<>.png')).toBe(String.raw`![](<https://example.com/a\<\>.png>)`)
    expect(gitHubUnsentImageMarkdown(String.raw`https://example.com/a\b.png`)).toBe(String.raw`![](<https://example.com/a\\b.png>)`)
    expect(gitHubUnsentImageMarkdown('https://example.com/a&b.png')).toBe(String.raw`![](<https://example.com/a\&b.png>)`)
    expect(gitHubUnsentImageMarkdown('https://example.com/a&amp;b.png')).toBe(String.raw`![](<https://example.com/a\&amp;b.png>)`)
    expect(gitHubUnsentImageMarkdown('https://example.com/a&#41;b.png')).toBe(String.raw`![](<https://example.com/a\&#41;b.png>)`)
    expect(gitHubUnsentImageMarkdown('https://example.com/a\tb.png')).toBe('![](<https://example.com/a%09b.png>)')
    expect(gitHubUnsentImageMarkdown('https://example.com/a\rb.png')).toBe('![](<https://example.com/a%0Db.png>)')
    expect(gitHubUnsentImageMarkdown('https://example.com/a\u0001b.png')).toBe('![](<https://example.com/a%01b.png>)')
  })

  it('round trips &, &amp;, &#41; and a tab through GitHub Markdown decoding and rendered HTML', () => {
    const camoUrl = 'https://camo.githubusercontent.com/u1'
    const cases: ReadonlyArray<readonly [string, string]> = [
      ['https://example.com/a&b.png', 'https://example.com/a&b.png'],
      ['https://example.com/a&amp;b.png', 'https://example.com/a&amp;b.png'],
      ['https://example.com/a&#41;b.png', 'https://example.com/a&#41;b.png'],
      ['https://example.com/a\tb.png', 'https://example.com/a%09b.png'],
    ]
    for (const [address, decodedExpected] of cases) {
      const decoded = imageUrlIn(gitHubUnsentImageMarkdown(address))
      expect(decoded, address).toBe(decodedExpected)
      const images = gitHubRenderedImagesOf(`<img src="${camoUrl}" alt="" data-canonical-src="${htmlAttribute(decoded)}">`)
      expect(gitHubImageAddressOf(images, decoded), address).toBe(camoUrl)
      if (decoded === address) {
        expect(gitHubImageAddressOf(images, address), address).toBe(camoUrl)
      }
    }
  })
})

describe('GitHub pull request images', () => {
  it.effect('downloads an image of the description or of a comment from where GitHub loads it', () =>
    Effect.gen(function* () {
      const gitHub = yield* makeGitHub({
        htmlOf: ({ operationName }) => ({ html: camoImage(operationName === 'PrCockpitDescriptionHtml' ? 'd1' : 'c1', 'https://example.com/a.png') }),
      })
      expect(yield* gitHub.image(description, 'https://example.com/a.png')).toEqual(found)
      expect(yield* gitHub.image(remark('IC_1'), 'https://example.com/a.png')).toEqual(found)
      expect(gitHub.urls).toEqual([camo('d1'), camo('c1')])
      expect(gitHub.calls().map(({ variables }) => variables['subjectId'])).toEqual([undefined, 'IC_1'])
    }),
  )

  it.effect('downloads nothing for an image the text does not show', () =>
    Effect.gen(function* () {
      const gitHub = yield* makeGitHub({ htmlOf: () => ({ html: camoImage('a1', 'https://example.com/a.png') }) })
      expect(yield* gitHub.image(description, 'https://example.com/b.png')).toEqual(unavailable('missing'))
      expect(yield* gitHub.image(description, 'http://127.0.0.1:7340/')).toEqual(unavailable('missing'))
      expect(gitHub.urls).toEqual([])
      expect(gitHub.calls()).toHaveLength(1)
    }),
  )

  it.effect('downloads nothing for an address missing from the description', () =>
    Effect.gen(function* () {
      const gitHub = yield* makeGitHub({ htmlOf: () => ({ html: camoImage('a1', 'https://example.com/a.png') }) })
      const answer = yield* gitHub.image(description, camo('b1'))
      expect(gitHub.urls).toEqual([])
      expect(answer).toEqual(unavailable('missing'))
    }),
  )

  it.effect('downloads nothing for an address missing from the named comment', () =>
    Effect.gen(function* () {
      const gitHub = yield* makeGitHub({ htmlOf: () => ({ html: camoImage('a1', 'https://example.com/a.png') }) })
      const answer = yield* gitHub.image(remark('IC_1'), camo('b1'))
      expect(gitHub.calls().map(({ variables }) => variables['subjectId'])).toEqual(['IC_1'])
      expect(gitHub.urls).toEqual([])
      expect(answer).toEqual(unavailable('missing'))
    }),
  )

  it.effect('downloads nothing for an address shown in another text than the named one', () =>
    Effect.gen(function* () {
      const descriptionNamed = yield* makeGitHub({ htmlOf: crossTextHtml })
      const fromDescription = yield* descriptionNamed.image(description, camo('c1'))
      expect(descriptionNamed.urls).toEqual([])
      expect(fromDescription).toEqual(unavailable('missing'))

      const commentNamed = yield* makeGitHub({ htmlOf: crossTextHtml })
      const fromComment = yield* commentNamed.image(remark('IC_1'), camo('d1'))
      expect(commentNamed.urls).toEqual([])
      expect(fromComment).toEqual(unavailable('missing'))
    }),
  )

  it.effect('downloads nothing for a text of another pull request, or for none', () =>
    Effect.gen(function* () {
      const other = yield* makeGitHub({ htmlOf: () => ({ html: camoImage('a1', 'https://example.com/a.png'), pullRequestId: 'PR_8' }) })
      expect(yield* other.image(remark('IC_8'), 'https://example.com/a.png')).toEqual(unavailable('missing'))
      expect(other.urls).toEqual([])

      const none = yield* makeGitHub({ htmlOf: () => null })
      expect(yield* none.image(remark('IC_9'), 'https://example.com/a.png')).toEqual(unavailable('missing'))
      expect(none.urls).toEqual([])
    }),
  )

  it.effect('downloads nothing from a server outside the list, even one the text names', () =>
    Effect.gen(function* () {
      const local = 'http://127.0.0.1:7340/a.png'
      const gitHub = yield* makeGitHub({ htmlOf: () => ({ html: `<img src="${local}">` }) })
      expect(yield* gitHub.image(description, local)).toEqual(unavailable('address'))
      expect(gitHub.urls).toEqual([])
    }),
  )

  it.effect('reads a text once for all its images', () =>
    Effect.gen(function* () {
      const names = Array.from({ length: 12 }, (_, index) => `https://example.com/${index}.png`)
      const gitHub = yield* makeGitHub({ htmlOf: () => ({ html: names.map((name, index) => camoImage(`a${index}`, name)).join('') }) })
      const answers = yield* Effect.forEach(names, name => gitHub.image(remark('IC_1'), name), { concurrency: 'unbounded' })
      expect(answers).toEqual(names.map(() => found))
      expect(gitHub.calls()).toHaveLength(1)
    }),
  )

  it.effect('reads the text again, once, when its signed addresses have run out', () =>
    Effect.gen(function* () {
      const gitHub = yield* makeGitHub({
        htmlOf: (_call, nth) => ({ html: `<img src="${signed(`read${nth}`)}">` }),
        respond: url => (url === signed('read1') ? new Response(null, { status: 404 }) : new Response(PNG)),
      })
      expect(yield* Effect.all([gitHub.image(description, ATTACHMENT), gitHub.image(description, ATTACHMENT)], { concurrency: 'unbounded' })).toEqual([
        found,
        found,
      ])
      expect(gitHub.calls()).toHaveLength(2)
      expect(gitHub.urls).toEqual([signed('read1'), signed('read1'), signed('read2'), signed('read2')])
    }),
  )

  it.effect('tells the image is unavailable, without its address, when the new one is refused too', () =>
    Effect.gen(function* () {
      const gitHub = yield* makeGitHub({
        htmlOf: (_call, nth) => ({ html: `<img src="${signed(`read${nth}`)}">` }),
        respond: () => new Response(null, { status: 404 }),
      })
      const answer = yield* gitHub.image(description, ATTACHMENT)
      expect(answer).toEqual(unavailable('status'))
      expect(JSON.stringify(answer)).not.toMatch(/private-user-images|404/u)
      expect(gitHub.calls()).toHaveLength(2)
      expect(gitHub.urls).toHaveLength(2)
    }),
  )

  it.effect('passes only the reason an image is unavailable, without its status', () =>
    Effect.gen(function* () {
      for (const reason of PullRequestImageRefusal.literals) {
        const replay = makeReplayingGitHubPort({
          viewer: 'ada',
          answer: () => ({ _tag: 'Answer', data: { repository: { pullRequest: { id: 'PR_7', bodyHTML: camoImage('a1', 'https://example.com/a.png') } } } }),
        })
        const download: DownloadGitHubImage = () => Effect.succeed({ _tag: 'Refused', reason, status: 404 })
        const strategy = yield* makeGitHubStrategy(replay.port, download)
        const answer = yield* readPullRequestImage(makeForgeRegistry([strategy]), {
          pullRequest: target,
          text: description,
          address: 'https://example.com/a.png',
        })
        expect(answer).toEqual(unavailable(reason))
        expect(JSON.stringify(answer)).not.toContain('404')
      }
    }),
  )

  it.effect('keeps the addresses for less time than their signature, and reads again for an image added since', () =>
    Effect.gen(function* () {
      const gitHub = yield* makeGitHub({
        htmlOf: (_call, nth) => ({ html: nth === 1 ? '' : `<img src="${signed(`read${nth}`)}">` }),
      })
      expect(yield* gitHub.image(description, ATTACHMENT)).toEqual(unavailable('missing'))
      yield* TestClock.adjust('6 seconds')
      expect(yield* gitHub.image(description, ATTACHMENT)).toEqual(found)
      expect(yield* gitHub.image(description, ATTACHMENT)).toEqual(found)
      expect(gitHub.calls()).toHaveLength(2)

      yield* TestClock.adjust('121 seconds')
      expect(yield* gitHub.image(description, ATTACHMENT)).toEqual(found)
      expect(gitHub.urls.at(-1)).toBe(signed('read3'))
    }),
  )

  it.effect('has no image without a downloader', () =>
    Effect.gen(function* () {
      const replay = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: () => ({ _tag: 'Answer', data: { repository: { pullRequest: { id: 'PR_7', bodyHTML: camoImage('a1', 'https://example.com/a.png') } } } }),
      })
      const strategy = yield* makeGitHubStrategy(replay.port)
      const image = yield* strategy.pullRequestImage(target, { text: description, address: 'https://example.com/a.png' })
      expect(image).toEqual(unavailable('network'))
    }),
  )

  it.effect('puts nothing GitHub rendered in a failure', () =>
    Effect.gen(function* () {
      const replay = makeReplayingGitHubPort({
        viewer: 'ada',
        answer: () => ({ _tag: 'Answer', data: { repository: { pullRequest: { id: 7, bodyHTML: `<img src="${signed('secret')}">` } } } }),
      })
      const answer = yield* readPullRequestImage(makeForgeRegistry([yield* makeGitHubStrategy(replay.port)]), {
        pullRequest: target,
        text: description,
        address: ATTACHMENT,
      })
      expect(answer._tag).toBe('ForgeRequestFailed')
      expect(JSON.stringify(answer)).not.toMatch(/secret|private-user-images/u)
    }),
  )

  it.effect('renders only the image address of an unsent text, once per address, with its parentheses and spaces escaped', () =>
    Effect.gen(function* () {
      const address = 'https://example.com/a (1).png'
      const gitHub = yield* makeGitHub({
        answerMarkdown: ({ text }) =>
          text === gitHubUnsentImageMarkdown(address)
            ? { _tag: 'Answer', html: `<p>${camoImage('u1', address)}</p>` }
            : { _tag: 'Answer', html: '<p>Other</p>' },
      })
      expect(yield* gitHub.image(unsent, address)).toEqual(found)
      expect(yield* gitHub.image(unsent, address)).toEqual(found)
      expect(gitHub.markdownCalls()).toEqual([{ text: '![](<https://example.com/a (1).png>)', mode: 'gfm', context: 'octo-org/octo-repo' }])
      expect(gitHub.calls()).toEqual([])
      expect(gitHub.urls).toEqual([camo('u1'), camo('u1')])
    }),
  )

  it.effect('shows an unsent image as missing when the markdown does not show it, when it cannot be downloaded, or when GitHub refuses', () =>
    Effect.gen(function* () {
      const address = 'https://example.com/a.png'
      const missing = yield* makeGitHub({ answerMarkdown: () => ({ _tag: 'Answer', html: '<p>No image</p>' }) })
      expect(yield* missing.image(unsent, address)).toEqual(unavailable('missing'))
      expect(missing.urls).toEqual([])

      const refused = yield* makeGitHub({
        answerMarkdown: () => ({ _tag: 'Answer', html: camoImage('u1', address) }),
        respond: () => new Response(null, { status: 404 }),
      })
      expect(yield* refused.image(unsent, address)).toEqual(unavailable('status'))

      const failing = yield* makeGitHub({
        answerMarkdown: () => ({
          _tag: 'Failure',
          error: new GitHubRequestFailed({ host: target.host, status: 502, message: 'answered 502' }),
        }),
      })
      const answer = yield* failing.image(unsent, address)
      expect(answer._tag).toBe('ForgeRequestFailed')
      expect(JSON.stringify(answer)).not.toMatch(/secret|example\.com/u)
    }),
  )
})
