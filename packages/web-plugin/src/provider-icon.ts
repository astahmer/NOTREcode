import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'

/**
 * The one provider brand set every page draws (owner round 18, r18-img8): Add account, the AI accounts panel and its
 * cards, the status bar's quota meters, the composer's model chip and the model picker. The marks are DSH's
 * `ProviderGlyph` (`@dshfiles/ai-accounts` 0.1.0, MIT, `provider-glyph.tsx`, colours from `account-labels.ts`
 * `KIND_ACCENT`): OpenAI's knot (Simple Icons, CC0), Claude's spark, OpenCode's block in OpenCode blue, GitHub's
 * Octocat (Simple Icons, CC0) and Mistral Vibe's prompt in the text colour or Mistral orange, Google's four-point spark.
 * DSH draws no DeepSeek or OpenRouter mark: theirs are Simple Icons' (CC0). Each is a mask painted in the brand colour;
 * neutral brands take the text colour so they stay visible in the dark scheme. Each call is literal, so the YumCSS
 * extractor folds it.
 */

export type Brand = 'claude' | 'codex' | 'opencode' | 'copilot' | 'mistral' | 'vibe' | 'google' | 'deepseek' | 'openrouter' | 'key' | 'cube'

const markBase = {
  display: 'inline-block',
  flex: 'none',
  maskRepeat: 'no-repeat',
  maskPosition: 'center',
  maskSize: 'contain',
} as const

/** One class per brand: its mask and its colour, no size (a `brandSizes` class or a tile sets that). */
const brandMarks = {
  claude: css.class(markBase, {
    backgroundColor: 'maker-anthropic',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cg stroke='black' stroke-linecap='round' stroke-width='2.4'%3E%3Cpath d='M12 3v18M3 12h18M5.6 5.6l12.8 12.8M18.4 5.6 5.6 18.4'/%3E%3C/g%3E%3C/svg%3E")`,
  }),
  codex: css.class(markBase, {
    backgroundColor: 'maker-openai',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M22.2819 9.8211a5.9847 5.9847 0 0 0-.5157-4.9108 6.0462 6.0462 0 0 0-6.5098-2.9A6.0651 6.0651 0 0 0 4.9807 4.1818a5.9847 5.9847 0 0 0-3.9977 2.9 6.0462 6.0462 0 0 0 .7427 7.0966 5.98 5.98 0 0 0 .511 4.9107 6.051 6.051 0 0 0 6.5146 2.9001A5.9847 5.9847 0 0 0 13.2599 24a6.0557 6.0557 0 0 0 5.7718-4.2058 5.9894 5.9894 0 0 0 3.9977-2.9001 6.0557 6.0557 0 0 0-.7475-7.0729zm-9.022 12.6081a4.4755 4.4755 0 0 1-2.8764-1.0408l.1419-.0804 4.7783-2.7582a.7948.7948 0 0 0 .3927-.6813v-6.7369l2.02 1.1686a.071.071 0 0 1 .038.052v5.5826a4.504 4.504 0 0 1-4.4945 4.4944zm-9.6607-4.1254a4.4708 4.4708 0 0 1-.5346-3.0137l.142.0852 4.783 2.7582a.7712.7712 0 0 0 .7806 0l5.8428-3.3685v2.3324a.0804.0804 0 0 1-.0332.0615L9.74 19.9502a4.4992 4.4992 0 0 1-6.1408-1.6464zM2.3408 7.8956a4.485 4.485 0 0 1 2.3655-1.9728V11.6a.7664.7664 0 0 0 .3879.6765l5.8144 3.3543-2.0201 1.1685a.0757.0757 0 0 1-.071 0l-4.8303-2.7865A4.504 4.504 0 0 1 2.3408 7.8956zm16.5963 3.8558L13.1038 8.364 15.1192 7.2a.0757.0757 0 0 1 .071 0l4.8303 2.7913a4.4944 4.4944 0 0 1-.6765 8.1042v-5.6772a.79.79 0 0 0-.407-.667zm2.0107-3.0231l-.142-.0852-4.7735-2.7818a.7759.7759 0 0 0-.7854 0L9.409 9.2297V6.8974a.0662.0662 0 0 1 .0284-.0615l4.8303-2.7866a4.4992 4.4992 0 0 1 6.6802 4.66zM8.3065 12.863l-2.02-1.1638a.0804.0804 0 0 1-.038-.0567V6.0742a4.4992 4.4992 0 0 1 7.3757-3.4537l-.142.0805L8.704 5.459a.7948.7948 0 0 0-.3927.6813zm1.0976-2.3654l2.602-1.4998 2.6069 1.4998v2.9994l-2.5974 1.4997-2.6067-1.4997Z' fill='black' fill-rule='evenodd'/%3E%3C/svg%3E")`,
  }),
  opencode: css.class(markBase, {
    backgroundColor: 'maker-opencode',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='-72 -42 384 384'%3E%3Cpath d='M180 240H60V120H180V240Z' fill='black' fill-opacity='.45'/%3E%3Cpath d='M180 60H60V240H180V60ZM240 300H0V0H240V300Z' fill='black'/%3E%3C/svg%3E")`,
  }),
  copilot: css.class(markBase, {
    backgroundColor: 'currentColor',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M12 .3a12 12 0 0 0-3.8 23.4c.6.1.8-.3.8-.6v-2.2c-3.4.7-4.1-1.4-4.1-1.4-.6-1.4-1.4-1.8-1.4-1.8-1.1-.8.1-.8.1-.8 1.2.1 1.9 1.3 1.9 1.3 1.1 1.9 2.8 1.3 3.5 1 .1-.8.4-1.3.8-1.6-2.7-.3-5.6-1.4-5.6-6a4.7 4.7 0 0 1 1.2-3.2c-.1-.3-.5-1.6.1-3.2 0 0 1-.3 3.3 1.2a11.4 11.4 0 0 1 6 0C17.1 4.9 18.1 5.2 18.1 5.2c.6 1.6.2 2.9.1 3.2a4.7 4.7 0 0 1 1.2 3.2c0 4.6-2.8 5.6-5.5 5.9.4.4.8 1.1.8 2.2v3.4c0 .3.2.7.8.6A12 12 0 0 0 12 .3Z'/%3E%3C/svg%3E")`,
  }),
  mistral: css.class(markBase, {
    backgroundColor: 'maker-mistral',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 5 5'%3E%3Cpath d='M0 0h1v5H0zM4 0h1v5H4zM1 1h1v1H1zM3 1h1v1H3zM2 2h1v1H2zM1 2h1v1H1zM3 2h1v1H3z' fill='black'/%3E%3C/svg%3E")`,
  }),
  vibe: css.class(markBase, {
    backgroundColor: 'maker-mistral',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M3 5h18v14H3z' fill='none' stroke='black' stroke-width='1.8'/%3E%3Cpath d='m7 10 2.5 2L7 14M12.5 14H17' fill='none' stroke='black' stroke-linecap='round' stroke-width='1.8'/%3E%3C/svg%3E")`,
  }),
  google: css.class(markBase, {
    backgroundColor: 'maker-google',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath d='M12 0c.4 6.4 5.6 11.6 12 12-6.4.4-11.6 5.6-12 12-.4-6.4-5.6-11.6-12-12C6.4 11.6 11.6 6.4 12 0Z' fill='black'/%3E%3C/svg%3E")`,
  }),
  deepseek: css.class(markBase, {
    backgroundColor: 'maker-deepseek',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M23.748 4.651c-.254-.124-.364.113-.512.233-.051.04-.094.09-.137.137-.372.397-.806.657-1.373.626-.829-.046-1.537.214-2.163.848-.133-.782-.575-1.248-1.247-1.548-.352-.155-.708-.311-.955-.65-.172-.24-.219-.509-.305-.774-.055-.16-.11-.323-.293-.35-.2-.031-.278.136-.356.276-.313.572-.434 1.202-.422 1.84.027 1.436.633 2.58 1.838 3.393.137.094.172.187.129.323-.082.28-.18.553-.266.833-.055.179-.137.218-.328.14a5.5 5.5 0 0 1-1.737-1.179c-.857-.828-1.631-1.743-2.597-2.46a12 12 0 0 0-.689-.47c-.985-.957.13-1.743.387-1.836.27-.098.094-.433-.778-.428-.872.003-1.67.295-2.687.685a3 3 0 0 1-.465.136 9.6 9.6 0 0 0-2.883-.101c-1.885.21-3.39 1.1-4.497 2.622C.082 8.776-.231 10.854.152 13.02c.403 2.284 1.568 4.175 3.36 5.653 1.857 1.533 3.997 2.284 6.438 2.14 1.482-.085 3.132-.284 4.994-1.86.47.234.962.328 1.78.398.629.058 1.235-.031 1.705-.129.735-.155.684-.836.418-.961-2.155-1.004-1.682-.595-2.112-.926 1.095-1.295 2.768-3.598 3.284-6.733.05-.346.115-.834.108-1.114-.004-.171.035-.238.23-.257a4.2 4.2 0 0 0 1.545-.475c1.397-.763 1.96-2.016 2.093-3.517.02-.23-.004-.467-.247-.588M11.58 18.168c-2.088-1.642-3.101-2.183-3.52-2.16-.39.024-.32.472-.234.763.09.288.207.487.371.74.114.167.192.416-.113.603-.673.416-1.842-.14-1.897-.168-1.361-.801-2.5-1.86-3.301-3.306-.775-1.393-1.225-2.888-1.299-4.482-.02-.385.094-.522.477-.592a4.7 4.7 0 0 1 1.53-.038c2.131.311 3.946 1.264 5.467 2.774.868.86 1.525 1.887 2.202 2.89.72 1.066 1.494 2.082 2.48 2.915.348.291.626.513.892.677-.802.09-2.14.109-3.055-.615zm1.001-6.44a.306.306 0 0 1 .415-.287.3.3 0 0 1 .113.074.3.3 0 0 1 .086.214c0 .17-.136.307-.308.307a.303.303 0 0 1-.306-.307m3.11 1.596c-.2.081-.4.151-.591.16a1.25 1.25 0 0 1-.798-.254c-.274-.23-.47-.358-.551-.758a1.7 1.7 0 0 1 .015-.588c.07-.327-.007-.537-.238-.727-.188-.156-.426-.199-.689-.199a.6.6 0 0 1-.254-.078.253.253 0 0 1-.114-.358 1 1 0 0 1 .192-.21c.356-.202.767-.136 1.146.016.352.144.618.408 1.001.782.392.451.462.576.685.915.176.264.336.536.446.848.066.194-.02.353-.25.45'/%3E%3C/svg%3E")`,
  }),
  openrouter: css.class(markBase, {
    backgroundColor: 'currentColor',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cpath fill='black' d='M16.778 1.844v1.919q-.569-.026-1.138-.032-.708-.008-1.415.037c-1.93.126-4.023.728-6.149 2.237-2.911 2.066-2.731 1.95-4.14 2.75-.396.223-1.342.574-2.185.798-.841.225-1.753.333-1.751.333v4.229s.768.108 1.61.333c.842.224 1.789.575 2.185.799 1.41.798 1.228.683 4.14 2.75 2.126 1.509 4.22 2.11 6.148 2.236.88.058 1.716.041 2.555.005v1.918l7.222-4.168-7.222-4.17v2.176c-.86.038-1.611.065-2.278.021-1.364-.09-2.417-.357-3.979-1.465-2.244-1.593-2.866-2.027-3.68-2.508.889-.518 1.449-.906 3.822-2.59 1.56-1.109 2.614-1.377 3.978-1.466.667-.044 1.418-.017 2.278.02v2.176L24 6.014Z'/%3E%3C/svg%3E")`,
  }),
  key: css.class(markBase, {
    backgroundColor: 'currentColor',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cg fill='none' stroke='black' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Ccircle cx='7.5' cy='15.5' r='5.5'/%3E%3Cpath d='m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3'/%3E%3C/g%3E%3C/svg%3E")`,
  }),
  cube: css.class(markBase, {
    backgroundColor: 'currentColor',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'%3E%3Cg fill='none' stroke='black' stroke-width='1.8' stroke-linejoin='round'%3E%3Cpath d='M12 2 3 7v10l9 5 9-5V7z'/%3E%3Cpath d='m3 7 9 5 9-5M12 12v10'/%3E%3C/g%3E%3C/svg%3E")`,
  }),
} satisfies Record<Brand, string>

/** 12 px beside an account's name or a meter (DSH's glyph), 16 px beside a model's name (the composer chip, the picker). */
const brandSizes = {
  sm: css.class({ width: '12px', height: '12px' }),
  md: css.class({ width: '16px', height: '16px' }),
}

/** Account kinds that are a brand of their own (a subscription's CLI). */
const kindBrands = new Map<string, Brand>([
  ['claude', 'claude'],
  ['codex', 'codex'],
  ['opencode', 'opencode'],
  ['copilot', 'copilot'],
  ['vibe', 'vibe'],
  ['antigravity', 'google'],
])

/** A provider id, an agent id or a model id, read for the maker it names, first match wins. */
const namedBrands: ReadonlyArray<readonly [Brand, RegExp]> = [
  ['opencode', /opencode/u],
  ['openrouter', /openrouter/u],
  ['claude', /claude|anthropic|opus|sonnet|haiku/u],
  ['codex', /^(gpt|o\d|codex)|openai|codex/u],
  ['vibe', /\bvibe\b/u],
  ['mistral', /mistral|devstral|codestral|magistral/u],
  ['google', /gemini|google|antigravity/u],
  ['deepseek', /deepseek/u],
  ['copilot', /copilot/u],
]

/**
 * The brand an account, a provider or a model shows: a subscription's own CLI, else the maker its provider, model or
 * agent names; an API key with no mark of its own shows a key, and anything else nothing (`null`: the caller draws its
 * own fallback, a letter or a cube).
 */
const brandOf = (input: { readonly kind?: string; readonly provider?: string | null; readonly model?: string; readonly agent?: string }): Brand | null => {
  const own = input.kind === undefined ? undefined : kindBrands.get(input.kind)
  if (own !== undefined) return own
  const provider = input.provider ?? ''
  const fromProvider = namedBrands.find(([, pattern]) => pattern.test(provider.toLowerCase()))?.[0]
  if (fromProvider !== undefined) return fromProvider
  if (input.kind === 'api') return 'key'
  const model = (input.model ?? '').toLowerCase()
  // An OpenCode Go model wears the OpenCode Go mark, whatever model the gateway routes it to.
  if (model.startsWith('opencode-go/')) return 'opencode'
  // The model's own name after its route (those of other gateways stay their maker's), then the whole id.
  const maker = model.slice(model.lastIndexOf('/') + 1)
  if (maker !== '') {
    const fromMaker = namedBrands.find(([, pattern]) => pattern.test(maker))?.[0]
    if (fromMaker !== undefined) return fromMaker
  }
  const named = `${model} ${input.agent ?? ''}`.toLowerCase()
  return namedBrands.find(([, pattern]) => pattern.test(named))?.[0] ?? null
}

/** A brand's mark as a span: labelled when it stands alone, hidden when a name beside it says the same. */
const brandMark = <M>(h: Html.Tags<M>, input: { readonly brand: Brand; readonly size: keyof typeof brandSizes; readonly label?: string }) => {
  const mark = h.span.class(brandMarks[input.brand], brandSizes[input.size]).attr('data-mark', input.brand)
  return input.label === undefined || input.label === '' ? mark.attr('aria-hidden', 'true') : mark.attr('role', 'img').attr('aria-label', input.label)
}

const letter = css.class({
  display: 'inline-grid',
  flex: 'none',
  placeItems: 'center',
  width: '16px',
  height: '16px',
  borderRadius: 'xs',
  backgroundColor: 'bg-active',
  color: 'fg-muted',
  fontSize: '2xs',
  fontWeight: 'semibold',
})

/**
 * The two brands a `<provider>/<name>` route wears when they differ (OpenCode Go or Mistral serving a DeepSeek model):
 * the provider's, then the model maker's. Empty when either is unknown or both are one brand.
 */
const routeBrandsOf = (model: string): ReadonlyArray<Brand> => {
  const slash = model.indexOf('/')
  if (slash < 0) return []
  const provider = brandOf({ provider: model.slice(0, slash) })
  const maker = brandOf({ model: model.slice(model.lastIndexOf('/') + 1) })
  return provider === null || maker === null || provider === maker ? [] : [provider, maker]
}

/** The provider brand set: each brand's mark class, the two sizes, the brand a name means, the mark as a span and a route's two brands. */
/** What each kind of AI account is called, on every page. */
const kindNames = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode Go',
  copilot: 'GitHub Copilot',
  vibe: 'Vibe CLI',
  antigravity: 'Antigravity CLI',
  api: 'API key',
}

/** The name of an account's kind; a kind a plugin added is named by its id. */
const kindNameOf = (kind: string) => new Map<string, string>(Object.entries(kindNames)).get(kind) ?? kind

export class BrandMarks {
  static readonly kindNames = kindNames
  static readonly kindNameOf = kindNameOf
  static readonly classes = brandMarks
  static readonly of = brandOf
  static readonly mark = brandMark
  static readonly routeOf = routeBrandsOf
}

/** The mark drawn before a model's name: its maker's brand, else the model's first letter in a quiet square. */
export const providerIcon = <M>(h: Html.H<M>, input: { readonly agent: string; readonly provider: string; readonly model: string }) => {
  // The model's maker first (an Anthropic model routed through OpenRouter is Claude's), then the route, then the agent.
  const brand = brandOf({ model: input.model }) ?? brandOf({ provider: input.provider }) ?? brandOf({ agent: input.agent })
  if (brand !== null) return brandMark(h, { brand, size: 'md' }).attr('data-maker', brand)
  const first = (input.model || input.provider || input.agent).trim().charAt(0).toLowerCase()
  return h.span
    .class(letter)
    .attr('data-maker', 'other')
    .attr('aria-hidden', 'true')
    .children(first === '' ? '·' : first)
}

/** The marks before a route's model name: the provider's and the model's when they differ, else `providerIcon`'s one. */
export const routeIcons = <M>(h: Html.H<M>, input: { readonly model: string }) => {
  const brands = routeBrandsOf(input.model)
  if (brands.length === 0) return [providerIcon(h, { agent: '', provider: input.model.split('/')[0] ?? '', model: input.model })]
  return brands.map((brand, index) => brandMark(h, { brand, size: 'md' }).attr(index === 0 ? 'data-provider' : 'data-maker', brand))
}
