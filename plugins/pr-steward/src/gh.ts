import type { GithubCliFailed, makeGithubGh } from '@notrecode/host/github-cli'
import { Effect, Schema } from 'effect'
import { GhFailed } from './contracts.ts'

const Author = Schema.Struct({ login: Schema.optionalKey(Schema.String) })

const Check = Schema.Struct({
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
  context: Schema.optionalKey(Schema.NullOr(Schema.String)),
  status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  conclusion: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Commit statuses (not check runs) report `state`. */
  state: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

const Feedback = Schema.Struct({
  author: Schema.optionalKey(Schema.NullOr(Author)),
  body: Schema.optionalKey(Schema.String),
  state: Schema.optionalKey(Schema.String),
})

/** The fields of `gh pr view --json …` the steward reads; anything else gh prints is ignored. */
export const PrView = Schema.Struct({
  state: Schema.String,
  isDraft: Schema.Boolean,
  title: Schema.optionalKey(Schema.String),
  url: Schema.optionalKey(Schema.String),
  reviewDecision: Schema.optionalKey(Schema.NullOr(Schema.String)),
  mergeStateStatus: Schema.optionalKey(Schema.NullOr(Schema.String)),
  headRefOid: Schema.optionalKey(Schema.String),
  statusCheckRollup: Schema.optionalKey(Schema.NullOr(Schema.Array(Check))),
  comments: Schema.optionalKey(Schema.NullOr(Schema.Array(Feedback))),
  reviews: Schema.optionalKey(Schema.NullOr(Schema.Array(Feedback))),
})
export type PrView = typeof PrView.Type

const decodeView = Schema.decodeUnknownEffect(Schema.fromJsonString(PrView))

const viewFields = 'state,isDraft,title,url,reviewDecision,mergeStateStatus,headRefOid,statusCheckRollup,comments,reviews'

/** The shared `gh` runner, bound once per plugin (`@notrecode/host/github-cli`). */
export type GithubGh = Effect.Success<ReturnType<typeof makeGithubGh>>

/** The steward's words for one failed call; the runner's own text is not shown, its case and detail are. */
const messageOf = (label: string, error: GithubCliFailed) => {
  if (error.reason === 'Exited') return `${label} exited ${error.exitCode}: ${error.detail.slice(0, 300)}`
  if (error.reason === 'DidNotFinish') return `${label} timed out after 60 s`
  return `${label} failed: ${error.detail}`
}

/** The gh CLI for one PR: `gh` is the executable from the steward config (a fake script in tests). */
export const makeGh = (gh: GithubGh, target: { readonly gh: string; readonly repo: string; readonly number: number }) => {
  const run = (args: ReadonlyArray<string>) => {
    const label = `gh ${args.slice(0, 2).join(' ')} ${target.repo}#${target.number}`
    return gh({ command: target.gh, args: [...args, String(target.number), '--repo', target.repo] }).pipe(
      Effect.mapError(error => new GhFailed({ command: label, message: messageOf(label, error) })),
      Effect.withSpan('gh run', { attributes: { command: args.slice(0, 2).join(' '), repo: target.repo, number: target.number } }),
    )
  }
  return {
    view: Effect.flatMap(run(['pr', 'view', '--json', viewFields]), text =>
      Effect.mapError(
        decodeView(text),
        error => new GhFailed({ command: 'gh pr view', message: `gh pr view printed no readable pull request JSON: ${error.message}` }),
      ),
    ),
    updateBranch: Effect.asVoid(run(['pr', 'update-branch'])),
    merge: (method: 'merge' | 'squash' | 'rebase') => Effect.asVoid(run(['pr', 'merge', `--${method}`])),
  }
}
