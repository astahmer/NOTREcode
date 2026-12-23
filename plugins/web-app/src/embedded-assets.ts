/**
 * The built web UI, as `{ "/path": "<base64 of the brotli>" }`, replaced in the `notre` binary by `apps/cli/build.ts` (its
 * rolldown `load` hook answers this module with the generated map). A source checkout leaves it `null` and reads
 * `apps/web/dist` from disk instead; a checkout with neither answers 503 with the build command.
 */
export const embeddedAssets: Record<string, string> | null = null
