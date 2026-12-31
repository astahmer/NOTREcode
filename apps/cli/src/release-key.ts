import { Effect, Layer, Option } from 'effect'
import { SecureRandom, Signature } from 'effect/crypto'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { cliErrors } from './errors.ts'

/**
 * The key `notre update` trusts. A release ships `SHA256SUMS` beside its binaries, and a checksum published next to the
 * bytes proves only that the two agree: an upload token, a compromised bucket or a rerouted mirror can publish both. So
 * `.github/workflows/release-cli.yml` also writes `SHA256SUMS.sig`, an Ed25519 signature over the exact bytes of
 * `SHA256SUMS`, made with `secrets.NOTRECODE_RELEASE_SIGNING_KEY` (see `tooling/release-sign/`). This module holds the
 * public half and the one check: a release whose checksum is not signed by this key is refused, and `--allow-unsigned` is
 * the explicit opt-in that installs it anyway — never the default.
 *
 * The key is a constant in the binary on purpose: it is what makes the check mean something, so it moves by a commit
 * that the owner of the seed reviews, never by configuration a downloaded release could set.
 */

/**
 * The base64 Ed25519 public key the release workflow signs `SHA256SUMS` with: the public half of the seed in
 * `secrets.NOTRECODE_RELEASE_SIGNING_KEY` (generated 2026-12-05 by `node tooling/release-sign/main.ts keygen`).
 */
const releasePublicKey = 'SRFWnL1uIWG3yIMY5JUuhJOd/Cjy1E7oNCMMRotQgl4='

const encoder = new TextEncoder()
const fromBase64 = (text: string) => Uint8Array.from(atob(text.trim()), char => char.charCodeAt(0))

/** Where the signing primitive comes from: WebCrypto, the same layer `tooling/cache` signs its entries with. */
const cryptography = Signature.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto))

/** Whether these exact `SHA256SUMS` bytes carry `publicKey`'s signature, given the `.sig` file's base64 text. */
const signedBy = (input: { readonly sums: string; readonly signature: string; readonly publicKey: string }) =>
  Effect.gen(function* () {
    const service = yield* Signature.Signature
    const key = yield* Signature.publicKey(Signature.ed25519, fromBase64(input.publicKey)).pipe(Effect.option)
    if (Option.isNone(key)) return false
    const verified = yield* service.verify(key.value, fromBase64(input.signature), encoder.encode(input.sums)).pipe(Effect.option)

    return Option.getOrElse(verified, () => false)
  }).pipe(Effect.provide(cryptography))

const unreachable = (url: string, error: unknown) =>
  cliErrors.failure(
    `cannot read ${url}: ${error instanceof Error ? error.message : String(error)}`,
    'Check the network and any proxy settings, then run `notre update` again; nothing changed.',
  )

/**
 * The release's `SHA256SUMS.sig`, or `None` when the release publishes none. A bucket answers 403 for a key that is not
 * there, which is why it counts as missing too: the release is then unsigned, and an unsigned release is refused below.
 */
const signatureAt = Effect.fn('signature at')(function* (url: string) {
  const client = yield* HttpClient.HttpClient
  const response = yield* client.execute(HttpClientRequest.get(url)).pipe(
    Effect.mapError(error => unreachable(url, error)),
    Effect.timeoutOption('1 minute'),
  )
  if (Option.isNone(response))
    return yield* cliErrors.failure(`reading ${url} took longer than a minute`, 'Check the network, then run `notre update` again; nothing changed.')
  const status = response.value.status
  if (status === 404 || status === 403) return Option.none<string>()
  if (status !== 200)
    return yield* cliErrors.failure(
      `${url} answered HTTP ${String(status)}`,
      'The release is incomplete or the origin is wrong; check `NOTRECODE_RELEASE_API`, then run `notre update` again.',
    )

  return Option.some(yield* response.value.text.pipe(Effect.mapError(error => unreachable(url, error))))
})

/**
 * `notre update`'s signature check: the release's `SHA256SUMS` must be the one the release key signed. `allowUnsigned` is
 * the `--allow-unsigned` flag, which installs a release that is unsigned or signed by someone else — an explicit choice,
 * so the report says it, and it is never on by default.
 */
export const verifyReleaseSums = (input: {
  /** The bytes the release advertises as its checksums. */
  readonly sums: string
  /** Where they came from: `<sumsUrl>.sig` is the signature beside them. */
  readonly sumsUrl: string
  readonly allowUnsigned: boolean
  /** The key to trust: this module's constant, or a test's own. */
  readonly publicKey?: string | undefined
}) =>
  Effect.gen(function* () {
    const publicKey = input.publicKey ?? releasePublicKey
    const signature = yield* signatureAt(`${input.sumsUrl}.sig`)
    if (Option.isNone(signature)) {
      if (input.allowUnsigned) return 'unsigned' as const
      return yield* cliErrors.failure(
        `the release publishes no SHA256SUMS.sig: ${input.sumsUrl} is a checksum nobody signed`,
        'Nothing was installed. A release that carries no signature came from something other than `.github/workflows/release-cli.yml`; check the release page, or pass `--allow-unsigned` to install it anyway.',
        'not_applied',
      )
    }
    if (!(yield* signedBy({ sums: input.sums, signature: signature.value, publicKey }))) {
      if (input.allowUnsigned) return 'unsigned' as const
      return yield* cliErrors.failure(
        `SHA256SUMS.sig does not sign this SHA256SUMS: ${input.sumsUrl} is not the checksum file NOTREcode signed`,
        'Nothing was installed: the checksum and its signature disagree, so the download may have been altered. Run `notre update` again; if it keeps failing, report it — or pass `--allow-unsigned` to install it anyway.',
        'not_applied',
      )
    }

    return 'verified' as const
  }).pipe(Effect.provide(FetchHttpClient.layer))
