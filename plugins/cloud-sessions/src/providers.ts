import type { AccountView } from '@notrecode/ai-accounts/contracts'
import type { CloudProvider, CodeState, ProviderPreview } from './contracts.ts'

/** What this machine already knows about one provider; `null` is a fact nobody could read, with its reason beside it. */
export interface ProviderFacts {
  readonly version: string | null
  readonly versionDetail: string | null
  readonly accounts: ReadonlyArray<AccountView> | null
  readonly accountsDetail: string | null
}

/** The first Codex release with `codex exec --cloud` (openai/codex release notes, rust-v0.175.0). */
const codexCloudSince = '0.175.0'
/** The Claude Code release whose own `--help` was read for `--cloud`; when an older one gained it is not known. */
const claudeCloudSeen = '2.1.354'

/** The documented switch that stops `claude --cloud` from uploading the folder (code.claude.com/docs/en/env-vars). */
const uploadOff = 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1'

const atLeast = (version: string, wanted: string) => {
  const parts = (value: string) => value.split(/[.+-]/u).slice(0, 3).map(Number)
  const [left, right] = [parts(version), parts(wanted)]
  for (const index of [0, 1, 2]) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0)
    if (difference !== 0) return difference > 0
  }
  return true
}

const cliOf = (provider: CloudProvider, facts: ProviderFacts): ProviderPreview['cli'] => {
  const { version } = facts
  if (version === null) return { version, supports: 'unknown', detail: facts.versionDetail ?? 'The installed version could not be read.' }
  if (provider === 'codex')
    return atLeast(version, codexCloudSince)
      ? { version, supports: 'yes', detail: `Codex has \`exec --cloud\` since ${codexCloudSince}.` }
      : { version, supports: 'no', detail: `Codex has \`exec --cloud\` since ${codexCloudSince}: \`notre harness plan\` shows how to update it.` }
  return atLeast(version, claudeCloudSeen)
    ? { version, supports: 'yes', detail: 'This version has `claude --cloud`.' }
    : { version, supports: 'unknown', detail: `\`claude --cloud\` was checked on ${claudeCloudSeen}; look for it in \`claude --help\`.` }
}

/** Plans the provider's own page lists or excludes. Anything else, a new plan name included, stays unknown. */
const planListed = (provider: CloudProvider, plan: string | null): 'yes' | 'no' | 'unknown' => {
  const name = plan?.toLowerCase() ?? ''
  if (provider === 'codex') return /^(?:free|go)$/u.test(name) ? 'no' : /^(?:plus|pro|business|enterprise|edu)/u.test(name) ? 'yes' : 'unknown'
  // Claude Enterprise depends on the person's seat, which nothing here can read.
  return name === 'free' ? 'no' : /^(?:pro|max|ultra|team)/u.test(name) ? 'yes' : 'unknown'
}

const accountOf = (provider: CloudProvider, view: AccountView): ProviderPreview['accounts'][number] => {
  const plan = view.auth?.plan ?? view.quota?.plan ?? null
  const state = view.auth?.state
  return {
    account: view.account.id,
    signedIn: state === 'authenticated' ? 'yes' : state === 'unauthenticated' ? 'no' : 'unknown',
    plan,
    planListed: planListed(provider, plan),
  }
}

/** Said before every start, until a session was really tried. */
export const codexReadOnly = 'Threads created from the command line are reported as unable to change files (openai/codex#68605, open): treat them as read-only.'

export const localWork = (code: CodeState): ReadonlyArray<string> => {
  const commits = code.unpushedCommits === 1 ? '1 commit is' : `${code.unpushedCommits} commits are`
  const files = code.changed.total === 1 ? '1 changed file is' : `${code.changed.total} changed files are`
  return [
    ...(code.unpushedCommits > 0 ? [`${commits} on this machine only: a session that clones the repository starts without that work.`] : []),
    ...(code.changed.total > 0 ? [`${files} not committed: a session that clones the repository starts without that work.`] : []),
  ]
}

const originName = (code: CodeState) => (code.origin === null ? null : `${code.origin.host}/${code.origin.repository}`)

const prompt = { what: 'Your message, and the pictures you attach to it', when: 'always' } as const

const codexPreview = (code: CodeState): Omit<ProviderPreview, 'provider' | 'cli' | 'accounts' | 'accountsDetail'> => {
  const origin = originName(code)
  const hosted = code.origin?.host === 'github.com' || code.origin?.host === 'gitlab.com'
  return {
    works:
      hosted && origin !== null
        ? `The repository of the Codex environment you name, or the one Codex finds for ${origin}. It works on what is pushed there, not on this folder.`
        : 'Only the repository of the Codex environment you name: this folder has no github.com or gitlab.com origin.',
    leaves: [prompt],
    upload: 'no',
    warnings: [...localWork(code), codexReadOnly],
    unknown: [
      'Whether a Codex environment exists for this repository, and its id: no Codex command that lists them was found.',
      'Which branch the session starts on.',
      'Whether your workspace settings allow cloud sessions.',
    ],
    actions: [
      { action: 'start', how: 'script', detail: '`codex exec --cloud --env <environment id> --json "<message>"`' },
      {
        action: 'follow',
        how: 'script',
        detail: 'The same command prints events until the turn ends. A turn that lost its connection cannot be followed again from a script.',
      },
      { action: 'send', how: 'script', detail: '`codex exec resume <thread id> --cloud --json "<message>"`, refused while a turn runs.' },
      { action: 'stop', how: 'script', detail: 'Ctrl-C asks the provider to stop the turn. Ending the command any other way is not known to stop it.' },
      {
        action: 'bring-back',
        how: 'person',
        detail: 'Through the branch or pull request the session pushed; the command line has no command for its changes.',
      },
    ],
  }
}

/** Docs: a repository with no remote is uploaded, a github.com one is when the Claude GitHub App lacks it, another host's on request. */
const uploadOf = (code: CodeState): ProviderPreview['upload'] => {
  if (code.commit === null) return 'no'
  if (!code.hasOrigin) return 'yes'
  return code.origin === null || code.origin.host === 'github.com' ? 'maybe' : 'only-if-asked'
}

const uploadWarnings = {
  yes: `A plain \`claude --cloud\` would upload a copy of this repository, with the history of all its branches. \`${uploadOff}\` before the command stops that.`,
  maybe: `A plain \`claude --cloud\` uploads a copy of this repository, with the history of all its branches, when the Claude GitHub App has no access to it. \`${uploadOff}\` before the command stops that.`,
  'only-if-asked':
    'Claude Code clones from GitHub only. For this repository it needs an upload you ask for (`CCR_FORCE_BUNDLE=1`), with the history of all branches.',
  no: 'There is no commit yet, so there is nothing a cloud session could work on.',
} satisfies Record<ProviderPreview['upload'], string>

const claudePreview = (code: CodeState): Omit<ProviderPreview, 'provider' | 'cli' | 'accounts' | 'accountsDetail'> => {
  const upload = uploadOf(code)
  const when = upload === 'yes' ? 'always' : upload === 'maybe' ? 'maybe' : 'only-if-asked'
  const { edited, editedSecrets } = code.changed
  const github = code.origin?.host === 'github.com'
  const branch =
    code.branch === null
      ? 'the repository’s default branch, because no branch is checked out here'
      : code.branchOnOrigin === 'missing'
        ? `not your branch: ${code.branch} was not on origin at the last fetch`
        : `${code.branch} as it is on origin`

  return {
    works: github
      ? `${originName(code)}, ${branch}. With an upload: this folder’s last commit and its changes to tracked files.`
      : 'An uploaded copy of this folder, if you allow one.',
    leaves: [
      prompt,
      ...(upload === 'no'
        ? []
        : [
            { what: 'A copy of the repository with the history of all its branches', when, names: code.branches } as const,
            ...(edited.total > 0 ? [{ what: 'Changes you have not committed, in files git tracks', when, names: edited } as const] : []),
            ...(code.trackedSecrets.total > 0
              ? [{ what: 'Committed files whose names look like keys or passwords', when, names: code.trackedSecrets } as const]
              : []),
          ]),
    ],
    upload,
    warnings: [
      uploadWarnings[upload],
      ...(upload !== 'no' && editedSecrets.total > 0
        ? [
            'Claude Code says it leaves uncommitted changes to files named like keys out of an upload, except on native Windows. The committed version still goes.',
          ]
        : []),
      ...localWork(code),
      ...(github && code.branchOnOrigin === 'missing' && code.branch !== null ? [`Push ${code.branch} first, or the session starts from another branch.`] : []),
    ],
    unknown: [
      ...(github ? ['Whether the Claude GitHub App has access to this repository.'] : []),
      ...(upload === 'no' ? [] : ['Whether older commits hold a key that was deleted since: only today’s files are checked, by name.']),
      'Which cloud environment the session would use.',
    ],
    actions: [
      { action: 'start', how: 'person', detail: `\`${uploadOff} claude --cloud "<message>"\` in a terminal. Claude Code refuses it in a script.` },
      { action: 'follow', how: 'person', detail: 'On the session’s page; the command line has no event stream.' },
      {
        action: 'send',
        how: 'script',
        detail: '`claude -p "<message>" --cloud <session id> --output-format json`: it queues the message and does not wait for an answer.',
      },
      { action: 'stop', how: 'person', detail: 'On the session’s page; no command was found.' },
      {
        action: 'bring-back',
        how: 'person',
        detail: '`claude --teleport <session id>` in a clean checkout of the same repository, once the session pushed its branch.',
      },
    ],
  }
}

export const previewOf = (provider: CloudProvider, code: CodeState, facts: ProviderFacts): ProviderPreview => {
  const accounts = (facts.accounts ?? []).filter(view => view.account.kind === provider && view.account.host === 'local' && view.account.enabled)
  return {
    provider,
    cli: cliOf(provider, facts),
    accounts: accounts.map(view => accountOf(provider, view)),
    accountsDetail:
      accounts.length > 0
        ? null
        : (facts.accountsDetail ?? `No ${provider} account is enabled for this machine: add one with \`notre accounts add --kind ${provider}\`.`),
    ...(provider === 'codex' ? codexPreview(code) : claudePreview(code)),
  }
}
