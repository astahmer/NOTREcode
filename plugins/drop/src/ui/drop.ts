import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlFiles } from '@effect/ui/html'
import { type AlertDialogParts, Button, Dialog } from '@effect/ui-kit'
import { css } from '@notrecode/design/css'
import { IslandEvents, IslandInstance, type IslandModule } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { inlineError, srOnly } from '@notrecode/web-plugin/design'
import { panelClasses, panelIcons, PanelParts } from '@notrecode/web-plugin/panel'
import { describeError } from '@notrecode/web-plugin/errors'
import { Effect, Option, Queue, Schema, Stream } from 'effect'
import { KeyAgreement } from 'effect/crypto'
import { Base64, Base64Url } from 'effect/encoding'
import {
  Drop,
  OpenedPayload,
  SealedEnvelope,
  Target,
  TargetCandidate,
  dropAccept,
  dropDecline,
  dropKeysRegister,
  dropList,
  dropOpen,
  dropRevoke,
  dropSend,
  dropTargets,
  dropWatch,
  dropWatchEvent,
} from '../contracts.ts'
import { DropCryptoLayer, openEnvelope } from '../seal.ts'

/**
 * The Drop panel (work order J2; `plugins/drop/README.md` §3.11, D6 without the PWA share target): what arrived for
 * this participant and what it sent, live from `drop.watch`; opening one shows a text, offers a file as a download and
 * keeps a sealed secret off the page until the person asks for it; Accept puts a secret in this installation's secret
 * store, and Decline or Revoke clears a row.
 *
 * A picture is first class, the way AirDrop makes one: its row carries a thumbnail read from the stored file, the
 * thumbnail and the opened item both open it in the viewer, and an image dropped on the panel, picked, or pasted is
 * offered with its own preview. The risk flag stays: a type that must never open by itself is warned about, and gets no
 * thumbnail.
 *
 * An Effect UI island (`effect-ui/island.ts`): it reads through the page's own connection, and the shell gives it a
 * palette row and a panel kind (`ui-metadata.ts`, loaded only when the panel first opens).
 *
 * Secrets stay sealed end to end. The list carries metadata only; `drop.open` answers the envelope, and the page
 * decrypts it with the X25519 key this browser generated and registered once (`drop.keys.register`). The plaintext
 * lives in this component's model between Reveal and Hide and nowhere else: not in the URL, not in a log, not in a
 * request. Accept is the other path — the server decrypts with the installation key and writes the secret store, so the
 * page only ever sees `secret:<ALIAS>`.
 */

/** The box the panel starts on: what arrived, which is what a person opens the panel for. */
const defaultBox = 'inbox'

/** Where this browser keeps its drop key. A browser is one device: losing the key loses only what was sealed to it. */
const keyStorage = 'notrecode.drop.key'

/** How many rows one read returns: `drop.list`'s own window, without a pager nobody asked for. */
const listLimit = 50

/** Pictures read for their thumbnails at a time: a page of rows, so a long list reads its pictures in batches. */
const thumbBatch = 12

/** A browser `File` in a message: only checked, never encoded, as the composer's own (`apps/web` `attachments.ts`). */
const PickedFile = Schema.declare((value: unknown): value is globalThis.File => typeof globalThis.File !== 'undefined' && value instanceof globalThis.File)

/** A file read for sending: its bytes as base64, which `drop.send` takes inline. */
const SendableFile = Schema.Struct({ name: Schema.String, size: Schema.Number, mediaType: Schema.String, base64: Schema.String })
type SendableFile = typeof SendableFile.Type

export const DropMessage = UiSchema.TaggedEnum({
  Loaded: { instance: Schema.String, box: Schema.Literals(['inbox', 'outbox']), drops: Schema.Array(Drop) },
  Switched: { box: Schema.Literals(['inbox', 'outbox']) },
  Watched: { event: dropWatchEvent },
  ClickedOpen: { id: Schema.String },
  Opened: { drop: Drop, payload: OpenedPayload },
  Closed: {},
  ClickedHide: {},
  ClickedReveal: {},
  Revealed: { id: Schema.String, text: Schema.String },
  ClickedAccept: { id: Schema.String },
  Accepted: { id: Schema.String, reference: Schema.String },
  ClickedDecline: { id: Schema.String },
  Declined: { id: Schema.String },
  ClickedRevoke: { id: Schema.String },
  Revoked: { id: Schema.String },
  ClickedDownload: { artifact: Schema.String, name: Schema.String },
  Downloaded: { name: Schema.String, href: Schema.String },
  KeyReady: { key: Schema.String },
  Failed: { message: Schema.String },
  /** The pictures of the rows, as data URLs, and why one could not be read. */
  Thumbs: { read: Schema.Record(Schema.String, Schema.String), failed: Schema.Record(Schema.String, Schema.String) },
  /** An opened picture read whole, as a data URL; `src` is `''` and `why` says why when it could not be read. */
  Picture: { id: Schema.String, src: Schema.String, why: Schema.String },
  /** A picture pressed: the viewer opens it full size. */
  ClickedImage: { id: Schema.String },
  ClickedCloseImage: {},
  /** Send file: the picker, for one file from the disk. */
  ClickedSendFile: {},
  /** Files dropped, picked or pasted on the panel: the first one is read for sending. */
  GotSendFiles: { files: Schema.Array(PickedFile) },
  SendFileReady: SendableFile.fields,
  TargetsLoaded: { targets: Schema.Array(TargetCandidate) },
  ClickedTarget: { index: Schema.Int },
  SentFile: { drop: Drop, label: Schema.String },
  CancelledSend: {},
  /** A file drag entered or left the panel: it outlines itself as the place to drop. */
  DragEntered: {},
  DragLeft: {},
})

/** One page of the caller's own drops: `inbox` is what arrived, `outbox` what it sent. */
export class LoadDrops extends Command.Service<LoadDrops>()('drop-island/LoadDrops', {
  args: { box: Schema.Literals(['inbox', 'outbox']) },
  success: DropMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const instance = Option.match(yield* Effect.serviceOption(IslandInstance), {
        onNone: () => 'drop',
        onSome: found => found.id.replace(/[^\w-]/gu, '-'),
      })

      return ({ box }: { readonly box: 'inbox' | 'outbox' }) =>
        client.invoke(dropList, { box, limit: listLimit }).pipe(
          Effect.match({
            onSuccess: answer => DropMessage.Loaded({ instance, box, drops: answer.drops }),
            onFailure: error => DropMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** This browser's drop key: reused when it exists, generated once and registered so senders can seal to it. */
export class RegisterDropKey extends Command.Service<RegisterDropKey>()('drop-island/RegisterDropKey', {
  args: {},
  success: DropMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.gen(function* () {
          const stored = globalThis.localStorage?.getItem(keyStorage) ?? ''
          if (stored !== '') {
            const known = yield* client.invoke(dropKeysRegister, { key: stored }).pipe(Effect.map(answer => answer.key))
            return DropMessage.KeyReady({ key: known })
          }
          const agreement = yield* KeyAgreement.KeyAgreement
          const pair = yield* agreement.generateKeyPair(KeyAgreement.x25519)
          const privateKey = Base64Url.encode(yield* KeyAgreement.toBytes(pair.privateKey))
          const publicKey = Base64Url.encode(yield* KeyAgreement.toBytes(pair.publicKey))
          const registered = yield* client.invoke(dropKeysRegister, { key: publicKey })

          // Keep the private key only after the server accepted the public one, and never log either.
          globalThis.localStorage?.setItem(keyStorage, privateKey)
          return DropMessage.KeyReady({ key: registered.key })
        }).pipe(
          Effect.provide(DropCryptoLayer),
          Effect.match({
            onSuccess: message => message,
            onFailure: error => DropMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** One drop: the text, the file's bytes and name, or the sealed envelope. A one-time drop is gone after this call. */
export class OpenDrop extends Command.Service<OpenDrop>()('drop-island/OpenDrop', {
  args: { id: Schema.String },
  success: DropMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(dropOpen, { id }).pipe(
          Effect.match({
            onSuccess: opened => DropMessage.Opened({ drop: opened.drop, payload: opened.payload }),
            onFailure: error => DropMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Reveal: decrypt the envelope in this browser, with the key its own public half was registered from. */
export class RevealSecret extends Command.Service<RevealSecret>()('drop-island/RevealSecret', {
  args: { id: Schema.String, envelope: SealedEnvelope },
  success: DropMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.sync(
      () =>
        ({ id, envelope }: { readonly id: string; readonly envelope: SealedEnvelope }) =>
          Effect.gen(function* () {
            const privateKey = globalThis.localStorage?.getItem(keyStorage) ?? ''
            if (privateKey === '')
              return DropMessage.Failed({
                message: 'This browser has no drop key, so it cannot open the secret: reload the panel, then ask the sender to send it again.',
              })
            const plaintext = yield* openEnvelope({ privateKey, envelope })

            return DropMessage.Revealed({ id, text: new TextDecoder().decode(plaintext) })
          }).pipe(
            Effect.provide(DropCryptoLayer),
            Effect.match({
              onSuccess: message => message,
              onFailure: error => DropMessage.Failed({ message: describeError(error) }),
            }),
          ),
    ),
  )
}

/** Accept: the installation decrypts with its own key and keeps the secret, answering only its reference. */
export class AcceptDrop extends Command.Service<AcceptDrop>()('drop-island/AcceptDrop', {
  args: { id: Schema.String },
  success: DropMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(dropAccept, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: accepted => DropMessage.Accepted({ id, reference: accepted.reference }),
            onFailure: error => DropMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Decline a drop addressed to this participant: its payload is cleared and only the metadata stays. */
export class DeclineDrop extends Command.Service<DeclineDrop>()('drop-island/DeclineDrop', {
  args: { id: Schema.String },
  success: DropMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(dropDecline, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => DropMessage.Declined({ id }),
            onFailure: error => DropMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Revoke a drop this participant sent, before it was opened. */
export class RevokeDrop extends Command.Service<RevokeDrop>()('drop-island/RevokeDrop', {
  args: { id: Schema.String },
  success: DropMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id }: { readonly id: string }) =>
        client.invoke(dropRevoke, { id, confirm: true }).pipe(
          Effect.match({
            onSuccess: () => DropMessage.Revoked({ id }),
            onFailure: error => DropMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** The bytes of an opened file, as a data URL: the download never routes a drop through a URL that outlives it. */
const Stored = Schema.decodeUnknownOption(Schema.Struct({ artifact: Schema.Struct({ mediaType: Schema.String }), base64: Schema.NullOr(Schema.String) }))
const StoredThumbnail = Schema.decodeUnknownOption(
  Schema.Struct({ base64: Schema.NullOr(Schema.String), thumbnail: Schema.NullOr(Schema.Struct({ mediaType: Schema.String })) }),
)

export class DownloadFile extends Command.Service<DownloadFile>()('drop-island/DownloadFile', {
  args: { artifact: Schema.String, name: Schema.String },
  success: DropMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ artifact, name }: { readonly artifact: string; readonly name: string }) =>
        client.invokeById('artifacts.get', { id: artifact, include: 'base64' }).pipe(
          Effect.map(answered => {
            const stored = Stored(answered)
            // A read that answers no bytes is a broken store, not a download: the panel says so and keeps the row.
            return stored._tag === 'None' || stored.value.base64 === null
              ? DropMessage.Failed({ message: 'The stored file came back without its bytes: run `notre doctor`, then open the drop again.' })
              : DropMessage.Downloaded({ name, href: `data:${stored.value.artifact.mediaType};base64,${stored.value.base64}` })
          }),
          Effect.catch(error => Effect.succeed(DropMessage.Failed({ message: describeError(error) }))),
        )
    }),
  )
}

/**
 * The pictures of the rows, as data URLs: `artifacts.get` with `include: "thumbnail"` on the artifact each row names, so a
 * row costs a picture at most 256 px a side (the stored bytes when the server cannot resize) and never an `open` that
 * would mark a one-time drop as read.
 */
export class LoadThumbs extends Command.Service<LoadThumbs>()('drop-island/LoadThumbs', {
  args: { wanted: Schema.Array(Schema.Struct({ id: Schema.String, artifact: Schema.String })) },
  success: DropMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ wanted }: { readonly wanted: ReadonlyArray<{ readonly id: string; readonly artifact: string }> }) =>
        Effect.forEach(
          wanted,
          want =>
            client.invokeById('artifacts.get', { id: want.artifact, include: 'thumbnail' }).pipe(
              Effect.map(answered => {
                const stored = StoredThumbnail(answered)
                return stored._tag === 'None' || stored.value.base64 === null || stored.value.thumbnail === null
                  ? { id: want.id, src: '', why: 'The store holds no bytes for this picture: open the drop to download it.' }
                  : { id: want.id, src: `data:${stored.value.thumbnail.mediaType};base64,${stored.value.base64}`, why: '' }
              }),
              Effect.catch(error => Effect.succeed({ id: want.id, src: '', why: describeError(error) })),
            ),
          { concurrency: 4 },
        ).pipe(
          Effect.map(read =>
            DropMessage.Thumbs({
              read: Object.fromEntries(read.filter(entry => entry.src !== '').map(entry => [entry.id, entry.src])),
              failed: Object.fromEntries(read.filter(entry => entry.src === '').map(entry => [entry.id, entry.why])),
            }),
          ),
        )
    }),
  )
}

/**
 * An opened picture's whole bytes, for the detail and the viewer: a row's thumbnail is at most 256 px a side, so the
 * picture a person opens is read in full, once, while the thumbnail holds its place.
 */
export class LoadPicture extends Command.Service<LoadPicture>()('drop-island/LoadPicture', {
  args: { id: Schema.String, artifact: Schema.String },
  success: DropMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ id, artifact }: { readonly id: string; readonly artifact: string }) =>
        client.invokeById('artifacts.get', { id: artifact, include: 'base64' }).pipe(
          Effect.map(answered => {
            const stored = Stored(answered)
            return stored._tag === 'None' || stored.value.base64 === null
              ? DropMessage.Picture({ id, src: '', why: 'The store holds no bytes for this picture: download it instead.' })
              : DropMessage.Picture({ id, src: `data:${stored.value.artifact.mediaType};base64,${stored.value.base64}`, why: '' })
          }),
          Effect.catch(error => Effect.succeed(DropMessage.Picture({ id, src: '', why: describeError(error) }))),
        )
    }),
  )
}

/** A dropped, picked or pasted file, read for `drop.send`. A folder has no bytes to read: the person is told to send what is inside. */ export class ReadSendFile extends Command.Service<ReadSendFile>()(
  'drop-island/ReadSendFile',
  {
    args: { file: PickedFile },
    success: DropMessage,
    mode: 'switch',
  },
) {
  static readonly layer = this.toLayer(
    Effect.succeed(({ file }: { readonly file: globalThis.File }) =>
      HtmlFiles.readAsBytes(file).pipe(
        Effect.match({
          onSuccess: bytes =>
            DropMessage.SendFileReady({
              name: file.name,
              size: file.size,
              mediaType: file.type === '' ? 'application/octet-stream' : file.type,
              base64: Base64.encode(bytes),
            }),
          onFailure: () => DropMessage.Failed({ message: `${file.name} could not be read: a folder cannot be sent, send the files inside it.` }),
        }),
      ),
    ),
  )
}

/** Where a file can go: the paired devices and the installations this one works with (`drop.targets`). */
export class LoadTargets extends Command.Service<LoadTargets>()('drop-island/LoadTargets', {
  args: {},
  success: DropMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(dropTargets, {}).pipe(
          Effect.match({
            onSuccess: answer => DropMessage.TargetsLoaded({ targets: [...answer.targets] }),
            onFailure: error => DropMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

/** Send the read file to the picked target: a peer's copy is delivered by the outbox, a device's lands in its inbox. */
export class SendFile extends Command.Service<SendFile>()('drop-island/SendFile', {
  args: { target: Target, label: Schema.String, file: SendableFile },
  success: DropMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ target, label, file }: { readonly target: Target; readonly label: string; readonly file: SendableFile }) =>
        client.invoke(dropSend, { target, payload: { kind: 'file', base64: file.base64, name: file.name, mediaType: file.mediaType } }).pipe(
          Effect.match({
            onSuccess: answer => DropMessage.SentFile({ drop: answer.drop, label }),
            onFailure: error => DropMessage.Failed({ message: describeError(error) }),
          }),
        )
    }),
  )
}

const styles = {
  boxes: css.class({ display: 'flex', alignItems: 'center', gap: 0.5 }),
  sendFile: css.class({ marginLeft: 'auto' }),
  // Snapdrop's and LocalSend's drop zone: the whole panel takes the file, outlined while one is over it.
  lane: css.class({ '&[data-dropping]': { outlineWidth: '2px', outlineStyle: 'dashed', outlineColor: 'accent', outlineOffset: '-6px', borderRadius: 'lg' } }),
  targets: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5, margin: 0, padding: 0, listStyle: 'none' }),
  target: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1.5,
    width: '100%',
    minHeight: '44px',
    paddingInline: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _disabled: { cursor: 'default', color: 'fg-muted' },
  }),
  row: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1.25,
    paddingInline: 1.75,
    '& + &': { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' },
  }),
  head: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1.5, flexWrap: 'wrap' }),
  title: css.class({ margin: 0, flex: 1, fontWeight: 'medium', fontSize: 'md', overflowWrap: 'anywhere' }),
  // A picture's thumbnail in its row: the size of a chat's attachment chip, so a row still reads as one line of text.
  thumbButton: css.class({
    display: 'inline-grid',
    flex: 'none',
    placeItems: 'center',
    width: '48px',
    height: '48px',
    padding: 0,
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'sm',
    backgroundColor: 'bg-muted',
    cursor: 'pointer',
    _hover: { borderColor: 'border-strong' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  thumb: css.class({ display: 'block', width: '100%', height: '100%', objectFit: 'cover' }),
  // The picture itself in the detail or the send sheet, pressed to see it full size.
  pictureButton: css.class({
    display: 'block',
    alignSelf: 'flex-start',
    maxWidth: '100%',
    padding: 0,
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-muted',
    cursor: 'pointer',
    _hover: { borderColor: 'border-strong' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  picture: css.class({ display: 'block', maxWidth: '100%', maxHeight: '320px', objectFit: 'contain' }),
  sendPreview: css.class({ display: 'block', alignSelf: 'flex-start', maxWidth: '160px', maxHeight: '160px', borderRadius: 'sm', objectFit: 'contain' }),
  // The viewer: the whole page, in the inverse surface in light and the page itself in dark, as every photo viewer is.
  backdrop: css.class({ position: 'fixed', inset: 0, backgroundColor: 'bg-inverse', _dark: { backgroundColor: 'bg' }, _osDark: { backgroundColor: 'bg' } }),
  viewport: css.class({ position: 'fixed', inset: 0, display: 'flex' }),
  popup: css.class({ position: 'relative', display: 'flex', flexDirection: 'column', flex: 1, minWidth: 0, minHeight: 0 }),
  viewerTop: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 2,
    color: 'fg-inverse',
    _dark: { color: 'fg-muted' },
    _osDark: { color: 'fg-muted' },
    fontSize: 'sm',
    phone: { paddingInline: 1 },
  }),
  iconButton: css.class({
    display: 'inline-grid',
    placeItems: 'center',
    width: '44px',
    height: '44px',
    padding: 0,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-inverse',
    _dark: { color: 'fg' },
    _osDark: { color: 'fg' },
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    textDecoration: 'none',
    _hover: { opacity: 0.75 },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '1px' },
  }),
  stage: css.class({
    display: 'flex',
    flex: 1,
    minHeight: 0,
    alignItems: 'center',
    justifyContent: 'center',
    paddingBlock: 2,
    paddingInline: 4,
    overflow: 'auto',
    boxSizing: 'border-box',
    phone: { paddingInline: 1 },
  }),
  full: css.class({ display: 'block', maxWidth: '100%', maxHeight: 'calc(100dvh - 120px)', objectFit: 'contain' }),
  viewerName: css.class({
    flex: 1,
    minWidth: 0,
    fontWeight: 'medium',
    color: 'fg-inverse',
    _dark: { color: 'fg' },
    _osDark: { color: 'fg' },
    whiteSpace: 'nowrap',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  }),
  facts: css.class({ color: 'fg-muted', fontSize: 'sm', fontVariantNumeric: 'tabular-nums' }),
  note: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  actions: css.class({ display: 'flex', flexWrap: 'wrap', gap: 1 }),
  detail: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1.5,
    padding: 1.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
  }),
  body: css.class({
    margin: 0,
    padding: 1.5,
    backgroundColor: 'bg-code',
    borderRadius: 'md',
    fontFamily: 'mono',
    fontSize: 'xs',
    lineHeight: 'code',
    maxHeight: '320px',
    overflow: 'auto',
    whiteSpace: 'pre-wrap',
    overflowWrap: 'anywhere',
  }),
}

const DropModel = Schema.Struct({
  /** This panel's own instance, so a paste lands in the panel it happened in and two panels stay independent. */
  instance: Schema.String,
  box: Schema.Literals(['inbox', 'outbox']),
  rows: Schema.Array(Drop),
  /** The drop whose detail is drawn; `''` when none is open. */
  openId: Schema.String,
  opened: Schema.NullOr(Drop),
  payload: Schema.NullOr(OpenedPayload),
  /** The plaintext a Reveal produced, drawn until Hide; `''` otherwise. */
  revealed: Schema.String,
  download: Schema.NullOr(Schema.Struct({ name: Schema.String, href: Schema.String })),
  /** The pictures of the rows, as data URLs, keyed by drop id; `unreadable` keeps why one could not be read. */
  thumbs: Schema.Record(Schema.String, Schema.String),
  /** The opened pictures read whole, keyed by drop id: the detail and the viewer draw these, a row its thumbnail. */
  pictures: Schema.Record(Schema.String, Schema.String),
  unreadable: Schema.Record(Schema.String, Schema.String),
  /** Picture reads asked for and not answered yet. */
  asked: Schema.Array(Schema.String),
  /** The picture the viewer shows; `''` while it is closed. */
  viewing: Schema.String,
  /** This browser's registered drop public key, `''` until it answered. */
  key: Schema.String,
  received: Schema.Boolean,
  busy: Schema.Boolean,
  notice: Schema.String,
  error: Schema.String,
  /** The file read for sending, while its target is picked; `null` when nothing is being sent. */
  sending: Schema.NullOr(SendableFile),
  /** Where it can go; `null` while `drop.targets` has not answered. */
  targets: Schema.NullOr(Schema.Array(TargetCandidate)),
  dropping: Schema.Boolean,
})

type DropModel = typeof DropModel.Type
type DropRow = typeof Drop.Type

/**
 * A picture: a stored file whose media type says a browser can draw it. A risky type keeps its warning and gets no
 * thumbnail, since its whole point is that it is opened nowhere by itself.
 */
const isPicture = (row: DropRow): boolean => row.kind === 'file' && !row.risky && row.mediaType !== null && row.mediaType.startsWith('image/')

/** The pictures nobody read or asked for yet, at most one batch: what a list draws before a person opens anything. */
const wantedPictures = (model: DropModel) =>
  model.rows
    .filter(isPicture)
    .filter(row => row.artifact !== null)
    .filter(row => model.thumbs[row.id] === undefined && model.unreadable[row.id] === undefined && !model.asked.includes(row.id))
    .slice(0, thumbBatch)
    .map(row => ({ id: row.id, artifact: row.artifact ?? '' }))

/** The model and the read its pictures need, if any: every loaded or opened row runs through this once. */
const withThumbs = (next: DropModel) => {
  const wanted = wantedPictures(next)
  return { next: { ...next, asked: [...next.asked, ...wanted.map(want => want.id)] }, wanted }
}

/** An opened picture as drawn: the whole picture once read, its thumbnail until then; `''` when neither is read. */
const shownPicture = (model: DropModel, id: string): string => model.pictures[id] ?? model.thumbs[id] ?? ''

/** The read an opened picture needs: its stored file, unless it was read already or is not a picture. */
const pictureRead = (model: DropModel, id: string) => {
  const row = model.opened?.id === id ? model.opened : model.rows.find(each => each.id === id)
  return row === undefined || !isPicture(row) || row.artifact === null || model.pictures[id] !== undefined
    ? []
    : [LoadPicture.make({ id, artifact: row.artifact })]
}

/** `2026-11-29 09:04` in UTC: the same moment in every reader's browser. */
const moment = (at: number): string => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** Bytes as a person reads them. */
const bytes = (size: number): string =>
  size < 1_024 ? `${size} B` : size < 1_048_576 ? `${Math.round(size / 1_024)} KiB` : `${(size / 1_048_576).toFixed(1)} MiB`

/** What the row says under its title: who it is from or to, when it arrived, and when it goes. */
const facts = (row: DropRow, box: 'inbox' | 'outbox'): string => {
  const parts: Array<string> = [row.kind, box === 'inbox' ? `from ${row.from}` : `to ${row.to}`]
  if (row.kind !== 'secret') parts.push(bytes(row.size))
  parts.push(moment(row.createdAt))
  parts.push(`expires ${moment(row.expiresAt)}`)
  if (row.viewOnce) parts.push('one-time')
  return parts.join(' · ')
}

/** A drop that can still be read: an accepted, declined, revoked or expired row has nothing left to show. */
const openable = (row: DropRow): boolean => row.status === 'queued' || row.status === 'delivered' || row.status === 'opened'

/** What the panel tells the shell: the one upward event an island has (`effect-ui/island.ts`). */
export const DropsEvents = IslandEvents

const DropsDef = Html.component({ name: 'Drops', model: DropModel, message: DropMessage, events: IslandEvents })

const riskyWarning = DropsDef.fragment((h, what: string) =>
  h.p
    .attr('data-drop-warning', 'risky')
    .attr('role', 'note')
    .class(inlineError)
    .children(`${what} this type never opens by itself: download it, check where it came from, then open it there.`),
)

/**
 * A picture, pressed to see it full size: its thumbnail in a row, or the picture itself in the detail and the send
 * sheet. `data-drop-thumb` names the small one and `data-drop-image` the large one, which is what the viewer opens.
 */
const pictureView = DropsDef.fragment((h, options: { readonly src: string; readonly id: string; readonly name: string; readonly detail: boolean }) =>
  h.button
    .attr('type', 'button')
    .attr('data-drop-action', 'view')
    .attr('aria-label', `View ${options.name}`)
    .class(options.detail ? styles.pictureButton : styles.thumbButton)
    .on('click', DropMessage.ClickedImage({ id: options.id }))
    .children(
      h.img
        .attr(options.detail ? 'data-drop-image' : 'data-drop-thumb', options.id)
        .class(options.detail ? styles.picture : styles.thumb)
        .attr('src', options.src)
        .attr('alt', options.name)
        .attr('draggable', 'false'),
    ),
)

/** One drop in the list: what it is, who sent it, its expiry, and the actions its box and status allow. */
const rowView = DropsDef.fragment((h, model: DropModel, row: DropRow) =>
  h.li
    .attr('data-drop', row.id)
    .class(styles.row)
    .children(
      h.div.class(styles.head).children(
        // An image drop looks like an image before anybody opens it, once its bytes are read.
        isPicture(row) && model.thumbs[row.id] !== undefined
          ? pictureView(h, { src: model.thumbs[row.id] ?? '', id: row.id, name: row.name ?? 'the picture', detail: false })
          : [],
        h.span
          .attr('data-drop-kind', row.kind)
          .class(styles.title)
          .children(row.name ?? `${row.kind} drop`),
        h.span.attr('data-drop-status', row.status).class(styles.facts).children(facts(row, model.box)),
      ),
      row.note === null ? [] : h.p.class(styles.note).children(row.note),
      row.risky ? riskyWarning(h, 'A file:') : [],
      h.div.class(styles.actions).children(
        openable(row) && model.box === 'inbox'
          ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DropMessage.ClickedOpen({ id: row.id }) })
              .attr('data-drop-action', 'open')
              .class(buttonClasses.primarySm)
              .children(model.openId === row.id ? 'Reopen' : 'Open')
          : [],
        openable(row) && model.box === 'inbox'
          ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DropMessage.ClickedDecline({ id: row.id }) })
              .attr('data-drop-action', 'decline')
              .class(buttonClasses.secondarySm)
              .children('Decline')
          : [],
        openable(row) && model.box === 'outbox'
          ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DropMessage.ClickedRevoke({ id: row.id }) })
              .attr('data-drop-action', 'revoke')
              .class(buttonClasses.danger)
              .children('Revoke')
          : [],
      ),
    ),
)

/** The opened payload: a text as it arrived, a file as a download, a secret behind its own click. */
const payloadView = DropsDef.fragment((h, model: DropModel) => {
  const payload = model.payload
  if (payload === null) return []
  if (payload.kind === 'text') return h.pre.attr('data-drop-text', '').class(styles.body).children(payload.text)
  if (payload.kind === 'file')
    return h.div.class(styles.detail).children(
      // The picture itself, above its download: what arrived, not only its name.
      model.opened !== null && shownPicture(model, model.opened.id) !== ''
        ? pictureView(h, { src: shownPicture(model, model.opened.id), id: model.opened.id, name: payload.name, detail: true })
        : [],
      h.p.class(panelClasses.note).children(`${payload.name} · ${payload.mediaType} · ${bytes(payload.size)}`),
      payload.risky ? riskyWarning(h, 'A file:') : [],
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DropMessage.ClickedDownload({ artifact: payload.artifact, name: payload.name }) })
          .attr('data-drop-action', 'download')
          .class(buttonClasses.primarySm)
          .children('Download'),
        model.download === null
          ? []
          : h.a
              .attr('data-drop-download', '')
              .attr('href', model.download.href)
              .attr('download', model.download.name)
              .class(buttonClasses.secondarySm)
              .children(`Save ${model.download.name}`),
      ),
    )
  return h.div.class(styles.detail).children(
    model.revealed === ''
      ? h.p
          .class(panelClasses.note)
          .children(
            model.key === ''
              ? 'This browser is still making its drop key: Reveal works once it is registered, and Accept stores the secret without it.'
              : 'A sealed secret: this browser holds the key that opens it, and Reveal shows it once, here, until you hide it.',
          )
      : h.pre.attr('data-drop-secret-value', '').class(styles.body).children(model.revealed),
    h.div.class(styles.actions).children(
      model.revealed === ''
        ? Button(h, { props: { type: 'button', disabled: model.busy || model.key === '' }, onPress: DropMessage.ClickedReveal() })
            .attr('data-drop-action', 'reveal')
            .class(buttonClasses.secondarySm)
            .children('Reveal')
        : Button(h, { props: { type: 'button' }, onPress: DropMessage.ClickedHide() })
            .attr('data-drop-action', 'hide')
            .class(buttonClasses.secondarySm)
            .children('Hide'),
      model.opened !== null && model.opened.status !== 'accepted'
        ? Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DropMessage.ClickedAccept({ id: model.openId }) })
            .attr('data-drop-action', 'accept')
            .class(buttonClasses.primarySm)
            .children('Accept into this installation')
        : [],
    ),
  )
})

/** The open drop, below the list: its payload and the way to close it again. */
const detailView = DropsDef.fragment((h, model: DropModel) => {
  const opened = model.opened
  if (opened === null) return []
  return h.div
    .attr('data-drop-detail', opened.id)
    .class(styles.detail)
    .children(
      h.p
        .class(panelClasses.note)
        .children(`${opened.kind === 'secret' ? 'Secret' : opened.kind === 'file' ? 'File' : 'Text'} from ${opened.from} · ${moment(opened.createdAt)}`),
      payloadView(h, model),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: DropMessage.Closed() })
          .attr('data-drop-action', 'close')
          .class(buttonClasses.ghostSm)
          .children('Close'),
      ),
    )
})

/** What a target is, in a person's words: one of your machines, a paired device, another installation, a person or a channel's address. */
const targetKind = (target: Target): string => {
  switch (target.kind) {
    case 'device':
      return 'device'
    case 'peer':
      return 'installation'
    case 'participant':
      return 'person'
    case 'channel':
      return target.channel
    case 'server':
      return 'machine'
    case 'self':
      return 'you'
  }
}

/** LocalSend's send sheet: the file, then one row per place it can go; a press on a row sends it there. */
const sendView = DropsDef.fragment((h, model: DropModel) => {
  const sending = model.sending
  if (sending === null) return []
  const targets = model.targets
  return h.div
    .attr('data-drop-send', sending.name)
    .class(styles.detail)
    .children(
      h.p.class(styles.title).children(`Send ${sending.name} · ${bytes(sending.size)}`),
      // AirDrop shows the thing itself while it asks where it goes: a picture on its way looks like one here too.
      sending.mediaType.startsWith('image/')
        ? h.img
            .attr('data-drop-send-preview', '')
            .class(styles.sendPreview)
            .attr('src', `data:${sending.mediaType};base64,${sending.base64}`)
            .attr('alt', sending.name)
        : [],
      targets === null
        ? h.p.class(panelClasses.note).children('Looking for devices and installations…')
        : targets.length === 0
          ? h.p
              .attr('data-drop-no-targets', '')
              .class(panelClasses.note)
              .children(
                'No device or installation to send to: pair a phone or a laptop with notre pair, or add an installation with notre peers discover <url> --accept.',
              )
          : h.ul.class(styles.targets).children(
              ...targets.map((candidate, index) =>
                h.li.children(
                  Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DropMessage.ClickedTarget({ index }) })
                    .attr('data-drop-target', candidate.label)
                    .class(styles.target)
                    .children(
                      h.span.class(styles.title).children(candidate.label),
                      h.span
                        .class(styles.facts)
                        .children(`${targetKind(candidate.target)} · ${candidate.online === null ? 'not checked' : candidate.online ? 'online' : 'offline'}`),
                    ),
                ),
              ),
            ),
      h.div.class(styles.actions).children(
        Button(h, { props: { type: 'button' }, onPress: DropMessage.CancelledSend() })
          .attr('data-drop-action', 'cancel-send')
          .class(buttonClasses.ghostSm)
          .children('Cancel'),
      ),
    )
})

/** The box the panel shows: what arrived, or what it sent; and Send file, which starts a send from the disk. */
const boxView = DropsDef.fragment((h, model: DropModel) =>
  h.div
    .attr('role', 'group')
    .attr('aria-label', 'Drop box')
    .class(styles.boxes)
    .children(
      Button(h, { props: { type: 'button' }, onPress: DropMessage.Switched({ box: 'inbox' }) })
        .attr('data-drop-box', 'inbox')
        .attr('aria-pressed', String(model.box === 'inbox'))
        .class(model.box === 'inbox' ? buttonClasses.secondarySm : buttonClasses.ghostSm)
        .children('Inbox'),
      Button(h, { props: { type: 'button' }, onPress: DropMessage.Switched({ box: 'outbox' }) })
        .attr('data-drop-box', 'outbox')
        .attr('aria-pressed', String(model.box === 'outbox'))
        .class(model.box === 'outbox' ? buttonClasses.secondarySm : buttonClasses.ghostSm)
        .children('Sent'),
      Button(h, { props: { type: 'button', disabled: model.busy }, onPress: DropMessage.ClickedSendFile() })
        .attr('data-drop-action', 'send-file')
        .class(`${buttonClasses.secondarySm} ${styles.sendFile}`)
        .children('Send file'),
    ),
)

/**
 * The image viewer: the whole picture on the page's own stage, with the name it arrived under and the way to save it. It
 * is AirDrop's Quick Look, so a drop never sends the person to another panel to see what arrived.
 */
const imageView = DropsDef.fragment((h, model: DropModel) => {
  const src = shownPicture(model, model.viewing)
  const name = model.rows.find(each => each.id === model.viewing)?.name ?? model.opened?.name ?? 'the picture'
  return Dialog(h, {
    key: `drop-image-${model.instance}`,
    props: { open: src !== '', id: `drop-image-${model.instance}` },
    onEmit: { RequestedOpen: () => undefined, RequestedClose: () => DropMessage.ClickedCloseImage(), Settled: () => undefined },
    view: (dialog: AlertDialogParts) =>
      h.div
        .attr('data-drop-image-view', src === '' ? '' : model.viewing)
        .children(
          dialog
            .portal(h.dialog)
            ?.children(
              dialog.backdrop(h.div.class(styles.backdrop)),
              dialog
                .viewport(h.div.class(styles.viewport))
                .children(
                  dialog
                    .popup(h.div.class(styles.popup))
                    .children(
                      dialog.title(h.h2.class(srOnly)).children(name),
                      h.div
                        .class(styles.viewerTop)
                        .children(
                          dialog
                            .initialFocus(h.button)
                            .attr('type', 'button')
                            .attr('aria-label', 'Close')
                            .attr('data-drop-action', 'close-image')
                            .class(styles.iconButton)
                            .on('click', DropMessage.ClickedCloseImage())
                            .children('Close'),
                          h.span.class(styles.viewerName).children(name),
                          h.a.attr('href', src).attr('download', name).attr('data-drop-download', '').class(styles.iconButton).children('Save'),
                        ),
                      h.div.class(styles.stage).children(h.img.attr('data-drop-image', model.viewing).class(styles.full).attr('src', src).attr('alt', name)),
                    ),
                ),
            ),
        ),
  })
})

/**
 * The pictures a paste offers this panel: an `image/*` file from the clipboard, and only for the panel it was pasted in,
 * so two Drops panels never both start sending one paste. Anything else, a text paste included, is left to the page.
 */
export const pastedImages = (pasted: { readonly files: ReadonlyArray<globalThis.File>; readonly inside: boolean }): ReadonlyArray<globalThis.File> =>
  pasted.inside ? pasted.files.filter(file => file.type.startsWith('image/')) : []

/** Whether a paste landed in this panel: a section a click focuses, so `tabindex="0"` makes ⌘V land here. */
const pastedInside = (event: ClipboardEvent, instance: string): boolean => {
  const target = event.target
  const element = target instanceof Element ? target : globalThis.document?.activeElement
  return element instanceof Element && element.closest(`[data-drop-instance="${instance}"]`) !== null
}

/**
 * The browser's `paste` on this panel, read inside the listener: a real paste's `clipboardData` is emptied when the
 * event's dispatch ends, so a screenshot read one task later is an empty list and the paste is lost.
 */
const pasteStream = (instance: string): Stream.Stream<typeof DropMessage.Type> =>
  typeof globalThis.document === 'undefined'
    ? Stream.empty
    : Stream.callback<typeof DropMessage.Type>(queue =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const listener = (event: ClipboardEvent) => {
              const files = pastedImages({ files: [...(event.clipboardData?.files ?? [])], inside: pastedInside(event, instance) })
              if (files.length > 0) Queue.offerUnsafe(queue, DropMessage.GotSendFiles({ files }))
            }
            globalThis.document.addEventListener('paste', listener)
            return listener
          }),
          listener => Effect.sync(() => globalThis.document?.removeEventListener('paste', listener)),
        ),
      )

export const DropsNoDeps = DropsDef.make({
  init: $ =>
    $.set({
      received: false,
      instance: 'drop',
      box: defaultBox,
      rows: [],
      openId: '',
      opened: null,
      payload: null,
      revealed: '',
      download: null,
      thumbs: {},
      pictures: {},
      unreadable: {},
      asked: [],
      viewing: '',
      key: '',
      busy: false,
      notice: '',
      error: '',
      sending: null,
      targets: null,
      dropping: false,
    })
      .run(LoadDrops.make({ box: defaultBox }))
      .run(RegisterDropKey.make()),
  update: {
    Loaded: ($, { instance, box, drops }) => {
      const { next, wanted } = withThumbs({ ...$.model, received: true, instance, box, rows: [...drops], busy: false, error: '' })
      return wanted.length === 0 ? $.set(next) : $.set(next).run(LoadThumbs.make({ wanted }))
    },
    Switched: ($, { box }) =>
      $.evolve({ received: false, box, rows: [], openId: '', opened: null, payload: null, revealed: '', download: null, viewing: '', error: '' }).run(
        LoadDrops.make({ box }),
      ),
    // An arrival is an inbox event: the sent box never changes under the person reading it.
    Watched: ($, { event }) => {
      if ($.model.box !== 'inbox') return $.evolve({})
      const rows =
        event.kind === 'snapshot' ? [...event.drops] : [...event.drops.filter(drop => !$.model.rows.some(row => row.id === drop.id)), ...$.model.rows]
      const { next, wanted } = withThumbs({ ...$.model, rows })
      return wanted.length === 0 ? $.set(next) : $.set(next).run(LoadThumbs.make({ wanted }))
    },
    ClickedOpen: ($, { id }) => $.evolve({ busy: true, notice: '', error: '' }).run(OpenDrop.make({ id })),
    // Opening another drop drops the one before it: a revealed secret never outlives its own detail.
    Opened: ($, { drop, payload }) => {
      const { next, wanted } = withThumbs({
        ...$.model,
        busy: false,
        openId: drop.id,
        opened: drop,
        payload,
        revealed: '',
        download: null,
        viewing: '',
        error: '',
      })
      const opening = $.set(next).run(...pictureRead(next, drop.id))
      return wanted.length === 0 ? opening : opening.run(LoadThumbs.make({ wanted }))
    },
    Closed: $ => $.evolve({ openId: '', opened: null, payload: null, revealed: '', download: null, viewing: '' }),
    Thumbs: ($, { read, failed }) => {
      const answered = new Set([...Object.keys(read), ...Object.keys(failed)])
      const { next, wanted } = withThumbs({
        ...$.model,
        thumbs: { ...$.model.thumbs, ...read },
        unreadable: { ...$.model.unreadable, ...failed },
        asked: $.model.asked.filter(id => !answered.has(id)),
      })
      return wanted.length === 0 ? $.set(next) : $.set(next).run(LoadThumbs.make({ wanted }))
    },
    ClickedImage: ($, { id }) => $.evolve({ viewing: id }).run(...pictureRead($.model, id)),
    // A picture that cannot be read whole keeps its thumbnail, and the notice says why.
    Picture: ($, { id, src, why }) => (src === '' ? $.evolve({ notice: why }) : $.evolve({ pictures: { ...$.model.pictures, [id]: src } })),
    ClickedCloseImage: $ => $.evolve({ viewing: '' }),
    ClickedHide: $ => $.evolve({ revealed: '' }),
    ClickedReveal: $ => {
      const payload = $.model.payload
      if (payload === null || payload.kind !== 'secret') return $.evolve({})
      return $.evolve({ busy: true, error: '' }).run(RevealSecret.make({ id: $.model.openId, envelope: payload.envelope }))
    },
    Revealed: ($, { id, text }) => (id === $.model.openId ? $.evolve({ busy: false, revealed: text }) : $.evolve({ busy: false })),
    ClickedAccept: ($, { id }) => $.evolve({ busy: true, notice: '', error: '' }).run(AcceptDrop.make({ id })),
    Accepted: ($, { id, reference }) =>
      $.evolve({
        busy: false,
        revealed: '',
        notice: `Accepted into this installation's secret store as ${reference}.`,
        opened: $.model.opened === null ? null : { ...$.model.opened, status: 'accepted' },
        rows: $.model.rows.map(row => (row.id === id ? { ...row, status: 'accepted' as const } : row)),
      }),
    ClickedDecline: ($, { id }) => $.evolve({ busy: true, notice: '', error: '' }).run(DeclineDrop.make({ id })),
    Declined: ($, { id }) =>
      $.evolve({
        busy: false,
        notice: 'Declined: the payload is gone, the row stays as a record.',
        openId: $.model.openId === id ? '' : $.model.openId,
        opened: $.model.opened?.id === id ? null : $.model.opened,
        payload: $.model.opened?.id === id ? null : $.model.payload,
        revealed: '',
        rows: $.model.rows.map(row => (row.id === id ? { ...row, status: 'declined' as const } : row)),
      }),
    ClickedRevoke: ($, { id }) => $.evolve({ busy: true, notice: '', error: '' }).run(RevokeDrop.make({ id })),
    Revoked: ($, { id }) =>
      $.evolve({
        busy: false,
        notice: 'Revoked: it can no longer be opened.',
        rows: $.model.rows.map(row => (row.id === id ? { ...row, status: 'revoked' as const } : row)),
      }),
    ClickedDownload: ($, { artifact, name }) => $.evolve({ busy: true, notice: '', error: '' }).run(DownloadFile.make({ artifact, name })),
    Downloaded: ($, { name, href }) => $.evolve({ busy: false, download: { name, href } }),
    KeyReady: ($, { key }) => $.evolve({ key: key === '' ? $.model.key : key }),
    Failed: ($, { message }) => $.evolve({ busy: false, error: message }),
    ClickedSendFile: $ => $.run(HtmlFiles.pick(picked => DropMessage.GotSendFiles({ files: picked.files }), { multiple: false })),
    GotSendFiles: ($, { files }) => {
      const [file, ...others] = files
      if (file === undefined) return $.evolve({ dropping: false })
      return $.evolve({
        dropping: false,
        busy: true,
        sending: null,
        targets: null,
        error: '',
        notice: others.length === 0 ? '' : `One file per drop: sending ${file.name}, then drop the others one by one.`,
      })
        .run(ReadSendFile.make({ file }))
        .run(LoadTargets.make())
    },
    SendFileReady: ($, { name, size, mediaType, base64 }) => $.evolve({ busy: false, sending: { name, size, mediaType, base64 } }),
    TargetsLoaded: ($, { targets }) => $.evolve({ targets: [...targets] }),
    ClickedTarget: ($, { index }) => {
      const candidate = $.model.targets?.[index]
      const file = $.model.sending
      if (candidate === undefined || file === null) return $.evolve({})
      return $.evolve({ busy: true, error: '' }).run(SendFile.make({ target: candidate.target, label: candidate.label, file }))
    },
    // The sent file is a row of Sent: the panel shows it there, read again so the box holds the whole page.
    SentFile: ($, { drop, label }) => {
      const sent = $.evolve({
        busy: false,
        sending: null,
        targets: null,
        notice: `Sent ${drop.name ?? 'the file'} to ${label}.`,
        box: 'outbox',
        rows: [drop, ...($.model.box === 'outbox' ? $.model.rows : [])],
      })
      return $.model.box === 'outbox' ? sent : sent.run(LoadDrops.make({ box: 'outbox' }))
    },
    CancelledSend: $ => $.evolve({ busy: false, sending: null, targets: null }),
    DragEntered: $ => $.evolve({ dropping: true }),
    DragLeft: $ => $.evolve({ dropping: false }),
  },
  subscriptions: ({ model }) => [
    // The inbox follows `drop.watch` while it is drawn: an arrival lands without a reload, and the sent box needs none.
    model.box === 'inbox'
      ? Subscription.make('drop-inbox', defaultBox, () =>
          Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(dropWatch, {})))).pipe(
            Stream.map(event => DropMessage.Watched({ event })),
            Stream.catchCause(() => Stream.make(DropMessage.Failed({ message: 'drop.watch stopped: reopen the panel to follow arrivals again.' }))),
          ),
        )
      : false,
    // A pasted screenshot is a drop like a dragged one, and the panel it landed in is the one that takes it.
    Subscription.make('drop-paste', model.instance, instance => pasteStream(instance)),
  ],
  view: (h, model) =>
    h.section
      .attr('id', 'drop-panel')
      .attr('data-drop-instance', model.instance)
      // A lane a click focuses: a section is not focusable otherwise, and a paste lands on whatever holds the focus.
      .attr('tabindex', '0')
      .attr('aria-busy', String(model.busy))
      .attr('data-panel-page', '')
      .attr('data-dropping', model.dropping ? '' : undefined)
      .class(`${panelClasses.pageLane} ${styles.lane}`)
      .dropTarget({ accepts: ['Files'], dropEffect: 'copy' })
      .on('dragenter', () => DropMessage.DragEntered())
      .on('dragleave', () => DropMessage.DragLeft())
      .on('drop', ({ files }) => DropMessage.GotSendFiles({ files }))
      .children(
        PanelParts.header(h, {
          title: 'Drops',
          count: model.received && model.error === '' ? model.rows.length : undefined,
          subtitle: 'Files and secrets sent between people of this installation and other installations.',
        }),
        boxView(h, model),
        sendView(h, model),
        model.error === '' ? h.p.attr('id', 'drop-error') : PanelParts.error(h, { message: model.error, id: 'drop-error' }),
        model.notice === ''
          ? []
          : h.p.attr('id', 'drop-notice').attr('data-drop-notice', '').attr('role', 'status').class(panelClasses.note).children(model.notice),
        !model.received
          ? model.error === ''
            ? PanelParts.loading(h, { label: 'Reading drops', marker: 'data-drop-loading' })
            : []
          : model.rows.length === 0
            ? // A failed read knows nothing about the list: the alert says why, and no empty state claims there is none.
              model.error === ''
              ? h.div
                  .attr('id', 'drop-empty')
                  .attr('data-drop-empty', '')
                  .children(
                    model.box === 'inbox'
                      ? PanelParts.empty(h, {
                          icon: panelIcons.inbox,
                          title: 'Nothing arrived yet',
                          text: 'A drop lands here the moment someone sends you one, without a reload.',
                        })
                      : PanelParts.empty(h, {
                          icon: panelIcons.inbox,
                          title: 'Nothing sent yet',
                          text: 'Send one with the drop tool, or from a terminal with notre drop.',
                        }),
                  )
              : []
            : h.ul
                .attr('id', 'drop-list')
                .attr('data-drop-list-box', model.box)
                .class(panelClasses.list)
                .children(...model.rows.map(row => rowView(h, model, row))),
        detailView(h, model),
        imageView(h, model),
      ),
})

/** Drops on Effect UI: every read and write goes through the page's own connection. */
export const Drops = DropsNoDeps.pipe(
  Component.provide([
    LoadDrops.layer,
    RegisterDropKey.layer,
    OpenDrop.layer,
    RevealSecret.layer,
    AcceptDrop.layer,
    DeclineDrop.layer,
    RevokeDrop.layer,
    DownloadFile.layer,
    LoadThumbs.layer,
    LoadPicture.layer,
    ReadSendFile.layer,
    LoadTargets.layer,
    SendFile.layer,
  ]),
)

export default { component: Drops, events: DropsEvents } satisfies IslandModule
