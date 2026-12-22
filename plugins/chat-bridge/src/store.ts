import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { type Migration } from '@notrecode/storage'
import { Effect, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import {
  type ChatBinding,
  ChatBridgeStorageFailed,
  ChatCatchUpOffer,
  type ChatChannel,
  ChatChannelMode,
  type ChatLink,
  ChatLinkStatus,
  ChatGuestRights,
  type ChatPause,
  type ChatRoute,
} from './contracts.ts'

export const migrations: ReadonlyArray<Migration> = [
  {
    id: '001-chat-bridge',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE chat_bindings (
          thread TEXT PRIMARY KEY,
          platform TEXT NOT NULL,
          place TEXT NOT NULL,
          url TEXT NOT NULL,
          name TEXT NOT NULL,
          created_by TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          UNIQUE (platform, place)
        )`,
        // One row per relayed message, either way: a Gateway replay or a second observer posts it once.
        sql`CREATE TABLE chat_relays (key TEXT PRIMARY KEY, claimed_at INTEGER NOT NULL)`,
      ),
    ),
  },
  {
    /** What the owner's turns from chat run on (one nullable column each, the thread default when null), and the channel. */
    id: '002-chat-bridge-route',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`ALTER TABLE chat_bindings ADD COLUMN route_model TEXT`,
        Effect.andThen(
          sql`ALTER TABLE chat_bindings ADD COLUMN route_effort TEXT`,
          Effect.andThen(
            sql`ALTER TABLE chat_bindings ADD COLUMN route_agent TEXT`,
            Effect.andThen(
              sql`ALTER TABLE chat_bindings ADD COLUMN channel TEXT NOT NULL DEFAULT ''`,
              sql`ALTER TABLE chat_bindings ADD COLUMN guild TEXT NOT NULL DEFAULT ''`,
            ),
          ),
        ),
      ),
    ),
  },
  {
    /** Pauses of the bridge's answers: one row per thread, channel, or everything (`scope = 'all'`, empty target). */
    id: '003-chat-bridge-pauses',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE chat_pauses (
        scope TEXT NOT NULL,
        target TEXT NOT NULL,
        paused_by TEXT NOT NULL,
        paused_at INTEGER NOT NULL,
        until INTEGER,
        PRIMARY KEY (scope, target)
      )`.pipe(Effect.asVoid),
    ),
  },
  {
    id: '004-chat-bridge-catch-up',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`ALTER TABLE chat_bindings ADD COLUMN last_seen TEXT`,
        sql`CREATE TABLE chat_catch_up (thread TEXT PRIMARY KEY, through TEXT NOT NULL, count INTEGER NOT NULL)`,
      ).pipe(Effect.asVoid),
    ),
  },
  {
    /** The channels a person added or set up, with each one's profile, mode and project; the configured one has a row once set. */
    id: '005-chat-bridge-channels',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE chat_channels (
        channel TEXT PRIMARY KEY,
        guild TEXT NOT NULL,
        name TEXT NOT NULL,
        guild_name TEXT NOT NULL,
        profile TEXT,
        mode TEXT NOT NULL DEFAULT 'threads',
        project TEXT,
        added_by TEXT,
        added_at INTEGER
      )`.pipe(Effect.asVoid),
    ),
  },
  {
    /** The links a links channel tracked: one row per entry file, so a verdict can only name an entry the bridge wrote. */
    id: '006-chat-bridge-links',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE chat_links (
        project TEXT NOT NULL,
        entry TEXT NOT NULL,
        url TEXT NOT NULL,
        thread TEXT NOT NULL,
        platform TEXT NOT NULL,
        posted_by TEXT NOT NULL,
        posted_at INTEGER NOT NULL,
        status TEXT NOT NULL,
        reason TEXT,
        summary TEXT,
        PRIMARY KEY (project, entry)
      )`.pipe(Effect.asVoid),
    ),
  },
  {
    /** The digest of the call each posted approval button was shown for: a press answers that call only, never another. */
    id: '007-chat-bridge-approval-buttons',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`CREATE TABLE chat_approval_buttons (
        run TEXT NOT NULL,
        key TEXT NOT NULL,
        digest TEXT NOT NULL,
        posted_at INTEGER NOT NULL,
        PRIMARY KEY (run, key)
      )`.pipe(Effect.asVoid),
    ),
  },
  {
    /** Messages the bridge has to post into chat: a failed post stays here and is retried with backoff, never rerun. */
    id: '008-chat-bridge-outbox',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE chat_outbox (
          message_id TEXT PRIMARY KEY,
          thread TEXT NOT NULL,
          place TEXT NOT NULL,
          text TEXT NOT NULL,
          created_at INTEGER NOT NULL,
          attempts INTEGER NOT NULL DEFAULT 0,
          next_at INTEGER NOT NULL,
          settled_at INTEGER
        )`,
        sql`CREATE INDEX chat_outbox_due ON chat_outbox (settled_at, next_at)`,
      ).pipe(Effect.asVoid),
    ),
  },
  {
    /**
     * Multiplayer M45 (D116): who a mirrored thread admits as a guest (one row while it is on, so off is the absence of a
     * row), each person admitted once (a share the owner revoked is never minted again), and the plan a link's verdict
     * was drafted into. Additive: no existing row or column changes.
     */
    id: '009-chat-bridge-guests-m45',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      Effect.andThen(
        sql`CREATE TABLE chat_guest_settings (
          thread TEXT PRIMARY KEY,
          rights TEXT NOT NULL,
          set_by TEXT NOT NULL,
          set_at INTEGER NOT NULL
        )`,
        Effect.andThen(
          sql`CREATE TABLE chat_guests (
            thread TEXT NOT NULL,
            platform TEXT NOT NULL,
            user TEXT NOT NULL,
            name TEXT NOT NULL,
            rights TEXT NOT NULL,
            admitted_at INTEGER NOT NULL,
            PRIMARY KEY (thread, platform, user)
          )`,
          sql`ALTER TABLE chat_links ADD COLUMN plan TEXT`,
        ),
      ).pipe(Effect.asVoid),
    ),
  },
  {
    /**
     * Multiplayer M57 (D140): the picture a guest's profile holds, by the platform's key for it, written only once
     * `participants.setFor` took the bytes. Empty until then, so a failed try is tried again on the next post. Additive.
     */
    id: '010-chat-bridge-avatar-m57',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
      sql`ALTER TABLE chat_guests ADD COLUMN avatar TEXT NOT NULL DEFAULT ''`.pipe(Effect.asVoid),
    ),
  },
  {
    /**
     * Multiplayer M59 (D145): the platform a listened channel is on, so with Discord and Slack bridged together each
     * listener is handed only its own channels. Null for a channel added before: its id says whose it is.
     * Additive.
     */
    id: '011-chat-bridge-channel-platform-m59',
    run: Effect.flatMap(Effect.service(SqlClient.SqlClient), sql => sql`ALTER TABLE chat_channels ADD COLUMN platform TEXT`.pipe(Effect.asVoid)),
  },
]

const GuestSettingRow = Schema.Struct({ rights: ChatGuestRights, set_by: Schema.String })
const decodeGuestSettings = Schema.decodeUnknownEffect(Schema.Array(GuestSettingRow))
const decodeAdmitted = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ user: Schema.String, name: Schema.String, rights: Schema.String, avatar: Schema.String })),
)

const OutboxRow = Schema.Struct({
  message_id: Schema.String,
  thread: Schema.String,
  place: Schema.String,
  text: Schema.String,
  created_at: Schema.Int,
  attempts: Schema.Int,
  next_at: Schema.Int,
})
const decodeOutbox = Schema.decodeUnknownEffect(Schema.Array(OutboxRow))

/** One message waiting to be posted into chat, with how many attempts failed and when the next one is due. */
export interface OutboxEntry {
  readonly messageId: string
  readonly thread: string
  readonly place: string
  readonly text: string
  readonly at: number
  readonly attempts: number
  readonly nextAt: number
}

const BindingRow = Schema.Struct({
  thread: Schema.String,
  platform: Schema.String,
  place: Schema.String,
  url: Schema.String,
  name: Schema.String,
  created_by: Schema.String,
  created_at: Schema.Int,
  last_seen: Schema.NullOr(Schema.String),
  route_model: Schema.NullOr(Schema.String),
  route_effort: Schema.NullOr(ReasoningEffort),
  route_agent: Schema.NullOr(Schema.String),
  channel: Schema.String,
  guild: Schema.String,
})
const decodeBindings = Schema.decodeUnknownEffect(Schema.Array(BindingRow))
const decodeOffers = Schema.decodeUnknownEffect(Schema.Array(ChatCatchUpOffer))
const Claimed = Schema.Array(Schema.Struct({ key: Schema.String }))
const decodeClaimed = Schema.decodeUnknownEffect(Claimed)
const PauseRow = Schema.Struct({
  scope: Schema.Literals(['thread', 'channel', 'all']),
  target: Schema.String,
  paused_by: Schema.String,
  paused_at: Schema.Int,
  until: Schema.NullOr(Schema.Int),
})
const decodePauses = Schema.decodeUnknownEffect(Schema.Array(PauseRow))
const ChannelRow = Schema.Struct({
  channel: Schema.String,
  guild: Schema.String,
  name: Schema.String,
  guild_name: Schema.String,
  profile: Schema.NullOr(Schema.String),
  mode: ChatChannelMode,
  project: Schema.NullOr(Schema.String),
  added_by: Schema.NullOr(Schema.String),
  added_at: Schema.NullOr(Schema.Int),
  platform: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const decodeChannels = Schema.decodeUnknownEffect(Schema.Array(ChannelRow))

const LinkRow = Schema.Struct({
  project: Schema.String,
  entry: Schema.String,
  url: Schema.String,
  thread: Schema.String,
  platform: Schema.String,
  posted_by: Schema.String,
  posted_at: Schema.Int,
  status: ChatLinkStatus,
  reason: Schema.NullOr(Schema.String),
  summary: Schema.NullOr(Schema.String),
  plan: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
const decodeLinks = Schema.decodeUnknownEffect(Schema.Array(LinkRow))
const decodeDigests = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ digest: Schema.String })))
const linkOf = (row: typeof LinkRow.Type): ChatLink => ({
  entry: row.entry,
  project: row.project,
  url: row.url,
  thread: row.thread,
  platform: row.platform,
  postedBy: row.posted_by,
  postedAt: row.posted_at,
  status: row.status,
  reason: row.reason,
  summary: row.summary,
  ...(row.plan === undefined || row.plan === null ? {} : { plan: row.plan }),
})

/** One stored channel row, before the plugin says whether it is the configured one. */
export type StoredChannel = Omit<ChatChannel, 'configured'>

const channelOf = (row: typeof ChannelRow.Type): StoredChannel => ({
  channel: row.channel,
  guild: row.guild,
  name: row.name,
  guildName: row.guild_name,
  profile: row.profile,
  mode: row.mode,
  project: row.project,
  addedBy: row.added_by,
  addedAt: row.added_at,
  ...(row.platform === undefined || row.platform === null ? {} : { platform: row.platform }),
})

const pauseOf = (row: typeof PauseRow.Type): ChatPause => ({
  scope: row.scope,
  target: row.scope === 'all' ? null : row.target,
  pausedBy: row.paused_by,
  pausedAt: row.paused_at,
  until: row.until,
})

const bindingOf = (row: typeof BindingRow.Type): ChatBinding => ({
  thread: row.thread,
  platform: row.platform,
  place: row.place,
  channel: row.channel,
  guild: row.guild,
  url: row.url,
  name: row.name,
  createdBy: row.created_by,
  createdAt: row.created_at,
  lastSeen: row.last_seen,
  route: { model: row.route_model, effort: row.route_effort, agent: row.route_agent },
})

const failure = (what: string) => (cause: unknown) =>
  new ChatBridgeStorageFailed({ message: `${what}: ${String(cause)}`, hint: 'Check the installation database with `notre doctor`, then retry.' })

/**
 * The bridge's tables; no other plugin reads them. `platform` is the one the running adapter speaks (M57, D140
 * PROPOSED): every binding has carried the platform it was opened on since the first migration, and the store reads only
 * that platform's, so an installation that moved from Discord to Slack never asks Slack to post into, or read the history
 * of, a Discord thread. The Discord mirrors stay in the database and come back if the platform does. `none`, an
 * unconfigured bridge that posts nothing, still reads them all, as before M57. With both platforms bridged together
 * (M59, D145 PROPOSED) it reads the mirrors of every platform listed, and each binding says which adapter it posts to.
 */
export const makeBridgeStore = (sql: SqlClient.SqlClient, platform: string | ReadonlyArray<string>) => {
  const platforms = typeof platform === 'string' ? [platform] : platform
  const every = platforms.includes('none')
  const ours = () => sql.in('platform', platforms)
  const query = (where: 'thread' | 'place' | 'all', value: string) => {
    if (where === 'thread')
      return every ? sql`SELECT * FROM chat_bindings WHERE thread = ${value}` : sql`SELECT * FROM chat_bindings WHERE thread = ${value} AND ${ours()}`
    if (where === 'place')
      return every ? sql`SELECT * FROM chat_bindings WHERE place = ${value}` : sql`SELECT * FROM chat_bindings WHERE place = ${value} AND ${ours()}`
    return every ? sql`SELECT * FROM chat_bindings ORDER BY created_at, rowid` : sql`SELECT * FROM chat_bindings WHERE ${ours()} ORDER BY created_at, rowid`
  }
  const select = (where: 'thread' | 'place' | 'all', value = '') =>
    query(where, value).pipe(
      Effect.flatMap(decodeBindings),
      Effect.map(rows => rows.map(bindingOf)),
      Effect.mapError(failure('read the chat bindings')),
    )
  return {
    all: select('all'),
    byThread: (thread: string) => Effect.map(select('thread', thread), rows => rows[0]),
    byPlace: (place: string) => Effect.map(select('place', place), rows => rows[0]),
    /**
     * Record a mirror. A thread mirrors on one platform at a time: one it still had on another platform, which this store
     * no longer reads (M57), gives way to the new one, with that mirror's catch-up offer.
     */
    insert: (binding: ChatBinding) =>
      Effect.andThen(
        sql`DELETE FROM chat_catch_up WHERE thread IN (SELECT thread FROM chat_bindings WHERE thread = ${binding.thread} AND platform <> ${binding.platform})`,
        Effect.andThen(
          sql`DELETE FROM chat_bindings WHERE thread = ${binding.thread} AND platform <> ${binding.platform}`,
          sql`INSERT INTO chat_bindings (thread, platform, place, channel, guild, url, name, created_by, created_at)
              VALUES (${binding.thread}, ${binding.platform}, ${binding.place}, ${binding.channel}, ${binding.guild}, ${binding.url}, ${binding.name}, ${binding.createdBy}, ${binding.createdAt})`,
        ),
      ).pipe(sql.withTransaction, Effect.asVoid, Effect.mapError(failure('record the chat binding'))),
    setRoute: (thread: string, route: ChatRoute) =>
      sql`UPDATE chat_bindings SET route_model = ${route.model}, route_effort = ${route.effort}, route_agent = ${route.agent} WHERE thread = ${thread}`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('record the chat route')),
      ),
    /** Point a mirror at its new chat thread; the old one is no longer a place this bridge reads. */
    move: (input: { readonly thread: string; readonly place: string; readonly channel: string; readonly guild: string; readonly url: string }) =>
      sql`UPDATE chat_bindings SET last_seen = NULL, place = ${input.place}, channel = ${input.channel}, guild = ${input.guild}, url = ${input.url} WHERE thread = ${input.thread}`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('move the chat binding')),
      ),
    remove: (thread: string) =>
      Effect.andThen(sql`DELETE FROM chat_catch_up WHERE thread = ${thread}`, sql`DELETE FROM chat_bindings WHERE thread = ${thread}`).pipe(
        sql.withTransaction,
        Effect.asVoid,
        Effect.mapError(failure('remove the chat binding')),
      ),
    seen: (binding: ChatBinding, id: string) =>
      sql`UPDATE chat_bindings SET last_seen = ${id} WHERE thread = ${binding.thread} AND place = ${binding.place}
        AND (last_seen IS NULL OR length(last_seen) < length(${id}) OR (length(last_seen) = length(${id}) AND last_seen < ${id}))`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('save the chat history cursor')),
      ),
    offer: (thread: string) =>
      sql`SELECT through, count FROM chat_catch_up WHERE thread = ${thread}`.pipe(
        Effect.flatMap(decodeOffers),
        Effect.map(rows => rows[0] ?? null),
        Effect.mapError(failure('read a catch-up offer')),
      ),
    addToOffer: (thread: string, id: string) =>
      sql`INSERT INTO chat_catch_up (thread, through, count) VALUES (${thread}, ${id}, 1)
        ON CONFLICT (thread) DO UPDATE SET through = excluded.through, count = count + 1`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('save a catch-up offer')),
      ),
    takeOffer: (thread: string, through: string) =>
      sql`DELETE FROM chat_catch_up WHERE thread = ${thread} AND through = ${through} RETURNING through`.pipe(
        Effect.map(rows => rows.length > 0),
        Effect.mapError(failure('resolve a catch-up offer')),
      ),
    pauses: sql`SELECT * FROM chat_pauses ORDER BY paused_at, rowid`.pipe(
      Effect.flatMap(decodePauses),
      Effect.map(rows => rows.map(pauseOf)),
      Effect.mapError(failure('read the chat pauses')),
    ),
    /** Record a pause, replacing the one already on that scope and target (a new end time, a new author). */
    pause: (pause: ChatPause) =>
      sql`INSERT INTO chat_pauses (scope, target, paused_by, paused_at, until)
          VALUES (${pause.scope}, ${pause.target ?? ''}, ${pause.pausedBy}, ${pause.pausedAt}, ${pause.until})
          ON CONFLICT (scope, target) DO UPDATE SET paused_by = excluded.paused_by, paused_at = excluded.paused_at, until = excluded.until`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('record the chat pause')),
      ),
    /** Drop one pause; the answer is whether it was there, so two processes ending it tell chat once. */
    resume: (pause: ChatPause) =>
      sql`DELETE FROM chat_pauses WHERE scope = ${pause.scope} AND target = ${pause.target ?? ''}
        AND paused_at = ${pause.pausedAt} AND until IS ${pause.until} RETURNING scope`.pipe(
        Effect.map(rows => rows.length > 0),
        Effect.mapError(failure('end the chat pause')),
      ),
    channels: sql`SELECT * FROM chat_channels ORDER BY added_at, rowid`.pipe(
      Effect.flatMap(decodeChannels),
      Effect.map(rows => rows.map(channelOf)),
      Effect.mapError(failure('read the chat channels')),
    ),
    /** Add channels, all in one transaction; one already there keeps its row. The answer is how many were new. */
    addChannels: (channels: ReadonlyArray<StoredChannel>) =>
      Effect.forEach(channels, channel =>
        sql`INSERT INTO chat_channels (channel, guild, name, guild_name, profile, mode, project, added_by, added_at, platform)
            VALUES (${channel.channel}, ${channel.guild}, ${channel.name}, ${channel.guildName}, ${channel.profile}, ${channel.mode}, ${channel.project}, ${channel.addedBy}, ${channel.addedAt}, ${channel.platform ?? null})
            ON CONFLICT (channel) DO NOTHING RETURNING channel`.pipe(Effect.map(rows => rows.length)),
      ).pipe(
        Effect.map(counts => counts.reduce((all, count) => all + count, 0)),
        sql.withTransaction,
        Effect.mapError(failure('add the chat channels')),
      ),
    /** Write one channel's settings, creating its row (the configured channel's first change). */
    putChannel: (channel: StoredChannel) =>
      sql`INSERT INTO chat_channels (channel, guild, name, guild_name, profile, mode, project, added_by, added_at, platform)
          VALUES (${channel.channel}, ${channel.guild}, ${channel.name}, ${channel.guildName}, ${channel.profile}, ${channel.mode}, ${channel.project}, ${channel.addedBy}, ${channel.addedAt}, ${channel.platform ?? null})
          ON CONFLICT (channel) DO UPDATE SET profile = excluded.profile, mode = excluded.mode, project = excluded.project`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('save the chat channel')),
      ),
    removeChannels: (channels: ReadonlyArray<string>) =>
      Effect.forEach(channels, channel => sql`DELETE FROM chat_channels WHERE channel = ${channel}`, { discard: true }).pipe(
        sql.withTransaction,
        Effect.mapError(failure('remove the chat channels')),
      ),
    links: (where: { readonly thread?: string }) =>
      (where.thread === undefined
        ? sql`SELECT * FROM chat_links ORDER BY posted_at DESC, rowid DESC`
        : sql`SELECT * FROM chat_links WHERE thread = ${where.thread} ORDER BY posted_at, rowid`
      ).pipe(
        Effect.flatMap(decodeLinks),
        Effect.map(rows => rows.map(linkOf)),
        Effect.mapError(failure('read the tracked links')),
      ),
    /** Whether this entry name is taken in that project. */
    hasLink: (project: string, entry: string) =>
      sql`SELECT entry FROM chat_links WHERE project = ${project} AND entry = ${entry}`.pipe(
        Effect.map(rows => rows.length > 0),
        Effect.mapError(failure('read the tracked links')),
      ),
    putLink: (link: ChatLink) =>
      sql`INSERT INTO chat_links (project, entry, url, thread, platform, posted_by, posted_at, status, reason, summary)
          VALUES (${link.project}, ${link.entry}, ${link.url}, ${link.thread}, ${link.platform}, ${link.postedBy}, ${link.postedAt}, ${link.status}, ${link.reason}, ${link.summary})
          ON CONFLICT (project, entry) DO UPDATE SET status = excluded.status, reason = excluded.reason, summary = excluded.summary`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('save the tracked link')),
      ),
    /** Names the plan drafted from a link's verdict (relative to its project). */
    setPlan: (link: Pick<ChatLink, 'project' | 'entry'>, plan: string) =>
      sql`UPDATE chat_links SET plan = ${plan} WHERE project = ${link.project} AND entry = ${link.entry}`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('save the drafted plan')),
      ),
    /** Who a mirrored thread admits as a guest, and on whose behalf; undefined while guests are off. */
    guests: (thread: string) =>
      sql`SELECT rights, set_by FROM chat_guest_settings WHERE thread = ${thread}`.pipe(
        Effect.flatMap(decodeGuestSettings),
        Effect.map(rows => {
          const row = rows[0]
          return row === undefined || row.rights === 'off' ? undefined : { rights: row.rights, setBy: row.set_by }
        }),
        Effect.mapError(failure('read the chat guest setting')),
      ),
    setGuests: (input: { readonly thread: string; readonly rights: ChatGuestRights; readonly by: string; readonly at: number }) =>
      (input.rights === 'off'
        ? sql`DELETE FROM chat_guest_settings WHERE thread = ${input.thread}`
        : sql`INSERT INTO chat_guest_settings (thread, rights, set_by, set_at) VALUES (${input.thread}, ${input.rights}, ${input.by}, ${input.at})
              ON CONFLICT (thread) DO UPDATE SET rights = excluded.rights, set_by = excluded.set_by, set_at = excluded.set_at`
      ).pipe(Effect.asVoid, Effect.mapError(failure('save the chat guest setting'))),
    /** The rights a person was admitted with on this thread and the name they had then, or undefined when they never were. */
    admitted: (input: { readonly thread: string; readonly platform: string; readonly user: string }) =>
      sql`SELECT user, name, rights, avatar FROM chat_guests WHERE thread = ${input.thread} AND platform = ${input.platform} AND user = ${input.user}`.pipe(
        Effect.flatMap(decodeAdmitted),
        Effect.map(rows => rows[0]),
        Effect.mapError(failure('read the chat guests')),
      ),
    /** Everyone one thread admitted from one platform, for narrowing their shares when the setting narrows (M50). */
    admittedOn: (input: { readonly thread: string; readonly platform: string }) =>
      sql`SELECT user, name, rights, avatar FROM chat_guests WHERE thread = ${input.thread} AND platform = ${input.platform}`.pipe(
        Effect.flatMap(decodeAdmitted),
        Effect.mapError(failure('read the chat guests')),
      ),
    /** A guest's narrowed rights, new display name or picture, in place: the admission itself stays, so a revoke still holds. */
    updateGuest: (input: {
      readonly thread: string
      readonly platform: string
      readonly user: string
      readonly name?: string
      readonly rights?: string
      readonly avatar?: string
    }) =>
      Effect.all([
        input.avatar === undefined
          ? Effect.void
          : sql`UPDATE chat_guests SET avatar = ${input.avatar} WHERE thread = ${input.thread} AND platform = ${input.platform} AND user = ${input.user}`,
        input.name === undefined
          ? Effect.void
          : sql`UPDATE chat_guests SET name = ${input.name} WHERE thread = ${input.thread} AND platform = ${input.platform} AND user = ${input.user}`,
        input.rights === undefined
          ? Effect.void
          : sql`UPDATE chat_guests SET rights = ${input.rights} WHERE thread = ${input.thread} AND platform = ${input.platform} AND user = ${input.user}`,
      ]).pipe(Effect.asVoid, Effect.mapError(failure('update a chat guest'))),
    admit: (input: {
      readonly thread: string
      readonly platform: string
      readonly user: string
      readonly name: string
      readonly rights: string
      readonly at: number
    }) =>
      sql`INSERT INTO chat_guests (thread, platform, user, name, rights, admitted_at)
          VALUES (${input.thread}, ${input.platform}, ${input.user}, ${input.name}, ${input.rights}, ${input.at})
          ON CONFLICT (thread, platform, user) DO UPDATE SET rights = excluded.rights`.pipe(Effect.asVoid, Effect.mapError(failure('record a chat guest'))),
    /** Claim one relay: false when this message was already relayed (a replay, a second observer). */
    claim: (key: string, at: number) =>
      sql`INSERT INTO chat_relays (key, claimed_at) VALUES (${key}, ${at}) ON CONFLICT (key) DO NOTHING RETURNING key`.pipe(
        Effect.flatMap(decodeClaimed),
        Effect.map(rows => rows.length > 0),
        Effect.mapError(failure('claim a chat relay')),
      ),
    recordApproval: (run: string, key: string, digest: string, at: number) =>
      sql`INSERT INTO chat_approval_buttons (run, key, digest, posted_at) VALUES (${run}, ${key}, ${digest}, ${at})
          ON CONFLICT (run, key) DO UPDATE SET digest = excluded.digest, posted_at = excluded.posted_at`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('record a chat approval button')),
      ),
    approvalDigest: (run: string, key: string) =>
      sql`SELECT digest FROM chat_approval_buttons WHERE run = ${run} AND key = ${key}`.pipe(
        Effect.flatMap(decodeDigests),
        Effect.map(rows => rows[0]?.digest),
        Effect.mapError(failure('read a chat approval button')),
      ),
    /** Queues one message for posting into chat; a message already queued stays queued once. */
    enqueueOutbox: (entry: { readonly messageId: string; readonly thread: string; readonly place: string; readonly text: string; readonly at: number }) =>
      sql`INSERT INTO chat_outbox (message_id, thread, place, text, created_at, attempts, next_at)
          VALUES (${entry.messageId}, ${entry.thread}, ${entry.place}, ${entry.text}, ${entry.at}, 0, ${entry.at}) ON CONFLICT (message_id) DO NOTHING`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('queue a message for chat')),
      ),
    /** The queued messages not settled yet, in the order notrecode wrote them; the one retried next is the oldest. */
    pendingOutbox: (limit: number) =>
      sql`SELECT message_id, thread, place, text, created_at, attempts, next_at FROM chat_outbox
          WHERE settled_at IS NULL ORDER BY created_at, rowid LIMIT ${limit}`.pipe(
        Effect.flatMap(decodeOutbox),
        Effect.map(rows =>
          rows.map((row): OutboxEntry => ({
            messageId: row.message_id,
            thread: row.thread,
            place: row.place,
            text: row.text,
            at: row.created_at,
            attempts: row.attempts,
            nextAt: row.next_at,
          })),
        ),
        Effect.mapError(failure('read the queued messages')),
      ),
    /** Marks a queued message done: posted, dropped by an ended or paused mirror, or out of attempts. */
    settleOutbox: (input: { readonly messageId: string; readonly at: number }) =>
      sql`UPDATE chat_outbox SET settled_at = ${input.at} WHERE message_id = ${input.messageId} AND settled_at IS NULL`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('mark a message posted to chat')),
      ),
    /** Keeps a queued message for another attempt after a failed post, with the attempt count and the next due time. */
    retryOutbox: (input: { readonly messageId: string; readonly attempts: number; readonly nextAt: number }) =>
      sql`UPDATE chat_outbox SET attempts = ${input.attempts}, next_at = ${input.nextAt} WHERE message_id = ${input.messageId} AND settled_at IS NULL`.pipe(
        Effect.asVoid,
        Effect.mapError(failure('reschedule a message for chat')),
      ),
  }
}
