import { Schema } from 'effect'

export const DiscordMessagePayload = Schema.Struct({
  id: Schema.String,
  channel_id: Schema.String,
  guild_id: Schema.optionalKey(Schema.String),
  type: Schema.Int,
  content: Schema.String,
  webhook_id: Schema.optionalKey(Schema.String),
  author: Schema.Struct({
    id: Schema.String,
    username: Schema.String,
    global_name: Schema.optionalKey(Schema.NullOr(Schema.String)),
    /** The user's avatar hash (M57): the picture a guest's profile wears, fetched from the CDN by `pictureOf`. */
    avatar: Schema.optionalKey(Schema.NullOr(Schema.String)),
    bot: Schema.optionalKey(Schema.Boolean),
  }),
})

// Normal posts and replies are authored by people; system events and integrations cannot prompt.
export const isHumanMessage = (message: typeof DiscordMessagePayload.Type) =>
  message.author.bot !== true && message.webhook_id === undefined && (message.type === 0 || message.type === 19)

/** A Discord message author as the bridge reads them (M57): their ids, their name, and their picture key. */
export class DiscordAuthor {
  /**
   * The picture key a message author carries: the avatar hash, or undefined for the default avatar. Only a hash
   * Discord's own shape allows becomes a key, so the CDN path the adapter builds from it cannot be steered elsewhere.
   */
  static readonly avatarKeyOf = (author: { readonly avatar?: string | null | undefined }) =>
    author.avatar !== undefined && author.avatar !== null && /^(a_)?[0-9a-f]{32}$/.test(author.avatar) ? author.avatar : undefined

  /** The author fields a `ChatInbound` takes from one Discord message: the avatar key only when there is one. */
  static readonly of = (author: typeof DiscordMessagePayload.Type.author) => {
    const avatar = DiscordAuthor.avatarKeyOf(author)
    return {
      authorId: author.id,
      authorName: author.global_name ?? author.username,
      ...(avatar === undefined ? {} : { authorAvatar: avatar }),
    }
  }
}
