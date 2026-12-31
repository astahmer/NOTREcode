import { defineOperation } from '@notrecode/kernel/operation'
import { KnownProject, ProjectBrowseRefused, ProjectUnavailable } from '@notrecode/threads/projects'
import { ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { Schema } from 'effect'

/**
 * Adding a project from a remote (owner round 21, t3code's Add project → Git URL / GitHub repository): clone a URL or a
 * GitHub `owner/repo` into a new folder with jj or git, then add it to the known projects. `projects.cloneProgress`
 * reads where a running clone is, so the picker's dialog shows it here or on a paired server alike.
 */

export const CloneVcs = Schema.Literals(['jj', 'git'])
export type CloneVcs = typeof CloneVcs.Type

/** git's own phases, as `git clone --progress` prints them; jj prints none, so its clone stays `connecting`. */
export const CloneStage = Schema.Literals(['connecting', 'counting', 'compressing', 'receiving', 'resolving', 'checkout', 'adding'])
export type CloneStage = typeof CloneStage.Type

export const CloneProgress = Schema.Struct({
  stage: CloneStage,
  /** The stage's percent, when git printed one. */
  percent: Schema.NullOr(Schema.Int),
})
export type CloneProgress = typeof CloneProgress.Type

/** The clone could not run or failed; the hint names the next step (sign in, fix the URL, pick another folder). */
export class CloneFailed extends Schema.TaggedError<CloneFailed>()('CloneFailed', {
  source: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export const invalidCloneSource = 'The repository address cannot start with a dash.'
const Source = Schema.Trimmed.check(Schema.isPattern(/^(?!-)/u, { message: invalidCloneSource }), Schema.isNonEmpty(), Schema.isMaxLength(2048)).annotate({
  description: 'A clone URL (https://…, git@host:owner/repo, ssh://…, file://…) or a GitHub `owner/repo`.',
})

const Destination = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(4096)).annotate({
  description: 'The new folder on the server, absolute or under `~/`; its parent must exist and it must not.',
})

export const projectsClone = defineOperation({
  id: 'projects.clone',
  kind: 'mutation',
  asksAs: 'clones a repository',
  exposure: ['admin'],
  description:
    'Clone a repository into a new folder on the server and add it to the known projects (`projects.add`), so a new thread can start in it. `source` is a clone URL or a GitHub `owner/repo`; `vcs: "jj"` clones with `jj git clone` (colocated), `"git"` with `git clone`. Refuses a destination that exists; a failed clone leaves no folder behind. `projects.cloneProgress` follows it. Runs only when the person asked.',
  input: Schema.Struct({
    source: Source,
    destination: Destination,
    vcs: CloneVcs.annotate({ description: 'Clone with jj (colocated with git) or plain git.' }),
  }),
  output: Schema.Struct({ project: KnownProject, url: Schema.String, vcs: CloneVcs }),
  error: Schema.Union([CloneFailed, ProjectUnavailable, ProjectBrowseRefused, ThreadsStorageFailure]),
})

export const projectsCloneProgress = defineOperation({
  id: 'projects.cloneProgress',
  kind: 'query',
  exposure: ['admin'],
  description: 'Where a running `projects.clone` into `destination` is: its stage and percent; `null` when none runs there. Read-only.',
  input: Schema.Struct({ destination: Destination }),
  output: Schema.Struct({ progress: Schema.NullOr(CloneProgress) }),
})

export const cloneOperations = [projectsClone, projectsCloneProgress] as const

/** GitHub's `owner/repo`, as its own clone picker and `gh repo clone` take it. */
const githubShorthand = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/u

/**
 * What `source` clones from and the folder name it suggests (`owner/repo` → `https://github.com/owner/repo.git`,
 * `repo`). Shared by the operation and the dialog, which fills the destination from the name as the source is typed.
 */
export const cloneSourceOf = (typed: string) => {
  const source = typed.trim()
  const github = githubShorthand.test(source) && !source.startsWith('.')
  const url = github ? `https://github.com/${source.replace(/\.git$/u, '')}.git` : source
  const last =
    url
      .replace(/[?#].*$/u, '')
      .replace(/\/+$/u, '')
      .split(/[/:]/u)
      .at(-1) ?? ''
  return { url, name: last.replace(/\.git$/u, '') }
}
