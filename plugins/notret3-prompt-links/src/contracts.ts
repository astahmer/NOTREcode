import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

/**
 * Prompt links: a URL (`/?prompt=…&repo=…&provider=…&model=…`) that opens a new thread draft with its text, project and
 * model filled in and never sends it. `promptLinks.open` resolves the URL parameters against this installation and
 * answers the draft fields plus any notes for what it could not apply; `promptLinks.make` builds a link from those
 * fields. Both are read-only: opening a link changes no thread and starts no run.
 */

/** The URL parameters a prompt link carries, decoded by Effect Schema. */
export const PromptLinkParams = Schema.Struct({
  prompt: Schema.optionalKey(Schema.String).annotate({
    description: 'The draft text (up to 8,000 characters by default, or the plugin’s maxPromptLength). Required unless pr is set.',
  }),
  repo: Schema.optionalKey(Schema.String).annotate({
    description: 'Repository: `owner/name` on GitHub, or a repository URL; matched against the known projects’ remotes.',
  }),
  provider: Schema.optionalKey(Schema.String).annotate({
    description: 'Provider id (for example `anthropic`, `scripted`, or a CLI runtime such as `codex`).',
  }),
  model: Schema.optionalKey(Schema.String).annotate({
    description: 'Model id or name for that provider.',
  }),
  pr: Schema.optionalKey(Schema.String).annotate({
    description: 'Pull request: `owner/name/123` or a pull request URL. Accepted and noted; a draft never checks out a branch or starts a run.',
  }),
})
export type PromptLinkParams = typeof PromptLinkParams.Type

/** Why a prompt link cannot be opened or built: the bad parameter and the next step that fixes it. */
export class PromptLinkInvalid extends Schema.TaggedError<PromptLinkInvalid>()('PromptLinkInvalid', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What a link could not apply: the draft still opens, and the note says what was used instead and what to do next. */
export const PromptLinkNote = Schema.Struct({
  code: Schema.Literals(['hidden-characters', 'project-unknown', 'model-unknown', 'model-unavailable', 'pr-unsupported']),
  message: Schema.String,
  hint: Schema.String,
})
export type PromptLinkNote = typeof PromptLinkNote.Type

/** The project a link resolved to. */
export const PromptLinkProject = Schema.Struct({
  path: Schema.String,
  name: Schema.String,
})
export type PromptLinkProject = typeof PromptLinkProject.Type

/** The model route a link resolved to: the model id a turn names and the agent runtime it runs on (`''` for a native model). */
export const PromptLinkModel = Schema.Struct({
  model: Schema.String,
  provider: Schema.String,
  agent: Schema.String,
})
export type PromptLinkModel = typeof PromptLinkModel.Type

/** What opening a prompt link gives the page: the draft fields, never a sent message. */
export const PromptLinkDraft = Schema.Struct({
  prompt: Schema.String,
  project: Schema.NullOr(PromptLinkProject),
  model: Schema.NullOr(PromptLinkModel),
  notes: Schema.Array(PromptLinkNote),
  hiddenCharacters: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})
export type PromptLinkDraft = typeof PromptLinkDraft.Type

export const promptLinksOpen = defineOperation({
  id: 'promptLinks.open',
  kind: 'query',
  exposure: ['default'],
  description:
    'Resolves a prompt link’s URL parameters (`prompt`, `repo`, `provider`, `model`, `pr`) into new-thread draft fields: the sanitized prompt (capped length, invisible characters removed), the matching project from the known projects’ git remotes, and the matching model route from `models.list` (and an external CLI’s catalog). Unknown projects or models still answer a draft with a note and the next step; malformed parameters fail with `PromptLinkInvalid` and a hint. Never creates a thread, sends a message or starts a run. Read-only.',
  input: PromptLinkParams,
  output: PromptLinkDraft,
  error: PromptLinkInvalid,
})

/** Draft fields a link is built from. */
export const PromptLinkMakeInput = Schema.Struct({
  prompt: Schema.String.annotate({ description: 'The draft text to carry in the link.' }),
  repo: Schema.optionalKey(Schema.String).annotate({ description: 'Repository: `owner/name` on GitHub, or a repository URL.' }),
  provider: Schema.optionalKey(Schema.String).annotate({ description: 'Provider id for the link.' }),
  model: Schema.optionalKey(Schema.String).annotate({ description: 'Model id or name for the provider.' }),
  pr: Schema.optionalKey(Schema.String).annotate({ description: 'Pull request: `owner/name/123` or a pull request URL.' }),
  origin: Schema.optionalKey(Schema.String).annotate({
    description:
      'The origin the link opens on (`https://notre.example`). Omitted: this installation’s public origin when it has one, else a root-relative link.',
  }),
})
export type PromptLinkMakeInput = typeof PromptLinkMakeInput.Type

/** The link `promptLinks.make` built. */
export const PromptLinkMade = Schema.Struct({
  url: Schema.String,
})
export type PromptLinkMade = typeof PromptLinkMade.Type

export const promptLinksMake = defineOperation({
  id: 'promptLinks.make',
  kind: 'query',
  exposure: ['default'],
  description:
    'Builds a prompt link from draft fields (`prompt`, `repo`, `provider`, `model`, `pr`, optional `origin`): URL-encoded parameters on `/?…`, on the given origin, this installation’s public origin when it has one, or root-relative. Applies the same prompt cap and hidden-character removal as opening one; malformed fields fail with `PromptLinkInvalid` and a hint. Nothing is sent or opened. Read-only.',
  input: PromptLinkMakeInput,
  output: PromptLinkMade,
  error: PromptLinkInvalid,
})

export const promptLinksOperations = [promptLinksOpen, promptLinksMake] as const
