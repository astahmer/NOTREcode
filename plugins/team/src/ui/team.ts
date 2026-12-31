import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Button } from '@effect/ui-kit'
import {
  TeamComment,
  TeamFeedProblem,
  TeamFeedRow,
  TeamMember,
  TeamView,
  teamComment,
  teamComments,
  teamDemote,
  teamFeed,
  teamInvite,
  teamJoin,
  teamList,
  teamPick,
  teamPromote,
  teamRemove,
  teamVisibility,
} from '../contracts.ts'
import { Effect, Layer, Schema, Stream } from 'effect'
import { classes, phoneTargets, settingsNote } from '@notrecode/web-plugin/design'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule } from '@notrecode/web-plugin'
import { Link } from '@notrecode/web-plugin/link'
import { describeError } from '@notrecode/web-plugin/errors'
import { KernelClient } from '@notrecode/web-plugin/client'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { PageAddress } from '@notrecode/web-plugin/page-address'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { type Person, ProfilePictures } from '@notrecode/web-plugin/profile-pictures'

/**
 * The Team panel (`plans/04-federation-multiplayer.md`, chunk E): the signed roster with its roles, the threads of every teammate this
 * installation may see (`team.feed`), their comments, the level that shows a thread or its project, and the one invite
 * link a teammate pastes. An installation may hold several teams, so the panel picks one (`p.team.picked`, its own
 * parameter, the choice a link carries); a row says when someone watches it now, and a pasted team link joins one
 * through `team.join`. An Effect UI
 * island (`effect-ui/island.ts`): it reads and writes through `team.*` on the page's connection, opens a feed row's
 * thread through the island's one upward event, and never sees a transcript.
 */

/** The shell's thread panel kind (`layout.ts` `shellKinds.thread`): the panel a feed row opens in. */
const threadKind = 'thread'

/**
 * `notre://<owner key>/team/<uuid>` split in two: the owner's key as the id holds it (no `did:key:` prefix,
 * `federation/resources.ts`) and the team's uuid, which is what an invite link is written from.
 */
const partsOf = (team: string) => {
  const [owner = '', , id = ''] = team.replace(/^notre:\/\//u, '').split('/')
  return { owner: owner.replace(/^did:key:/u, ''), id }
}

/**
 * The owner's did a team id carries: `notre://<owner key>/team/<uuid>` holds the key without its `did:key:` prefix, so
 * the creator's row reads as the owner, not a member.
 */
const ownerOf = (team: string): string => `did:key:${partsOf(team).owner}`

/** The run state of a feed row, in one phrase: what the owner's installation is doing right now. */
const runOf = (row: TeamFeedRow): string => (row.run === null ? 'idle' : `running · ${row.run.status}`)

const levelOf = (level: string): string => (level === 'steerable' ? 'steerable' : 'only reads')

/**
 * A team link as `notre://<owner key>/team/<uuid>?at=<the owner's url>#code=<the invite code>`: where the owner answers and
 * the code that joins it. Anything else answers a hint naming what to paste instead, so a half-copied line never becomes
 * a call that fails on the owner.
 */
const parseLink = (text: string): { readonly url: string; readonly code: string } | { readonly hint: string } => {
  const value = text.trim()
  if (!value.startsWith('notre://')) return { hint: 'A team link starts with `notre://` — paste the whole line your teammate sent, not part of it.' }
  const hash = value.indexOf('#')
  const body = hash === -1 ? value : value.slice(0, hash)
  const query = body.indexOf('?')
  const named = new URLSearchParams(query === -1 ? '' : body.slice(query + 1))
  const url = named.get('at') ?? ''
  const code = (hash === -1 ? null : new URLSearchParams(value.slice(hash + 1)).get('code')) ?? named.get('code') ?? ''
  if (url === '') return { hint: 'That link carries no address: paste the whole line, which ends in `?at=<the owner’s url>`.' }
  if (code === '') return { hint: 'That link carries no invite code: paste the whole line, which ends in `#code=<the code>`.' }
  return { url, code }
}

/**
 * The two parameters this panel owns, declared once (`PanelUrl`, `p.team.<panel>.<name>`): the team it shows and the
 * teammate whose rows it keeps, `''` for none. They are the island's own, not the page's, so a Team panel never has to
 * agree with the page — or with another panel — on a page-global name.
 */
export const teamUrl = PanelUrl.make({ plugin: 'team', fields: { picked: Schema.String, owner: Schema.String }, defaults: { picked: '', owner: '' } })

/**
 * The address a teammate calls this installation at (`https://host:7340`), without a path, so an invite link can name it:
 * the public origin while one runs, else the page's own. `''` outside a browser, where there is no page to reach.
 */
const served = (): string => PageAddress.origin()

/**
 * The invite link a teammate pastes into "Join with a link": the team's id, the address this installation answers at
 * (`at`) and the single-use code (`#code`). The code alone joined nothing: `team.join` needs the owner's address with it.
 */
const inviteLink = (invited: { readonly team: string; readonly code: string }, served: string): string => {
  const { owner, id } = partsOf(invited.team)
  return `notre://${owner}/team/${id}?at=${served}#code=${invited.code}`
}

const TeamVisibilityLevel = Schema.Literals(['private', 'team', 'steerable'])

const Invite = Schema.Struct({ team: Schema.String, code: Schema.String, expiresAt: Schema.Int })

export const TeamMessage = UiSchema.TaggedEnum({
  Loaded: {
    teams: Schema.Array(TeamView),
    rows: Schema.Array(TeamFeedRow),
    problems: Schema.Array(TeamFeedProblem),
  },
  Invited: { team: Schema.String, code: Schema.String, expiresAt: Schema.Int },
  /** The whole invite link, which is what a teammate pastes: the team, this installation's address and the code. */
  Copied: { link: Schema.String },
  ClickedInvite: { team: Schema.String },
  ClickedCopy: { link: Schema.String },
  ClickedFilter: { owner: Schema.String },
  /** The team the panel shows: several teams per installation, one open at a time (`?team=`). */
  ClickedTeam: { team: Schema.String },
  /** `team.pick` kept the choice for this person, so the next visit with no team in the link opens on it too. */
  Picked: {},
  /** The address bar moved (Back or Forward): the owner and the team it names are the ones shown now. */
  FilteredByUrl: { owner: Schema.String, picked: Schema.String },
  /** The link field holds what was typed into it, unparsed. */
  Linked: { text: Schema.String },
  /** Join was pressed: the link is parsed, and either one hint or one `team.join` follows. */
  Joining: {},
  Joined: { team: Schema.String, name: Schema.String },
  ClickedOpen: { thread: Schema.String, intent: Schema.optionalKey(Schema.Literals(['current', 'newTab', 'split'])) },
  ClickedComments: { thread: Schema.String },
  CommentsLoaded: { thread: Schema.String, comments: Schema.Array(TeamComment) },
  Drafted: { text: Schema.String },
  ClickedComment: { thread: Schema.String },
  Commented: { thread: Schema.String },
  ClickedLevel: { team: Schema.String, thread: Schema.NullOr(Schema.String), project: Schema.NullOr(Schema.String), level: TeamVisibilityLevel },
  ClickedRole: { team: Schema.String, member: Schema.String, role: Schema.Literals(['admin', 'member']) },
  ClickedRemove: { team: Schema.String, member: Schema.String, name: Schema.String },
  Cancelled: {},
  Confirmed: { team: Schema.String, member: Schema.String },
  Changed: {},
  Failed: { message: Schema.String },
  /** The shown team's members' profile pictures, by `ProfilePictures.keyOf`: only the ones that have one. */
  Faces: { pictures: Schema.Record(Schema.String, Schema.String) },
})

type TeamMessage = typeof TeamMessage.Type

type H = Html.Tags<TeamMessage>

const failed = (error: unknown) => TeamMessage.Failed({ message: describeError(error) })

/** `team.list` for the roster, then `team.feed` for the rows: one read of both, so the panel never shows half a team. */
export class LoadTeam extends Command.Service<LoadTeam>()('team-island/LoadTeam', {
  args: {},
  success: TeamMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const teams = yield* client.invoke(teamList, {})
          // No team yet: the feed would refuse (`not-found`), and the panel shows how one is created instead.
          if (teams.length === 0) return TeamMessage.Loaded({ teams: [], rows: [], problems: [] })
          const feed = yield* client.invoke(teamFeed, {})

          return TeamMessage.Loaded({ teams: [...teams], rows: [...feed.rows], problems: [...feed.problems] })
        }).pipe(Effect.match({ onSuccess: loaded => loaded, onFailure: failed }))
    }),
  )
}

/** `team.invite`: a single-use code, shown once, stored hashed on the owner. */
export class InviteCode extends Command.Service<InviteCode>()('team-island/InviteCode', {
  args: { team: Schema.String },
  success: TeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ team }: { readonly team: string }) =>
        client
          .invoke(teamInvite, { team })
          .pipe(Effect.match({ onSuccess: invited => TeamMessage.Invited({ team, code: invited.code, expiresAt: invited.expiresAt }), onFailure: failed }))
    }),
  )
}

/** `team.join`: this installation joins the team its link names, and verifies the roster the owner signs back. */
export class JoinWithLink extends Command.Service<JoinWithLink>()('team-island/JoinWithLink', {
  args: { url: Schema.String, code: Schema.String },
  success: TeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ url, code }: { readonly url: string; readonly code: string }) =>
        client.invoke(teamJoin, { url, code }).pipe(
          Effect.match({
            onSuccess: roster => TeamMessage.Joined({ team: roster.roster.team, name: roster.roster.name }),
            onFailure: failed,
          }),
        )
    }),
  )
}

/** The invite link onto the clipboard, for pasting in chat: the whole line "Join with a link" accepts. */
export class CopyCode extends Command.Service<CopyCode>()('team-island/CopyCode', {
  args: { link: Schema.String },
  success: TeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ link }: { readonly link: string }): Effect.Effect<TeamMessage> =>
      copyText(link).pipe(
        Effect.flatMap(copied =>
          copied
            ? Effect.succeed<TeamMessage>(TeamMessage.Copied({ link }))
            : Effect.succeed<TeamMessage>(TeamMessage.Failed({ message: 'Could not copy the invite link — select it and copy it by hand.' })),
        ),
      ),
    ),
  )
}

/** `team.comments`: the comments the owner stores on one thread, oldest first. */
export class LoadComments extends Command.Service<LoadComments>()('team-island/LoadComments', {
  args: { thread: Schema.String },
  success: TeamMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread }: { readonly thread: string }) =>
        client
          .invoke(teamComments, { thread })
          .pipe(Effect.match({ onSuccess: answer => TeamMessage.CommentsLoaded({ thread, comments: [...answer.comments] }), onFailure: failed }))
    }),
  )
}

/** `team.comment`: a comment on the thread's owner, which the agent loop never reads. */
export class Comment extends Command.Service<Comment>()('team-island/Comment', {
  args: { thread: Schema.String, text: Schema.String },
  success: TeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, text }: { readonly thread: string; readonly text: string }) =>
        client.invoke(teamComment, { thread, text }).pipe(Effect.match({ onSuccess: () => TeamMessage.Commented({ thread }), onFailure: failed }))
    }),
  )
}

/** `team.visibility`: how much of one project or one thread the team sees; grants reconcile at once. */
export class SetLevel extends Command.Service<SetLevel>()('team-island/SetLevel', {
  args: { team: Schema.String, thread: Schema.optionalKey(Schema.String), project: Schema.optionalKey(Schema.String), level: TeamVisibilityLevel },
  success: TeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return (input: { readonly team: string; readonly thread?: string; readonly project?: string; readonly level: 'private' | 'team' | 'steerable' }) => {
        const target = input.thread === undefined ? (input.project === undefined ? undefined : { project: input.project }) : { thread: input.thread }
        if (target === undefined)
          return Effect.succeed<TeamMessage>(
            TeamMessage.Failed({ message: 'Visibility names neither a project nor a thread — set it from the team header or from a row.' }),
          )
        return client
          .invoke(teamVisibility, { team: input.team, level: input.level, ...target })
          .pipe(Effect.match({ onSuccess: () => TeamMessage.Changed(), onFailure: failed }))
      }
    }),
  )
}

/** `team.promote` and `team.demote`: the creator moves one member between admin and member. */
export class SetRole extends Command.Service<SetRole>()('team-island/SetRole', {
  args: { team: Schema.String, member: Schema.String, role: Schema.Literals(['admin', 'member']) },
  success: TeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ team, member, role }: { readonly team: string; readonly member: string; readonly role: 'admin' | 'member' }) =>
        (role === 'admin' ? client.invoke(teamPromote, { team, member }) : client.invoke(teamDemote, { team, member })).pipe(
          Effect.match({ onSuccess: () => TeamMessage.Changed(), onFailure: failed }),
        )
    }),
  )
}

/**
 * `team.pick`: the team this person last opened is remembered by the installation, not the browser, so `/team` in a
 * terminal and the panel on another device open on the same one (M39, D105).
 */
export class PickTeam extends Command.Service<PickTeam>()('team-island/PickTeam', {
  args: { team: Schema.String },
  success: TeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ team }: { readonly team: string }) =>
        client.invoke(teamPick, { team }).pipe(Effect.match({ onSuccess: () => TeamMessage.Picked(), onFailure: failed }))
    }),
  )
}

/** Remove asks a person first, in the page dialog: the member's grants are revoked at once. */
export class AskRemoveMember extends Command.Service<AskRemoveMember>()('team-island/AskRemoveMember', {
  args: { team: Schema.String, member: Schema.String, name: Schema.String },
  success: TeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const dialogs = yield* PageDialog

      return ({ team, member, name }: { readonly team: string; readonly member: string; readonly name: string }) =>
        askPerson<typeof TeamMessage.Type>(dialogs, {
          plugin: 'team',
          title: 'Remove this member?',
          body: `${name}: its grants are revoked at once and it stops seeing this team’s threads.`,
          confirmLabel: 'Remove',
          tone: 'danger',
          yes: TeamMessage.Confirmed({ team, member }),
          no: TeamMessage.Cancelled(),
          busy: message => TeamMessage.Failed({ message }),
        })
    }),
  )
}

/** `team.remove`: drops one member and revokes its grants; the user confirmed first. */
export class RemoveMember extends Command.Service<RemoveMember>()('team-island/RemoveMember', {
  args: { team: Schema.String, member: Schema.String },
  success: TeamMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ team, member }: { readonly team: string; readonly member: string }) =>
        client.invoke(teamRemove, { team, member, confirm: true }).pipe(Effect.match({ onSuccess: () => TeamMessage.Changed(), onFailure: failed }))
    }),
  )
}

/**
 * The Team page, rebuilt after Linear's Settings › Members, GitHub's organisation People page and Vercel's team invite
 * (r34): one team open at a time behind GitHub-style tabs, its repository and signature on one quiet line, Invite as the
 * page's one primary action, members as rows with an initial, a role and quiet row actions, the shared threads as rows
 * whose title opens the thread and whose visibility is one segmented control showing the current level, and joining
 * another team as a single line at the bottom. No pill buttons, no card per section.
 */
const styles = {
  team: css.class({ display: 'flex', flexDirection: 'column', gap: 2.5 }),
  /** The team's line: its repository, its roster version and whether its signature verifies here. */
  meta: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums', overflowWrap: 'anywhere' }),
  /** GitHub's repository tabs: one team open at a time, the open one underlined. */
  tabs: css.class({
    display: 'flex',
    gap: 2,
    minWidth: 0,
    overflowX: 'auto',
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  tab: css.class({
    boxSizing: 'border-box',
    minHeight: '32px',
    $raw: { marginBottom: '-1px' },
    paddingInline: 0.25,
    border: 0,
    borderBottomWidth: '2px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'transparent',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    '&[aria-pressed="true"]': { color: 'fg', borderBottomColor: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-2px' },
    phone: { minHeight: 'tap' },
  }),
  /** A member's initial, Linear's square avatar without a picture to show. */
  avatar: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    color: 'fg-muted',
    fontSize: 'sm',
    fontWeight: 'semibold',
    textTransform: 'uppercase',
  }),
  name: css.class({ fontWeight: 'medium', fontSize: 'md', color: 'fg', overflowWrap: 'anywhere' }),
  /** A member's address has no space to break at: it wraps inside its column instead of running under the role. */
  address: css.class({ overflowWrap: 'anywhere' }),
  role: css.class({ color: 'fg-muted', fontSize: 'sm', whiteSpace: 'nowrap' }),
  /** A row's facts, side by side: who, where and what runs now. */
  facts: css.class({ display: 'flex', flexWrap: 'wrap', columnGap: 1, rowGap: 0.25, margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  /** The thread title is the row's link (Linear's issue rows): quiet until hovered. */
  open: css.class({
    alignSelf: 'flex-start',
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    fontWeight: 'medium',
    textAlign: 'start',
    cursor: 'pointer',
    overflowWrap: 'anywhere',
    _hover: { textDecoration: 'underline' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '2px', borderRadius: 'xs' },
  }),
  /** A shared thread's head: what it is on the left, who sees it on the right; stacked on a phone. */
  feedHead: css.class({
    display: 'flex',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 1.5,
    minWidth: 0,
    phone: { flexDirection: 'column', alignItems: 'stretch' },
  }),
  sectionHead: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  /** A setting of the team on one line: its label, then its control. */
  setting: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 1.5, minWidth: 0 }),
  complete: css.class({ color: 'warning-ink', fontSize: 'sm' }),
  code: css.class({
    boxSizing: 'border-box',
    flex: '1 1 0',
    minWidth: 0,
    minHeight: '32px',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    fontFamily: 'mono',
    fontSize: 'sm',
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '0', borderColor: 'accent' },
    phone: { minHeight: 'tap', fontSize: 'base' },
  }),
  comments: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingLeft: 1.5,
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
  }),
  comment: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, fontSize: 'sm' }),
  author: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  /** A comment's author line: their picture, once read (M37), then the name. */
  byline: css.class({ display: 'flex', alignItems: 'center', gap: 0.5, minWidth: 0 }),
  draft: css.class({
    boxSizing: 'border-box',
    fontFamily: 'sans',
    fontSize: 'sm',
    width: '100%',
    minHeight: '44px',
    paddingInline: 1,
    paddingBlock: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
  }),
  /** Who watches a row right now: a dot and a count, never the names. */
  watching: css.class({ display: 'inline-flex', alignItems: 'center', gap: 0.5, color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums' }),
  dot: css.class({ display: 'inline-block', width: '8px', height: '8px', borderRadius: 'full', backgroundColor: 'accent', flexShrink: 0 }),
  /** A link a person pastes or copies: the field and its button on one line, stacked on a phone. */
  inline: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, phone: { flexDirection: 'column', alignItems: 'stretch' } }),
  /** The invite just minted: Vercel's invite link box, the link and Copy on one line. */
  invite: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
  }),
}

const TeamModel = Schema.Struct({
  teams: Schema.Array(TeamView),
  rows: Schema.Array(TeamFeedRow),
  problems: Schema.Array(TeamFeedProblem),
  invite: Schema.NullOr(Invite),
  commentsOf: Schema.String,
  comments: Schema.Array(TeamComment),
  draft: Schema.String,
  /** The owner whose rows are shown (`p.team.owner`); `''` means every teammate. */
  filter: Schema.String,
  /** The team the panel shows (`p.team.picked`); `''` means the first one this installation is in. */
  selected: Schema.String,
  /** What sits in the join field, unparsed. */
  link: Schema.String,
  copied: Schema.String,
  notice: Schema.String,
  error: Schema.String,
  received: Schema.Boolean,
  busy: Schema.Boolean,
  /** The shown roster's profile pictures from its last read, by `ProfilePictures.keyOf`; a member without one keeps the initial. */
  faces: Schema.Record(Schema.String, Schema.String),
})

type TeamModel = typeof TeamModel.Type
type TeamRow = typeof TeamFeedRow.Type
type MemberRow = typeof TeamMember.Type

const TeamDef = Html.component({ name: 'Team', model: TeamModel, message: TeamMessage, events: IslandEvents })

/** `2026-12-03 18:02` in UTC: when the invite code stops working. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

const levels = [
  { level: 'private', label: 'Private' },
  { level: 'team', label: 'Team' },
  { level: 'steerable', label: 'Steerable' },
] as const

/**
 * Who sees a thread or a project, as one segmented control (DSH's): the current level is the pressed segment, so the
 * control says the state it changes. A project's level is not read back, so none of its segments is pressed.
 */
const levelControl = (
  h: H,
  options: {
    readonly team: string
    readonly thread: string | null
    readonly project: string | null
    readonly current: string | null
    readonly busy: boolean
    readonly label: string
  },
) =>
  h.div
    .attr('role', 'group')
    .attr('aria-label', options.label)
    .class(panelClasses.segmented)
    .children(
      ...levels.map(each =>
        h.button
          .attr('type', 'button')
          .attr('data-level', each.level)
          .attr('aria-pressed', String(options.current === each.level))
          .attr('disabled', options.busy ? '' : undefined)
          .class(panelClasses.segment)
          .on('click', TeamMessage.ClickedLevel({ team: options.team, level: each.level, thread: options.thread, project: options.project }))
          .children(each.label),
      ),
    )

/**
 * The person whose profile picture a member wears (M31), only where the roster says who it is without a guess: this
 * installation's own row is a person of this installation; every other row is the participant of the installation it
 * names, which this one knows only once that peer announced its profile here. Its own row is the one `team.list` names as
 * `self` (M37), or on a team it created the owner's; a server before M37 does not say which row of a joined team is its
 * own, so that row is read as a peer's and finds no picture.
 */
export const memberPerson = (team: TeamView, member: MemberRow): Person =>
  member.installation === (team.self ?? (team.own ? ownerOf(team.signed.roster.team) : undefined))
    ? { id: member.participant, installation: null }
    : { id: member.participant, installation: member.installation }

/**
 * The person whose picture a comment shows (M37): its author on the installation the answer places them, or none for a
 * comment the answer does not place (left before M37, or read from an owner that does not say), never a guess.
 */
const commentPerson = (comment: TeamComment): Person | undefined =>
  comment.installation === undefined ? undefined : { id: comment.author, installation: comment.installation }

/** The picture read for `person`, if any: none for a comment that names no person. */
const faceOf = (model: TeamModel, person: Person | undefined): string | undefined =>
  person === undefined ? undefined : model.faces[ProfilePictures.keyOf(person)]

/** One member: an initial (their picture over it once read), the name and address, the role, and the creator's actions. */
const memberView = TeamDef.fragment((h, model: TeamModel, team: TeamView, member: MemberRow) => {
  const owner = team.own && member.installation === ownerOf(team.signed.roster.team)
  return h.li
    .key(member.installation)
    .class(panelClasses.row)
    .attr('data-member', member.installation)
    .children(
      h.span
        .class(classes(styles.avatar, ProfilePictures.styles.holder))
        .attr('aria-hidden', 'true')
        .attr('data-member-face', '')
        .children(member.name.slice(0, 1), ...ProfilePictures.photo(h, model.faces[ProfilePictures.keyOf(memberPerson(team, member))])),
      h.div
        .class(panelClasses.rowMain)
        .children(h.span.class(styles.name).children(member.name), h.span.class(classes(panelClasses.mono, styles.address)).children(member.url)),
      h.span.class(styles.role).children(`${member.role}${owner ? ' · owner' : ''}`),
      team.own &&
        !owner &&
        h.div.class(panelClasses.rowActions).children(
          Button(h, {
            props: { type: 'button', disabled: model.busy },
            onPress: TeamMessage.ClickedRole({
              team: team.signed.roster.team,
              member: member.installation,
              role: member.role === 'member' ? 'admin' : 'member',
            }),
          })
            .attr('data-member-action', member.role === 'member' ? 'promote' : 'demote')
            .class(buttonClasses.ghostSm)
            .children(member.role === 'member' ? 'Make admin' : 'Make member'),
          Button(h, {
            props: { type: 'button', disabled: model.busy },
            onPress: TeamMessage.ClickedRemove({ team: team.signed.roster.team, member: member.installation, name: member.name }),
          })
            .attr('data-member-action', 'remove')
            .class(buttonClasses.dangerGhost)
            .children('Remove'),
        ),
    )
})

/** One team: its line, its members, the level its project is shared at, and the invite just minted. */
const teamView = TeamDef.fragment((h, model: TeamModel, team: TeamView) =>
  h.div
    .key(team.signed.roster.team)
    .attr('data-team', team.signed.roster.team)
    .class(styles.team)
    .children(
      h.p.class(styles.meta).children(`${team.signed.roster.repoKey} · v${team.signed.roster.version} · ${team.verified ? 'verified' : 'unverified'}`),
      model.invite !== null &&
        model.invite.team === team.signed.roster.team &&
        inviteView(h, { link: inviteLink(model.invite, served()), expiresAt: model.invite.expiresAt }),
      h.section.class(panelClasses.section).children(
        h.div
          .class(styles.sectionHead)
          .children(
            h.h2.class(panelClasses.sectionTitle).children('Members ', h.span.class(panelClasses.count).children(String(team.signed.roster.members.length))),
          ),
        h.ul
          .attr('data-team-roster', team.signed.roster.team)
          .class(panelClasses.list)
          .children(...team.signed.roster.members.map(member => memberView(h, model, team, member))),
      ),
      team.project !== null &&
        h.div.class(styles.setting).children(
          h.span.class(panelClasses.sectionTitle).children('Project visibility'),
          levelControl(h, {
            team: team.signed.roster.team,
            project: team.project,
            thread: null,
            current: null,
            busy: model.busy,
            label: 'Project visibility',
          }),
        ),
    ),
)

/** The thread's comments, its one comment box and its button, under the row. */
const commentsView = TeamDef.fragment((h, model: TeamModel, row: TeamRow) =>
  h.div
    .attr('data-comments', row.thread)
    .class(styles.comments)
    .children(
      model.commentsOf === row.thread &&
        model.comments.length === 0 &&
        h.p.class(settingsNote).children('No comment yet: a comment stays here, and the agent never reads it.'),
      ...(model.commentsOf === row.thread ? model.comments : []).map(comment =>
        h.div
          .key(comment.id)
          .attr('data-comment', comment.id)
          .class(styles.comment)
          .children(
            h.span
              .class(styles.byline)
              .children(ProfilePictures.face(h, faceOf(model, commentPerson(comment))), h.span.class(styles.author).children(comment.author)),
            h.span.children(comment.text),
          ),
      ),
      h.textarea
        .attr('aria-label', 'Comment')
        .attr('placeholder', 'Leave a note for the owner')
        .value(model.commentsOf === row.thread ? model.draft : '')
        .on('input', ({ value }) => TeamMessage.Drafted({ text: value }))
        .class(styles.draft),
      h.div.children(
        Button(h, { props: { type: 'button', disabled: model.busy || model.draft.trim() === '' }, onPress: TeamMessage.ClickedComment({ thread: row.thread }) })
          .attr('data-action', 'comment')
          .class(buttonClasses.secondarySm)
          .children('Comment'),
      ),
    ),
)

/** One teammate's thread: its title opens it, then who owns it, where and what runs; its level and its comments. */
const feedRowView = TeamDef.fragment((h, model: TeamModel, row: TeamRow) =>
  h.li
    .key(row.thread)
    .class(classes(panelClasses.row, panelClasses.rowStack))
    .attr('data-feed-row', row.thread)
    .children(
      h.div.class(styles.feedHead).children(
        h.div.class(panelClasses.rowMain).children(
          Link.on(h.button.attr('type', 'button').attr('data-action', 'open').class(styles.open), {
            as: 'button',
            activate: intent => TeamMessage.ClickedOpen({ thread: row.thread, intent }),
          }).children(row.title),
          h.p
            .class(styles.facts)
            .children(h.span.children(`${row.owner} · ${levelOf(row.level)}`), h.span.children(`${row.project} · ${runOf(row)}`), ...watchingView(h, row)),
        ),
        levelControl(h, { team: row.team, thread: row.thread, project: null, current: row.level, busy: model.busy, label: 'Who sees this thread' }),
      ),
      h.div.children(
        Button(h, { props: { type: 'button' }, onPress: TeamMessage.ClickedComments({ thread: row.thread }) })
          .attr('data-action', 'comments')
          .attr('aria-expanded', String(model.commentsOf === row.thread))
          .class(buttonClasses.ghostSm)
          .children(model.commentsOf === row.thread ? 'Hide comments' : 'Comments'),
      ),
      (model.commentsOf === row.thread || model.draft !== '') && commentsView(h, model, row),
    ),
)

/**
 * Who watches a row right now, counted on the installation that hosts it: a dot and a count, never the names. Nobody
 * watching draws nothing, so a quiet row stays one line.
 */
const watchingView = (h: H, row: TeamRow) =>
  row.watchers === 0
    ? []
    : [
        h.span
          .attr('data-watchers', String(row.watchers))
          .attr('data-attended', row.attended ? 'yes' : 'no')
          .class(styles.watching)
          .children(h.span.class(styles.dot).attr('aria-hidden', 'true'), `${row.watchers} watching`),
      ]

/**
 * The invite as the one line a teammate pastes: the whole link (team, this installation's address and the code) is what
 * "Join with a link" accepts, so the code alone is never what is copied.
 */
const inviteView = (h: H, invite: { readonly link: string; readonly expiresAt: number }) =>
  h.div
    .attr('data-invite-code', invite.link)
    .class(styles.invite)
    .children(
      h.span.class(styles.meta).children(`Paste it to your teammate before ${moment(invite.expiresAt)}.`),
      h.div.class(styles.inline).children(
        h.input.attr('readonly', '').attr('aria-label', 'Invite link').value(invite.link).class(styles.code),
        Button(h, { props: { type: 'button' }, onPress: TeamMessage.ClickedCopy({ link: invite.link }) })
          .attr('data-action', 'copy-code')
          .class(buttonClasses.secondarySm)
          .children('Copy'),
      ),
    )

/** The link a teammate sent and the one button that joins it, on one line: `team.join` answers the signed roster. */
const joinView = (h: H, model: TeamModel, title: string) =>
  h.section
    .attr('data-join', '')
    .class(panelClasses.section)
    .children(
      h.h2.class(panelClasses.sectionTitle).children(title),
      h.div.class(styles.inline).children(
        h.input
          .attr('aria-label', 'Join with a link')
          .attr('placeholder', 'notre://…/team/…?at=https://…#code=…')
          .attr('type', 'url')
          .value(model.link)
          .on('input', ({ value }) => TeamMessage.Linked({ text: value }))
          .class(styles.code),
        Button(h, { props: { type: 'button', disabled: model.busy || model.link.trim() === '' }, onPress: TeamMessage.Joining() })
          .attr('data-action', 'join')
          .class(buttonClasses.secondarySm)
          .children('Join'),
      ),
    )

/** The owners the visible rows name, in the order they appear: the author filter's buttons. */
const ownersOf = (rows: ReadonlyArray<TeamRow>): ReadonlyArray<string> => {
  const owners: Array<string> = []
  for (const row of rows) if (!owners.includes(row.owner)) owners.push(row.owner)
  return owners
}

/**
 * The team the panel shows: the one the URL names, else the one this person picked last (`team.list` marks it), else the
 * first this installation is in. A picker implies one team at a time, and a team that is no longer in the list (left
 * elsewhere) falls back rather than showing an empty panel.
 */
const shownOf = (teams: ReadonlyArray<TeamView>, selected: string): TeamView | undefined =>
  teams.find(candidate => candidate.signed.roster.team === selected) ?? teams.find(candidate => candidate.picked === true) ?? teams[0]

/** Quiet text tabs (GitHub's): the teams of this installation, or the owners whose threads the list keeps. */
const tabsView = (
  h: H,
  options: {
    readonly label: string
    readonly marker: string
    readonly items: ReadonlyArray<{ readonly id: string; readonly label: string; readonly open: boolean; readonly message: TeamMessage }>
  },
) =>
  h.div
    .attr(options.marker, '')
    .attr('role', 'group')
    .attr('aria-label', options.label)
    .class(styles.tabs)
    .children(
      ...options.items.map(item =>
        h.button
          .attr('type', 'button')
          .attr(`${options.marker === 'data-team-picker' ? 'data-team-choice' : 'data-filter'}`, item.id)
          .attr('aria-pressed', String(item.open))
          .class(styles.tab)
          .on('click', item.message)
          .children(item.label),
      ),
    )

export const TeamNoDeps = TeamDef.make({
  init: $ =>
    $.set({
      received: false,
      teams: [],
      rows: [],
      problems: [],
      invite: null,
      commentsOf: '',
      comments: [],
      draft: '',
      filter: '',
      selected: '',
      link: '',
      copied: '',
      notice: '',
      error: '',
      busy: false,
      faces: {},
    }).run(
      teamUrl.load(values => TeamMessage.FilteredByUrl(values)),
      LoadTeam.make(),
    ),
  update: {
    // A reload never clears the error: a hint shown while it was in flight (Join pressed meanwhile) stays until an action.
    Loaded: ($, { teams, rows, problems }) => $.evolve({ received: true, teams, rows, problems, busy: false }),
    Invited: ($, { team, code, expiresAt }) =>
      $.evolve({ invite: { team, code, expiresAt }, busy: false, error: '', notice: 'Invite code minted: it works once and is shown here only.' }),
    Copied: ($, { link }) => $.evolve({ copied: link, notice: 'Invite link copied.' }),
    ClickedInvite: ($, { team }) => $.evolve({ busy: true, error: '', notice: '' }).run(InviteCode.make({ team })),
    ClickedCopy: ($, { link }) => $.run(CopyCode.make({ link })),
    ClickedFilter: ($, { owner }) => $.evolve({ filter: owner }).run(teamUrl.save({ owner })),
    FilteredByUrl: ($, { owner, picked }) => $.evolve({ filter: owner, selected: picked }),
    // A team's rows are its own: the owner the previous team was narrowed to is cleared, or the new one looks empty, and
    // the comments open on its row close with it. The link keeps this panel's pick; `team.pick` keeps the person's.
    ClickedTeam: ($, { team }) =>
      $.evolve({ selected: team, filter: '', commentsOf: '', comments: [], draft: '' }).run(teamUrl.save({ picked: team, owner: '' }), PickTeam.make({ team })),
    Picked: $ => $.evolve({}),
    Linked: ($, { text }) => $.evolve({ link: text, error: '' }),
    Joining: $ => {
      const parsed = parseLink($.model.link)
      if ('hint' in parsed) return $.evolve({ error: parsed.hint, notice: '' })
      return $.evolve({ busy: true, error: '', notice: '' }).run(JoinWithLink.make(parsed))
    },
    // A join opens the team it landed in, so the panel shows the roster that just arrived, and the link keeps it. Its
    // rows are its own too: the owner the team before it was narrowed to is cleared, or the new one looks empty.
    Joined: ($, { team, name }) =>
      $.evolve({ busy: false, link: '', selected: team, filter: '', notice: `Joined ${name}.` }).run(
        teamUrl.save({ picked: team, owner: '' }),
        LoadTeam.make(),
      ),
    // The one upward event an island has: the shell opens the row's thread in its own panel.
    ClickedOpen: ($, { thread, intent }) =>
      $.emit(
        IslandEvents.OpenPanel(
          intent === 'newTab'
            ? { kind: threadKind, params: { threadId: thread }, background: true }
            : intent === 'split'
              ? { kind: threadKind, params: { threadId: thread }, beside: true }
              : { kind: threadKind, params: { threadId: thread } },
        ),
      ),
    ClickedComments: ($, { thread }) => {
      if ($.model.commentsOf === thread) return $.evolve({ commentsOf: '', comments: [], draft: '' })
      return $.evolve({ commentsOf: thread, comments: [], draft: '' }).run(LoadComments.make({ thread }))
    },
    CommentsLoaded: ($, { thread, comments }) => ($.model.commentsOf === thread ? $.evolve({ comments }) : $.evolve({})),
    Drafted: ($, { text }) => $.evolve({ draft: text }),
    ClickedComment: ($, { thread }) => {
      const text = $.model.draft.trim()
      if (text === '') return $.evolve({})
      return $.evolve({ busy: true, error: '' }).run(Comment.make({ thread, text }))
    },
    Commented: ($, { thread }) => $.evolve({ busy: false, draft: '', notice: 'Comment left on the owner’s thread.' }).run(LoadComments.make({ thread })),
    ClickedLevel: ($, { team, thread, project, level }) => {
      const scope = thread === null ? (project === null ? undefined : { project }) : { thread }
      if (scope === undefined) return $.evolve({})
      return $.evolve({ busy: true, error: '', notice: '' }).run(SetLevel.make({ team, level, ...scope }))
    },
    ClickedRole: ($, { team, member, role }) => $.evolve({ busy: true, error: '', notice: '' }).run(SetRole.make({ team, member, role })),
    ClickedRemove: ($, { team, member, name }) => $.evolve({ error: '' }).run(AskRemoveMember.make({ team, member, name })),
    Cancelled: $ => $.evolve({}),
    Confirmed: ($, { team, member }) => $.evolve({ busy: true, error: '' }).run(RemoveMember.make({ team, member })),
    Changed: $ => $.evolve({ busy: false, error: '', notice: 'Team updated.' }).run(LoadTeam.make()),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    // Each read is the whole answer for the shown roster: a picture removed since the last one goes.
    Faces: ($, { pictures }) => $.evolve({ faces: pictures }),
  },
  subscriptions: ({ model }) => {
    // The shown team's faces and the open comments' authors, read for those people: other people read their own.
    const shown = shownOf(model.teams, model.selected)
    const members = shown === undefined ? [] : shown.signed.roster.members.map(member => memberPerson(shown, member))
    const authors = model.comments.flatMap(comment => commentPerson(comment) ?? [])
    const people = [...new Map([...members, ...authors].map(person => [ProfilePictures.keyOf(person), person] as const)).values()]
    return [
      // Whose rows the feed shows is what a link carries, so Back and Forward are that choice again.
      Subscription.make('teamUrl', teamUrl.changes.pipe(Stream.map(values => TeamMessage.FilteredByUrl(values)))),
      people.length !== 0 && ProfilePictures.watch(people, pictures => TeamMessage.Faces({ pictures })),
    ]
  },
  view: (h, model) => {
    const teams = model.teams
    const shown = shownOf(teams, model.selected)
    const shared = shown === undefined ? model.rows : model.rows.filter(row => row.team === shown.signed.roster.team)
    const rows = model.filter === '' ? shared : shared.filter(row => row.owner === model.filter)
    return h.section
      .attr('id', 'team-panel')
      .attr('data-panel-page', '')
      .attr('aria-busy', String(model.busy))
      .class(classes(panelClasses.pageLane, phoneTargets))
      .children(
        PanelParts.header(h, {
          title: shown === undefined ? 'Team' : shown.signed.roster.name,
          actions:
            shown !== undefined && shown.own
              ? [
                  Button(h, { props: { type: 'button', disabled: model.busy }, onPress: TeamMessage.ClickedInvite({ team: shown.signed.roster.team }) })
                    .attr('data-invite', shown.signed.roster.team)
                    .class(buttonClasses.primarySm)
                    .children('Invite'),
                ]
              : [],
        }),
        model.error === '' ? h.p.attr('id', 'team-error') : PanelParts.error(h, { message: model.error, id: 'team-error' }),
        model.notice !== '' && h.p.attr('id', 'team-notice').attr('role', 'status').class(panelClasses.notice).children(model.notice),
        !model.received
          ? model.error === ''
            ? PanelParts.loading(h, { label: 'Reading team', marker: 'data-team-loading' })
            : []
          : teams.length === 0
            ? [
                // A joiner has no team yet: the link a teammate sent is the other way in.
                model.error === ''
                  ? h.div.attr('id', 'team-empty').children(
                      PanelParts.empty(h, {
                        icon: panelIcons.users,
                        title: 'No team yet',
                        text: 'Make one for a repository with a remote from a terminal with notre team create, then its invite code adds your teammates — or join one with the link a teammate sent.',
                      }),
                    )
                  : null,
                joinView(h, model, 'Join with a link'),
              ]
            : [
                // Several teams on one installation: one of them open at a time, the link's `?team=` or else the person's last pick
                // (`team.pick`, D105), so a reload or another device opens on the team they work in.
                teams.length < 2
                  ? null
                  : tabsView(h, {
                      label: 'Teams',
                      marker: 'data-team-picker',
                      items: teams.map(candidate => ({
                        id: candidate.signed.roster.team,
                        label: candidate.signed.roster.name,
                        open: candidate === shown,
                        message: TeamMessage.ClickedTeam({ team: candidate.signed.roster.team }),
                      })),
                    }),
                shown === undefined ? null : teamView(h, model, shown),
                h.section.class(panelClasses.section).children(
                  h.div
                    .class(styles.sectionHead)
                    .children(
                      h.h2.class(panelClasses.sectionTitle).children('Shared threads ', h.span.class(panelClasses.count).children(String(shared.length))),
                    ),
                  shared.length === 0
                    ? h.p
                        .attr('data-feed-empty', '')
                        .class(panelClasses.note)
                        .children('No thread shared with the team yet: set one to Team or Steerable from its thread menu.')
                    : tabsView(h, {
                        label: 'Owner',
                        marker: 'data-feed-owners',
                        items: [
                          { id: 'everyone', label: 'Everyone', open: model.filter === '', message: TeamMessage.ClickedFilter({ owner: '' }) },
                          ...ownersOf(shared).map(owner => ({
                            id: owner,
                            label: owner,
                            open: model.filter === owner,
                            message: TeamMessage.ClickedFilter({ owner }),
                          })),
                        ],
                      }),
                  model.problems.length !== 0 &&
                    h.ul
                      .attr('data-feed-problems', '')
                      .class(panelClasses.list)
                      .children(
                        ...model.problems.map(problem =>
                          h.li
                            .key(`${problem.member}:${problem.problem}`)
                            .class(classes(panelClasses.row, panelClasses.rowStack))
                            .children(
                              h.span.class(styles.name).children(`${problem.member} did not answer`),
                              h.p.class(styles.facts).children(problem.problem),
                              h.p.class(styles.complete).children(problem.hint),
                            ),
                        ),
                      ),
                  shared.length !== 0 &&
                    h.ul
                      .attr('data-feed', '')
                      .class(panelClasses.list)
                      .children(...rows.map(row => feedRowView(h, model, row))),
                  shared.length > 0 &&
                    rows.length === 0 &&
                    h.p.attr('data-feed-filtered-empty', '').class(panelClasses.note).children(`Nothing from ${model.filter} right now.`),
                ),
                joinView(h, model, 'Join another team'),
              ],
      )
  },
})

/** What the panel tells the shell: the thread a feed row opens, in its own panel. */
export const TeamEvents = IslandEvents

/** Team on Effect UI: its Commands read and write through the page's connection, provided by the island. */
export const Team = TeamNoDeps.pipe(
  Component.provide([
    LoadTeam.layer,
    InviteCode.layer,
    JoinWithLink.layer,
    CopyCode.layer,
    LoadComments.layer,
    Comment.layer,
    SetLevel.layer,
    SetRole.layer,
    RemoveMember.layer,
    PickTeam.layer,
    AskRemoveMember.layer.pipe(Layer.provide(PageDialog.layer)),
  ]),
)

export default { component: Team, events: TeamEvents } satisfies IslandModule
