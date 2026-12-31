/**
 * Why `codex app-server` stopped before it started, when the reason is its SQLite state store. It opens `state_5.sqlite`
 * (and `goals_1.sqlite`…) in its home first; a directory left at one of their `-shm`/`-wal` paths (measured on the
 * owner's Mac twice, 2026-11-26 and 2026-12-11: another tool mirroring the home created them) or a lock another process
 * holds makes it exit with `failed to initialize sqlite state runtime` / `unable to open database file` (code 14).
 * That is a machine problem, not a sign-out, and it stops turns and quota reads alike. Null for any other reason.
 */
export const codexStateStoreHint = (input: { readonly binary: string; readonly home: string; readonly reason: string }): string | null =>
  /state runtime|state DB|unable to open database file/i.test(input.reason)
    ? `${input.binary} cannot open its SQLite state in ${input.home}: SQLite needs each \`-shm\` and \`-wal\` path there to be a file, so a folder left at one of them, or a lock another process holds, stops it before it starts. List them (\`ls -ld ${input.home}/*.sqlite*\`), move any directory out of the way (an empty one: \`rmdir\` it), then retry.`
    : null
