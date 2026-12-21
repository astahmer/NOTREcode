/**
 * The script ssh runs on a worker: it reads the enrollment token, the byte count of the fleet worker bundle and the
 * bundle itself from stdin, then runs that worker until it drains. ssh transports only this script and the loopback
 * tunnel; the workspace and the tests travel through fleet.
 *
 * stdin stays open for the whole run, and its end is the signal that the sender is gone. A laptop that crashes or drops
 * off the network leaves no one to drain the worker, and the fleet worker reconnects forever by design (2026-12-12: one
 * outlived its crashed sender by an hour), so a reader in the background stops the worker when stdin ends. The reader is
 * the shell's `read` builtin rather than a `cat`: killing it after a normal drain then leaves no child holding the SSH
 * channel open.
 */
export const bootstrap = (input: { readonly port: string; readonly workerId: string }) =>
  [
    'set -eu',
    'umask 077',
    'export PATH="$HOME/.nix-profile/bin:$HOME/.local/bin:$PATH"',
    'command -v node pnpm bash tar flock sha256sum head >/dev/null || { echo "Missing worker tools; see verification/README.md" >&2; exit 1; }',
    'IFS= read -r NOTRECODE_ENROLLMENT_TOKEN',
    'export NOTRECODE_ENROLLMENT_TOKEN',
    'IFS= read -r bytes',
    'case "$bytes" in "" | *[!0-9]*) echo "test:remote sent no worker size" >&2; exit 1;; esac',
    // On disk, not in /tmp: a tmpfs /tmp is memory, and the snapshot plus node_modules is gigabytes of it on the host
    // that runs out of memory first. A run killed before its trap leaves its folder; the next run takes the stale ones.
    // Not under ~/.cache or ~/.local either: oxlint obeys every .gitignore above the checkout, also outside a git
    // repository, and a home .gitignore commonly lists `/.cache` or `*.local` (2026-12-13: lint read 0 files on a host).
    'runs="$HOME/.notrecode-test-remote/runs"',
    'mkdir -p -- "$runs"',
    `find "$runs" -mindepth 1 -maxdepth 1 -type d -name 'run.????????' -mmin +720 -exec rm -rf -- {} +`,
    // The blob cache outlives one run: a repeat sync sends only the content hashes this host does not hold yet. It
    // lives under the cache directory worker.sh already owns, and entries nobody touched for 14 days are dropped.
    'blobs="${XDG_CACHE_HOME:-$HOME/.cache}/notrecode/test-remote/blobs"',
    'mkdir -p -- "$blobs"',
    'find "$blobs" -mindepth 1 -maxdepth 1 -type f -mmin +20160 -delete 2>/dev/null || true',
    'home=$(mktemp -d "$runs/run.XXXXXXXX")',
    `case "$home" in "$runs"/run.????????) trap 'rm -rf -- "$home"' EXIT;; *) exit 1;; esac`,
    'head -c "$bytes" > "$home/worker.mjs"',
    // A sender that goes away stops the worker's whole process tree, children first: the shard's bash, its sleep
    // inhibitor and every test process under it, including ones that left the worker's process group. Killing only the
    // worker pid left a running shard or a helper like caffeinate behind as orphans (2026-12-21).
    'tree_pids() { local c; for c in $(pgrep -P "$1" 2>/dev/null || true); do tree_pids "$c"; done; printf "%s\\n" "$1"; }',
    'exec 3<&0',
    `node "$home/worker.mjs" --url ws://127.0.0.1:${input.port} --id ${input.workerId} --labels heavy-tests --tools node,pnpm --slots 2 --one-shot --home "$home" --blob-cache "$blobs" </dev/null 3<&- &`,
    'worker=$!',
    '{ while IFS= read -r -u 3 _; do :; done; tree_pids "$worker" > "$home/tree.pids"; while IFS= read -r p; do kill -TERM "$p" 2>/dev/null || true; done < "$home/tree.pids"; sleep 1; while IFS= read -r p; do kill -KILL "$p" 2>/dev/null || true; done < "$home/tree.pids"; } &',
    'sender=$!',
    'exec 3<&-',
    'code=0',
    'wait "$worker" || code=$?',
    'if [ -e "$home/tree.pids" ]; then wait "$sender" 2>/dev/null || true; else kill "$sender" 2>/dev/null || true; fi',
    'exit "$code"',
  ].join('\n')

/** What the sender writes on stdin before it holds it open: the token line, the bundle's byte count, the bundle. */
export const bootstrapInput = (input: { readonly token: string; readonly source: Uint8Array }): ReadonlyArray<Uint8Array> => [
  new TextEncoder().encode(`${input.token}\n${String(input.source.byteLength)}\n`),
  input.source,
]
