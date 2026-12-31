import { makeKernel } from '@notrecode/kernel/kernel'
import { type Plugin } from '@notrecode/kernel/plugin'
import { type IsolationGrant, type IsolationOptions, makePluginHost } from '@notrecode/plugin-host'
import { Cause, Effect, Exit, FileSystem, Path } from 'effect'
import * as Digest from 'effect/crypto/Digest'
import type { ChildProcessSpawner } from 'effect/process'
import { type CheckResult, type Finding, Results } from './report.ts'
import type { SmokeCall } from './runtime-checks.ts'

/** How an installed plugin runs untrusted: its content directory, entry and the grant its manifest asks for. */
export interface IsolationTarget {
  /** The plugin's content root; the child may read all of it. Its imports must resolve from there (`effect`, `@notrecode/kernel`). */
  readonly directory: string
  /** The entry module, relative to `directory`. */
  readonly entry: string
  /** The grant the user would give: exactly what the manifest's `capabilities.access` requests. */
  readonly grant: IsolationGrant
  /** Encoded calls that must succeed through the bridge. */
  readonly smoke?: ReadonlyArray<SmokeCall>
  /** Plugins the child's operations need on the host side (they run in-process, as built-ins would). */
  readonly requires?: ReadonlyArray<Plugin<never>>
  readonly options?: IsolationOptions
}

/** How much of a cause one report line holds: what a terminal line shows. Longer text is cut and marked with `…`. */
const causeGraphemes = 160

const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })

/** A text as the characters a person sees, so a cut never splits an emoji or an accent from its letter. */
const graphemesOf = (text: string): ReadonlyArray<string> => Array.from(segmenter.segment(text), part => part.segment)

/** A sentence ends on `.`, `!` or `?` followed by whitespace or the end of the text; a dot in `plugin.ts` is not one. */
const endsSentence = (parts: ReadonlyArray<string>, index: number) =>
  /[.!?]/u.test(parts[index] ?? '') && (index + 1 === parts.length || /\s/u.test(parts[index + 1] ?? ''))

/**
 * A failed load's cause as one line a person can act on: the first non-empty line of `reason`, ended at its first
 * sentence, so the lines a child's error carries behind it (its own second line, a stack) never reach the report.
 *
 * A sentence longer than a report line keeps its end and drops its start behind a leading `…`: the start is the host's
 * scaffolding (`setup failed for …; Cause([Fail(…): …:`) and the end is where the plugin names what is wrong. A line
 * with no sentence end is cut on a word at the width and marked with a trailing `…`.
 */
export const compactCause = (reason: string): string => {
  const line = (reason.split('\n').find(each => each.trim() !== '') ?? '').trim()
  const parts = graphemesOf(line)
  const sentence = parts.findIndex((_, index) => endsSentence(parts, index))
  if (sentence >= 0 && sentence + 1 <= causeGraphemes) return parts.slice(0, sentence + 1).join('')
  if (sentence < 0) {
    if (parts.length <= causeGraphemes) return line
    let cut = causeGraphemes
    while (cut > 0 && (parts[cut - 1] ?? '').trim() !== '') cut -= 1
    const kept = cut === 0 ? parts.slice(0, causeGraphemes) : parts.slice(0, cut)
    return `${kept.join('').trimEnd()}…`
  }
  // The `…` that marks where the kept part starts takes the last seat of the line.
  let from = sentence + 2 - causeGraphemes
  while (from < sentence && (parts[from] ?? '').trim() !== '') from += 1
  return `…${parts
    .slice(from, sentence + 1)
    .join('')
    .trimStart()}`
}

/**
 * `isolated-grants`: the plugin loads as an installed plugin does without `trusted` — a `node --permission` child with
 * only `grant` — through the plugin host's generated-shim path, its operations register on the host kernel, and each
 * smoke call succeeds across the bridge.
 */
export const checkIsolatedGrants = (options: {
  readonly id: string
  readonly version: string
  readonly operations: ReadonlyArray<string>
  readonly target: IsolationTarget
  /** In-process plugins the host kernel serves beside the child: the target's requirements and a `tools.exposed` base. */
  readonly base: ReadonlyArray<Plugin<never>>
}): Effect.Effect<CheckResult, never, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const work = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-conformance-' })
      const shims = path.join(work, 'installed')
      yield* fs.makeDirectory(shims, { recursive: true })
      const root = path.relative(shims, yield* fs.realPath(options.target.directory))
      const spec = { id: options.id, version: options.version, root, entry: options.target.entry, grant: options.target.grant }
      yield* fs.writeFileString(path.join(shims, `${options.id}.plugin.ts`), `export const isolated = ${JSON.stringify(spec)}\n`)
      const kernel = yield* makeKernel(options.base)
      const host = yield* makePluginHost({
        kernel,
        sources: [{ name: 'installed', directory: shims }],
        historyDirectory: path.join(work, 'history'),
        base: options.base,
        ...(options.target.options === undefined ? {} : { isolation: options.target.options }),
      })
      const outcome = yield* Effect.exit(host.reload)
      const findings: Array<Finding> = []
      const fix =
        'Request every capability the plugin uses in capabilities.access of notrecode.plugin.json, and make its imports resolve from its own folder.'
      if (Exit.isFailure(outcome)) {
        findings.push({ severity: 'error', message: 'the plugin host failed to load it', fix })
        return Results.of('isolated-grants', findings)
      }
      if (outcome.value._tag !== 'Reloaded') {
        const reason = 'reason' in outcome.value ? compactCause(String(outcome.value.reason)) : outcome.value._tag
        findings.push({ severity: 'error', message: `the isolated load ended ${outcome.value._tag}: ${reason}`, fix })
        return Results.of('isolated-grants', findings)
      }
      const registered = new Set((yield* kernel.operations).map(operation => operation.id))
      for (const id of options.operations)
        if (!registered.has(id)) findings.push({ severity: 'error', operation: id, message: 'not registered by the isolated child', fix })
      const calls = yield* Effect.forEach(options.target.smoke ?? [], call =>
        Effect.map(Effect.exit(kernel.invokeEncoded(call.operation, call.input)), (exit): ReadonlyArray<Finding> =>
          Exit.isSuccess(exit) ? [] : [{ severity: 'error', operation: call.operation, message: 'the smoke call failed across the bridge', fix }],
        ),
      )

      findings.push(...calls.flat())
      return Results.of('isolated-grants', findings, `grant ${JSON.stringify(options.target.grant)}`)
    }).pipe(
      Effect.catchCause(cause =>
        Effect.succeed(
          Results.of('isolated-grants', [
            {
              severity: 'error',
              message: `the isolated host failed: ${Cause.pretty(cause).split('\n')[0] ?? 'unknown'}`.slice(0, 600),
              fix: 'Check that the plugin folder exists and its requirements load in-process (the base plugins).',
            },
          ]),
        ),
      ),
      Effect.provide(Digest.layerWebCrypto),
      Effect.withSpan('conformance isolated-grants', { attributes: { plugin: options.id } }),
    ),
  )
