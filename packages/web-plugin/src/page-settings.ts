import { Effect, Schema, Stream } from 'effect'
import type { KernelClient } from './client.ts'

/**
 * What a panel reads of the page's settings: the `web.*` values the shell follows, and one thread's setting as Settings
 * stores it (its model route). The page owns the config plugin, and a plugin may not depend on it (`config →
 * plugin-manager → threads` is a cycle), so a panel reads settings through this view, named by the shell at boot
 * (`apps/web/src/web/web-settings.ts`), the `page-registry` shape.
 */
export interface PageSettings {
  /** The values of `keys` now and after each change to one of them; an unset key is its default. */
  readonly follow: (keys: ReadonlyArray<string>) => Stream.Stream<ReadonlyArray<Schema.Json | undefined>, never, KernelClient>
  /** One setting as it holds for a thread (`config.values`): its own value, else the installation's, else the default. */
  readonly thread: (options: { readonly thread: string; readonly key: string }) => Effect.Effect<Schema.Json | undefined, unknown, KernelClient>
  /** Whether the thread itself sets it, rather than taking the installation's value or the default (`config.get`: a value says nothing of where it came from). */
  readonly threadSets: (options: { readonly thread: string; readonly key: string }) => Effect.Effect<boolean, unknown, KernelClient>
  /** Writes one thread-scoped setting (`config.set`). */
  readonly setThread: (options: { readonly thread: string; readonly key: string; readonly value: Schema.Json }) => Effect.Effect<void, unknown, KernelClient>
  /** Takes one thread-scoped setting back out (`config.unset`), so the thread reads the default again. */
  readonly unsetThread: (options: { readonly thread: string; readonly key: string }) => Effect.Effect<void, unknown, KernelClient>
  /** Writes one installation-scoped setting (`config.set`). */
  readonly setInstallation: (options: { readonly key: string; readonly value: Schema.Json }) => Effect.Effect<void, unknown, KernelClient>
  /** Takes one installation-scoped setting back out (`config.unset`), so the installation reads the default again. */
  readonly unsetInstallation: (options: { readonly key: string }) => Effect.Effect<void, unknown, KernelClient>
}

const empty: PageSettings = {
  follow: () => Stream.empty,
  thread: () => Effect.succeed(undefined),
  threadSets: () => Effect.succeed(false),
  setThread: () => Effect.void,
  unsetThread: () => Effect.void,
  setInstallation: () => Effect.void,
  unsetInstallation: () => Effect.void,
}

let view: PageSettings = empty

/** The page's settings as a panel reads them; before the shell names one, nothing is set and nothing follows. */
export const pageSettings = {
  of: (): PageSettings => view,
  provide: (next: PageSettings): void => {
    view = next
  },
}
