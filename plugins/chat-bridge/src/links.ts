import type { ChatLink, ChatLinkStatus } from './contracts.ts'

const urlPattern = /https?:\/\/[^\s<>()[\]"'`]+/gu

/**
 * One word a POSIX shell reads back verbatim: inside single quotes nothing expands, and a `'` in the value closes the
 * quotes, is escaped, and reopens them. Control characters are dropped first: quoting stops the shell, not the line
 * editor a person pastes into, which takes a pasted Ctrl-U or escape sequence as a keystroke (PR #82 review, smaller
 * item 2). The link pattern stops at whitespace and quotes only, so a chat post can carry one this far.
 */
const shellWord = (value: string) => `'${value.replaceAll(/\p{Cc}/gu, '').replaceAll("'", `'\\''`)}'`

const glyphs = { idea: '○ idea', planned: '◐ planned', adopted: '✓ adopted', rejected: '✗ rejected' } satisfies Record<ChatLinkStatus, string>

/** A links channel's entries: which links a post carries, their file names and contents, and what the agent is asked. */
export class ChatLinks {
  /** Where a links channel records its entries, relative to the channel's project. */
  static readonly directory = 'docs/inbox/links'

  /**
   * Where a plan drafted from a verdict goes, relative to the project (multiplayer M45, VISION §6 item 28): the repository's
   * own `plans/` tree, in an inbox a person reviews, so landing it is an ordinary commit of a file already in place.
   */
  static readonly planDirectory = 'plans/inbox'

  /** The verdicts a plan can be drafted from: a yes, now or later. */
  static readonly plannable: ReadonlyArray<ChatLinkStatus> = ['planned', 'adopted']

  static readonly planPath = (entry: string) => `${ChatLinks.planDirectory}/${entry}.md`

  /** One draft plan, whole: what it is for, the steps, and where it came from. Nothing in it is decided until a person lands it. */
  static readonly planMarkdown = (input: { readonly link: ChatLink; readonly goal: string; readonly steps: ReadonlyArray<string> }) =>
    [
      `# Plan: ${input.link.url}`,
      '',
      `Draft, from a links verdict (${glyphs[input.link.status]}). Nothing here is decided or landed until a person reviews it and commits it.`,
      '',
      '## Goal',
      '',
      input.goal,
      '',
      '## Steps',
      '',
      ...input.steps.map((step, index) => `${index + 1}. ${step.replaceAll('\n', ' ')}`),
      '',
      '## Source',
      '',
      `- Link: <${input.link.url}>`,
      `- Verdict: ${glyphs[input.link.status]}: ${input.link.reason ?? 'no reason recorded'}`,
      `- Entry: ${ChatLinks.directory}/${input.link.entry}.md`,
      `- Thread: ${input.link.thread}`,
      '',
    ].join('\n')

  /**
   * What a person runs to land a drafted plan on a branch of its own; the bridge runs none of it. A person pastes these
   * into a shell, and the link and its entry come from a chat post, so every value is one single-quoted word (PR #82
   * review: a `$…` in a link expanded inside the old double quotes). `--` keeps an entry starting with `-` a path.
   */
  static readonly landCommands = (link: ChatLink) => [
    `git switch -c ${shellWord(`plan/${link.entry}`)}`,
    `git add -- ${shellWord(ChatLinks.planPath(link.entry))} ${shellWord(`${ChatLinks.directory}/${link.entry}.md`)}`,
    `git commit -m ${shellWord(`docs(plans): draft a plan from ${link.url}`)}`,
  ]

  /** The links in a post, in order, once each; trailing punctuation a sentence put after one is not part of it. */
  static readonly in = (text: string) => [...new Set(Array.from(text.matchAll(urlPattern), match => match[0].replace(/[.,;:!?*_~]+$/u, '')))]

  /** A file-name slug for a link: its host (no `www.`) and path, lowercase, dashes, at most 60 characters. */
  static readonly slugOf = (link: string) => {
    const url = URL.parse(link)
    const raw = url === null ? link : `${url.hostname.replace(/^www\./u, '')}${url.pathname}`
    const slug = raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-+|-+$/gu, '')
      .slice(0, 60)
      .replace(/-+$/u, '')
    return slug === '' ? 'link' : slug
  }

  /** One entry file, written whole from what the bridge stored: the same link always renders the same way. */
  static readonly entryMarkdown = (link: ChatLink) =>
    [
      `# ${link.url}`,
      '',
      `- Status: ${glyphs[link.status]}`,
      `- Reason: ${link.reason ?? 'pending research'}`,
      `- Link: <${link.url}>`,
      `- Posted: ${new Date(link.postedAt).toISOString().slice(0, 10)} by ${link.postedBy} on ${link.platform}`,
      `- Thread: ${link.thread}`,
      ...(link.plan === undefined ? [] : [`- Plan: ${link.plan}`]),
      '',
      '## Summary',
      '',
      link.summary ?? 'Pending: an agent researches this link and records a verdict with `chatBridge.links.verdict`.',
      '',
    ].join('\n')

  /** What the bridge asks the channel's agent to do with the links it just tracked. */
  static readonly researchRequest = (input: { readonly thread: string; readonly links: ReadonlyArray<ChatLink> }) =>
    [
      'Links mode: each link below is tracked in the repository with status ○ idea. For each one:',
      '1. Research what it is (open it; read the repository, article, video description or post).',
      '2. Describe the need it serves neutrally, then debate whether notrecode should have the same, adapt it, or where it could be useful; compare with how notrecode does it today and name the products that solve it best.',
      `3. Call chatBridge.links.verdict with thread "${input.thread}", the entry, a status (idea, planned, adopted or rejected), a one-line reason and a short summary.`,
      `4. When the verdict is planned or adopted, call chatBridge.links.plan with thread "${input.thread}", the entry, a one-sentence goal and the steps, to draft a plan a person can land.`,
      'Record a verdict for every link, also when it is not for us. Do not commit, land or push anything.',
      '',
      ...input.links.map(link => `- ${link.entry}: ${link.url}`),
    ].join('\n')
}
