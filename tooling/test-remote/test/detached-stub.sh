#!/usr/bin/env bash
# detached-stub.sh <part>: the real client and the real host.sh over a fake `ssh` that runs the command on this machine
# with a home per host, and a fake `pnpm` whose install writes a small vitest. That vitest reads the test files it is given:
# RED fails, HOLD waits for a file, SILENT ends green without a word about the file. Every wait is for a signal with a
# bound; the bound is only reached when a case fails. The parts share nothing and each is a few seconds long. `remote` asks the
# client in the process of the test that runs this part (stub-part.ts); `client` is a process of its own (main.ts), for a
# claim about that process. The parts `stop`, `cut` and `held` are such claims and belong to detached.system.test.ts.
set -u
PART=${1:-}
: "${DETACHED_SERVED:?run it with: pnpm exec vitest run tooling/test-remote/test/detached -t \"<part>:\"}"
want() { [ "$PART" = "$1" ]; }
HERE=$(cd "$(dirname "$0")/../../.." && pwd)
T=$(cd "$(mktemp -d)" && pwd -P) || exit 1
ENDS=$HERE/tooling/test-remote/test/ends-with-stub.sh
trap 'bash "$ENDS" "$T"' EXIT
bash "$ENDS" "$T" $$ & disown $!
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; [ ! -s "$T/err" ] || sed 's/^/     said: /' "$T/err"; fail=$((fail + 1)); fi; }
until_file() { for _ in $(seq 1 200); do [ -e "$1" ] && return 0; sleep 0.05; done; return 1; }
# The process that serves a host's queue has ended: the next submit starts one with its own switches.
drained() { for _ in $(seq 1 100); do [ -d "$T/$1/d" ] || break; (exec 9>"$T/$1/d/drain.lock"; flock -n 9) && break; sleep 0.1; done; }
# The newest host script on a, asked as the client asks it.
on_a() { local v; for v in "$T"/a/d/host-*.sh; do :; done; HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$v" "$@"; }
# This test may itself run inside a detached run, whose switches would reach the queue under test, and whose test map
# would answer for a checkout it does not know.
unset ${!NOTRECODE_TEST_DETACHED_@} NOTRECODE_TEST_MAP SHARD_HOSTS_FILE
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t STUB=$T NOTRECODE_HOME=$T/none XDG_CACHE_HOME=$T/cache
mkdir -p "$T/bin" "$T/answers" "$T/w/t" "$T/w/tooling/test-remote"
# macOS scans every executable it has not seen, one at a time for the whole machine: every fake is one committed file under
# another name (warm-lander.sh of the land queue measured it).
fake_command() { ln -sf "$HERE/tooling/land-queue/test/fake-command.sh" "$1/$2"; cat >"$1/$2.fake"; }
fake_command "$T/bin" ssh <<'E'
while [ "$1" != -- ]; do case $1 in ConnectTimeout=*) limit=$1;; esac; shift; done
[ -e "$STUB/off-$2" ] && { echo "$2 $limit" >>"$STUB/refused"; echo "ssh: connect to host $2 port 22: Operation timed out" >&2; exit 255; }
# Every system folder of a Linux host has a flock, so the host without one is told so by the shell itself.
if [ -e "$STUB/no-flock-$2" ]; then command() { [ "$*" = "-v flock" ] && return 1; builtin command "$@"; }; export -f command; fi
case $3 in *'.sh" wait '*) echo "$2" >>"$STUB/waits";; esac
# One host's own switches, where the two must differ.
[ -e "$STUB/env-$2" ] && . "$STUB/env-$2"
export HOME=$STUB/$2; unset XDG_CACHE_HOME; exec bash -c "$3"
E
cat >"$T/vitest.mjs" <<'E'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
let rc = 0
if (process.argv[2] === 'list') {
  const files = fs.readdirSync('t').map(name => ({ file: `${process.cwd()}/t/${name}` }))
  fs.writeFileSync(process.argv.find(arg => arg.startsWith('--json=')).slice(7), JSON.stringify(files))
  process.exit(0)
}
const compiled = process.argv.find(arg => arg.startsWith('--fsModuleCachePath='))?.slice(20)
fs.appendFileSync(`${process.env.STUB}/compiled`, `${compiled ?? '-'}\n`)
if (compiled) fs.writeFileSync(`${compiled}/module`, '')
for (const file of process.argv.slice(2).filter(arg => arg.endsWith('.test.ts'))) {
  const text = fs.readFileSync(file, 'utf8'), at = Date.now(), red = text.includes('RED')
  fs.appendFileSync(`${process.env.STUB}/ran`, `${file}\n`)
  if (text.includes('SAYS')) {
    console.log('\u001b[32mfirst line\u001b[39m\nsecond line')
    fs.writeFileSync(`${process.env.STUB}/said`, '')
  }
  if (text.includes('TALKS')) console.log('first words\nand more')
  // As play-watch.sh does while someone plays on this PC: the queue's `slowed` file is touched during the run.
  if (text.includes('SLOWED')) fs.writeFileSync(`${process.env.HOME}/d/slowed`, '')
  // As a typecheck: a process in a session of its own, which the end of this group does not reach.
  if (text.includes('OWN')) {
    const own = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30_000)'], { detached: true, stdio: 'ignore' })
    own.unref()
    fs.writeFileSync(`${process.env.STUB}/own`, String(own.pid))
  }
  if (text.includes('HOLD')) fs.writeFileSync(`${process.env.STUB}/holding`, String(process.pid))
  if (text.includes('HOLD')) while (!fs.existsSync(`${process.env.STUB}/go`)) await new Promise(done => setTimeout(done, 20))
  if (text.includes('AFTER_GO')) console.log('after release')
  if (text.includes('SILENT') && !fs.existsSync(`${process.env.STUB}/speak`)) continue
  if (text.includes('RECORD') && process.env.NOTRECODE_SCREENSHOTS === '1') {
    fs.writeFileSync('shots/one.png', Buffer.from([...Buffer.from('new\0image'), 255]))
    fs.writeFileSync('shots/added.txt', 'added\n')
    fs.writeFileSync('shots/budget.txt', 'budget 2\n')
  }
  // As the kernel does when memory is short: a red written first, then the end of the whole run.
  const short = `${process.env.STUB}/short`
  if (text.includes('SHORT') && fs.existsSync(short) && Number(fs.readFileSync(short, 'utf8')) > 0) {
    fs.writeFileSync(short, String(Number(fs.readFileSync(short, 'utf8')) - 1))
    console.log(`\n@@notre-file ${JSON.stringify({ file, state: 'failed', at, ms: 5, passed: 0, failed: 1, skipped: 0, reds: ['is starved'] })}`)
    process.kill(process.pid, 'SIGKILL')
  }
  if (red) rc = 1
  console.log(`\n@@notre-file ${JSON.stringify({ file, state: red ? 'failed' : 'passed', at, ms: 5, passed: red ? 0 : 1, failed: red ? 1 : 0, skipped: 0, reds: red ? ['is red'] : [], slow: text.includes('LATE') ? 1 : 0 })}`)
}
process.exit(rc)
E
for h in a b; do
  mkdir -p "$T/$h/.nix-profile/bin"
  printf 'echo "$*" >>"%s/installs"\nmkdir -p node_modules/vitest && cp "%s/vitest.mjs" node_modules/vitest/\nmkdir -p node_modules/.pnpm && cp pnpm-lock.yaml node_modules/.pnpm/lock.yaml\n' "$T" "$T" | fake_command "$T/$h/.nix-profile/bin" pnpm
  printf 'echo "$*" >>"%s/awake"\nwhile case $1 in -*) [ "$1" != -- ];; *) false;; esac; do shift; done\n[ "$1" = -- ] && shift\nexec "$@"\n' "$T" | fake_command "$T/$h/.nix-profile/bin" systemd-inhibit
  ln -s "$(command -v node)" "$T/$h/.nix-profile/bin/node"
  command -v flock >/dev/null && ln -s "$(command -v flock)" "$T/$h/.nix-profile/bin/flock"
done
cd "$T/w" || exit 1
printf 'node_modules\n.notrecode/\n.tmp/\n' >.gitignore; echo '{}' >package.json; : >pnpm-lock.yaml
for f in one two three; do echo "// $f" >"t/$f.test.ts"; done; echo '// HOLD' >t/hold.test.ts; echo '// SILENT' >t/silent.test.ts; ln -s t/one.test.ts link
mkdir -p tooling/typecheck; echo "import fs from 'node:fs'; const held = process.env.NOTRECODE_TYPECHECK_WAITS_FILE; const ms = Number(fs.existsSync('lock-held') && fs.readFileSync('lock-held', 'utf8')); if (ms) { if (held) fs.writeFileSync(held, 'pid 7 (/ws/other)'); await new Promise(done => setTimeout(done, ms)); if (held) fs.rmSync(held) } console.log('error TS1'); process.exit(fs.existsSync('type-error') ? 1 : 0)" >tooling/typecheck/main.ts
git init -q -b main . && git add -A && git commit -qm base && git update-ref refs/remotes/origin/main HEAD
export PATH=$T/bin:$PATH NOTRECODE_TEST_DETACHED_ROOT='$HOME/d' NOTRECODE_TEST_DETACHED_STARVE_SECONDS=0
export NOTRECODE_TEST_DETACHED_RESERVE_MB=0 NOTRECODE_TEST_DETACHED_WORKER_MB=1 NOTRECODE_TEST_DETACHED_HEAVY_MB=1 NOTRECODE_TEST_DETACHED_MIN_DISK_MB=1 NOTRECODE_TEST_DETACHED_LANE_DISK_MB=1 NOTRECODE_TEST_DETACHED_GATE_LOCK=$T/gate NOTRECODE_TEST_DETACHED_GATE_SHARDS=$T/shards NOTRECODE_TEST_DETACHED_SLICE=
hosts() { export NOTRECODE_TEST_REMOTE_WORKERS=$1; }
client() { node "$HERE/tooling/test-remote/main.ts" "$@" 2>"$T/err"; }
remote() {
  local id code
  exec 8<>"/dev/tcp/127.0.0.1/$DETACHED_SERVED" || return 99
  { printf '%s\0' "$#" "$T/answers" "$PWD" main.ts "$@"; env -0; printf '\0'; } >&8
  read -r id code <&8 || { echo "detached-stub: no answer for $1" >&2; exec 8>&-; return 99; }
  exec 8>&-; mv "$T/answers/$id.err" "$T/err"
  [ "$1" = submit ] && cp "$T/err" "$T/err.submit"
  [ "$1" = log ] && cp "$T/err" "$T/err.log"
  cat "$T/answers/$id.out"; return "$code"
}
ran() { grep -c "$1" "$T/ran" 2>/dev/null || true; }
# On host a: submit with no process to serve the queue, then serve it one run at a time.
queue() { NOTRECODE_TEST_DETACHED_LAUNCHER=: remote submit "$@"; }
serve() { local v; for v in "$T"/a/d/host-*.sh; do :; done; env HOME="$T/a" NOTRECODE_TEST_DETACHED_ROOT="$T/a/d" NOTRECODE_TEST_DETACHED_LANES=1 "$@" bash "$v" drain; }
state() { cat "$T/a/d/runs/$1/state"; }
at() { awk -v name="$2" '$1 == name {print $2}' "$T/a/d/runs/$1/events"; }
serving() { pgrep -f "^[^ ]*bash $T/a/d/host-[^ ]* drain$"; }
end_queue() { # SIGNAL, for host a
  local all pid parent
  all=" $(serving | tr '\n' ' ')"
  # The queue is the one whose parent is another program; a subshell that ended meanwhile has no parent to show.
  queue=; for pid in $all; do parent=$(ps -o ppid= -p "$pid" | tr -d ' '); [[ -z $parent || $all = *" $parent "* ]] || queue=$pid; done
  [ -n "$queue" ] || { echo "end_queue: no queue among:$all"; grep . "$T"/a/d/runs/*/state; tail -5 "$T/a/d/drain.log"; } >&2
  kill "$1" "$queue"
  for _ in $(seq 1 60); do serving >/dev/null || break; sleep 0.1; done
}

if want verdict; then
hosts a=a
id=$(remote submit unit t/one.test.ts t/two.test.ts); out=$(remote wait "$id" 20); rc=$?
check "green: exit 0, both files and their tests counted" '[ $rc = 0 ] && echo "$out" | grep -q "^Green: 2 files, 2 tests"'
again=$(remote submit unit t/one.test.ts t/two.test.ts)
check "the same files on the same tree join the first run" '[ "$again" = "$id" ] && grep -q joining "$T/err" && [ "$(ran one.test)" = 1 ]'
echo '// RED' >t/one.test.ts
id=$(remote submit unit t/one.test.ts t/two.test.ts); out=$(remote wait "$id" 20); rc=$?
check "an uncommitted edit travels, and its red is named: exit 1" '[ $rc = 1 ] && echo "$out" | grep -q "✗ t/one.test.ts > is red"'
check "the red verdict names the command that repeats it" 'echo "$out" | grep -q "run unit --fresh t/one.test.ts"'
before=$(ran one.test); again=$(remote submit unit t/one.test.ts t/two.test.ts); remote wait "$again" 20 >/dev/null
check "a red every file answered is joined, not run again" '[ "$again" = "$id" ] && [ "$(ran one.test)" = "$before" ]'
again=$(remote submit unit --fresh t/one.test.ts t/two.test.ts); remote wait "$again" 20 >/dev/null; rc=$?
check "--fresh runs it again under the same id" '[ $rc = 1 ] && [ "$again" = "$id" ] && [ "$(ran one.test)" = $((before + 1)) ]'
check "the queue holds the machine awake" 'grep -q "what=sleep:idle.*host-.*drain" "$T/awake"'
check "a second tree with the same packages installs nothing" '[ "$(wc -l <"$T/installs" | tr -d " ")" = 1 ]'
fi

if want files; then
hosts a=a; echo '// new' >t/added.test.ts
out=$(remote run unit t/added.test.ts); rc=$?
check "a new file nobody committed runs" '[ $rc = 0 ] && [ "$(ran added.test)" = 1 ]'
rm t/added.test.ts; remote submit unit t/added.test.ts >/dev/null; rc=$?
check "a link arrives as a link" '[ "$(readlink "$T/a/d/lanes/1/link")" = t/one.test.ts ]'
check "a deleted file is refused, not green" '[ $rc != 0 ] && grep -q "no unit test file matches" "$T/err"'
out=$(remote run unit t/silent.test.ts t/two.test.ts); rc=$?
check "exit code 0 without a word about a requested file is not green" '[ $rc = 1 ] && echo "$out" | grep -q "^Incomplete" && echo "$out" | grep -q "t/silent.test.ts"'
check "a wait for an id nobody knows is an error" 'remote wait 0123456789abcdef 0; [ $? = 2 ]'
fi

if want log; then
hosts a=a; echo '// HOLD SAYS' >t/hold.test.ts
id=$(remote submit unit t/hold.test.ts t/two.test.ts); until_file "$T/said"
out=$(remote log "$id"); rc=$?; listed=$(remote ls)
check "a run still on its way shows what it wrote so far, without the reporter's own lines" '[ $rc = 0 ] && grep -q "running, last" "$T/err.log" && echo "$out" | grep -q "^second line" && ! echo "$out" | grep -q "@@notre-file"'
check "ls says the load, the memory, the room, and how far each run is" 'echo "$listed" | grep -q "^machine: load.* MB of memory free, room for" && echo "$listed" | grep -q "^$id running .* unit [01]/2 files, 0 red, rc=, for "'
touch "$T/go"; remote wait "$id" 20 >/dev/null; rm "$T/go"
out=$(remote log "$id" 1); check "a green run keeps its log, and the count cuts it" '[ "$(echo "$out" | wc -l | tr -d " ")" = 1 ]'
out=$(remote log "$id" --grep "^first (line|word)\$"); check "a pattern with spaces and shell signs arrives whole, and colours do not hide a line" '[ "$out" = "first line" ]'
remote log "$id" --grep "(" >/dev/null; bad=$?; remote log "$id" --grep zebra >/dev/null; none=$?
check "a broken pattern is refused, one nothing matches says so" '[ $bad = 2 ] && [ $none = 0 ] && grep -q "no line matches" "$T/err.log"'
check "an id nobody knows names the command that lists them" 'remote log 0123456789abcdef >/dev/null; [ $? = 2 ] && grep -q -- "-- ls" "$T/err.log"'
fi

if want stop; then
hosts a=a
id=$(client submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"; out=$(remote wait "$id" 0); rc=$?
check "the run lives on when its client has ended, and a wait that ends first says still running: exit 75" '[ $rc = 75 ] && grep -q "Still running" "$T/err"'
other=$(remote submit unit t/three.test.ts); remote stop "$id" >/dev/null; out=$(remote wait "$id" 20); rc=$?
check "a stopped run is not green" '[ $rc = 1 ] && ! echo "$out" | grep -q "^Green"'
out=$(remote wait "$other" 20); rc=$?
check "the run beside it is untouched" '[ $rc = 0 ]'
touch "$T/go"; again=$(remote submit unit t/hold.test.ts); out=$(remote wait "$again" 20); rc=$?; rm "$T/go"
check "a stopped run is replaced, not joined" '[ $rc = 0 ] && [ "$again" = "$id" ] && echo "$out" | grep -q "^Green: 1 files"'
fi

if want cut; then
hosts a=a
echo '// HOLD cap' >t/hold.test.ts; out=$(NOTRECODE_TEST_DETACHED_CAP_SECONDS=1 remote run unit t/hold.test.ts); rc=$?
touch "$T/go"; again=$(remote run unit t/hold.test.ts); after=$?; rm "$T/go"
check "a run cut at its time limit is replaced, not joined" '[ $rc = 1 ] && [ $after = 0 ] && echo "$again" | grep -q "^Green"'
fi

if want lockwait; then
hosts a=a
echo 3500 >lock-held; NOTRECODE_TEST_DETACHED_CAP_SECONDS=2 remote run typecheck >/dev/null; rc=$?
check "the time a typecheck waits for another one is no part of its limit" '[ $rc = 0 ]'
echo 60000 >lock-held; id=$(NOTRECODE_TEST_DETACHED_LOCK_WAIT_SECONDS=1 remote submit typecheck); remote wait "$id" 20 >/dev/null; rc=$?; rm lock-held
check "that wait has a limit of its own, and the end names what it waited for" '[ $rc = 1 ] && grep -q "waited 1 s for the typecheck of pid 7 (/ws/other)" "$T/a/d/runs/$id/log"'
fi

if want held; then
hosts a=a
NOTRECODE_TEST_DETACHED_WAIT_SECONDS=0 client unit t/hold.test.ts >"$T/held" & held=$!
for _ in $(seq 1 200); do [ "$(grep -c "Still running" "$T/err")" -ge 2 ] && break; sleep 0.05; done
kill -0 $held; alive=$?; touch "$T/go"; wait $held; rc=$?; rm "$T/go"
check "it holds through every wait that ends first, and answers once" '[ $alive = 0 ] && [ $rc = 0 ] && grep -q "^Green: 1 files" "$T/held"'
fi

# `ps` names what the wait is now; the id of the process is the one the caller started.
now_is() { for _ in $(seq 1 200); do ps -o command= -p "$1" | grep -q "$2" && return 0; sleep 0.05; done; return 1; }
# child_of PID READER: what it asks with, once it is there: a program has its name before it starts another one. On Linux the reader
# of its output is its child too.
child_of() { for _ in $(seq 1 200); do pgrep -P "$1" | grep -vxF "${2:-none}" && return 0; sleep 0.05; done; return 1; }
# Its reader is a process on an ordinary pipe, as a caller's is: macOS says nothing of a named one whose reader is gone.
if want caller-gone; then
hosts a=a; export NOTRECODE_TEST_DETACHED_WAIT_SECONDS=1; id=$(remote submit unit t/hold.test.ts)
node "$HERE/tooling/test-remote/main.ts" wait "$id" > >(exec bash -c 'echo $$ >"$1"; exec sleep 60' reads "$T/reader") 2>"$T/err" & waits=$!
now_is $waits 'hold[.]pl'; until_file "$T/reader"; reader=$(cat "$T/reader"); asked=$(child_of $waits "$reader"); kill -STOP "$asked"; kill "$reader"
wait $waits; rc=$?; kill -CONT "$asked" 2>/dev/null
for _ in $(seq 1 100); do kill -0 "$asked" 2>/dev/null || break; sleep 0.05; done
check "a wait nobody reads any more ends, also while its connection hangs, and takes that along" '[ $rc = 141 ] && [ -n "$asked" ] && ! kill -0 "$asked" 2>/dev/null'
# The same command from a copy whose client somebody is editing.
mkdir -p "$T/copy/tooling" && cp -R "$HERE/tooling/test-remote" "$T/copy/tooling/" && echo 'const = 1' >"$T/copy/tooling/test-remote/main.ts"
out=$(node "$T/copy/tooling/test-remote/again.ts" wait "$id" 2>&1); rc=$?
check "a client that no longer loads is not a red run: exit 75, and the command that collects it" '[ $rc = 75 ] && echo "$out" | grep -q "The run is fine" && echo "$out" | grep -q -- "-- wait $id$"'
touch "$T/go"; remote wait "$id" 20 >/dev/null; rm "$T/go"
fi

if want stands-in; then
hosts a=a; export NOTRECODE_TEST_DETACHED_WAIT_SECONDS=1
echo '// HOLD TALKS RED' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts)
node "$HERE/tooling/test-remote/main.ts" wait "$id" >"$T/waited" 2>"$T/err" & waits=$!
now_is $waits 'hold[.]pl'; small=$?
for _ in $(seq 1 200); do grep -q "and more" "$T/waited" && break; sleep 0.05; done; grep -q "and more" "$T/waited"; live=$?
touch "$T/go"; wait $waits; rc=$?; rm "$T/go"
check "a wait whose run goes on is no Node process, and still shows what the run prints" '[ $small = 0 ] && [ $live = 0 ]'
check "the same process then answers for the run, and repeats no line it has shown" '[ $rc = 1 ] && grep -q "✗ t/hold.test.ts > is red" "$T/waited" && [ "$(grep -c "and more" "$T/waited")" = 1 ]'
echo '// HOLD ended' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts)
node "$HERE/tooling/test-remote/main.ts" wait "$id" >"$T/waited" 2>"$T/err" & waits=$!
now_is $waits 'hold[.]pl'; until_file "$T/a/d/runs/$id/pid"; asked=$(child_of $waits); kill $waits; wait $waits; rc=$?
for _ in $(seq 1 100); do kill -0 "$asked" 2>/dev/null || break; sleep 0.05; done
check "a wait that is ended takes its connection along, and leaves the run" '[ $rc = 143 ] && [ -n "$asked" ] && ! kill -0 "$asked" 2>/dev/null && [ "$(state "$id")" = running ]'
node "$HERE/tooling/test-remote/main.ts" wait "$id" >"$T/waited" 2>"$T/err" & waits=$!
now_is $waits 'hold[.]pl'; asked=$(child_of $waits); kill "$asked"
for _ in $(seq 1 200); do [ "$(grep -c "Still running" "$T/err")" -ge 1 ] && now_is $waits again.ts && break; sleep 0.05; done; touch "$T/go"; wait $waits; rc=$?; rm "$T/go"
check "a connection that breaks is made again" '[ $rc = 0 ] && grep -q "^Green: 1 files" "$T/waited"'
fi

# A command with runs hands its process to hold.pl while a run goes on (no Node process), and the process that comes back ends
# as the command did in its own: the last lines, the exit code, and, in a terminal, no hand-over at all.
if want light; then
hosts a=a; export NOTRECODE_TEST_DETACHED_WAIT_SECONDS=1
echo '// HOLD TALKS RED' >t/hold.test.ts
node "$HERE/tooling/test-remote/main.ts" unit t/hold.test.ts >"$T/light" 2>"$T/err" & light=$!
now_is $light 'hold[.]pl'; handed=$?
touch "$T/go"; wait $light; rc=$?; rm "$T/go"
check "a command with one run is hold.pl while the run goes on, and comes back with the run's red line and exit code 1" '[ $handed = 0 ] && [ $rc = 1 ] && grep -q "✗ t/hold.test.ts > is red" "$T/light" && [ "$(grep -c "✗ t/hold.test.ts > is red" "$T/light")" = 1 ]'
echo '// HOLD ended' >t/hold.test.ts
node "$HERE/tooling/test-remote/main.ts" unit t/hold.test.ts >"$T/light" 2>"$T/err" & light=$!
now_is $light 'hold[.]pl'; handed=$?
touch "$T/go"; wait $light; rc=$?; rm "$T/go"
check "and a green run comes back with its line and exit code 0" '[ $handed = 0 ] && [ $rc = 0 ] && grep -q "^Green: 1 files" "$T/light"'
# In a terminal the command keeps its Node process: only it knows the person's width and keys.
: >"$T/waits"; echo '// HOLD TALKS RED' >t/hold.test.ts
# Its stdin is a FIFO this stub keeps open: `script` ends its session when its stdin reaches end of file, as /dev/null is.
mkfifo "$T/in"; exec 9<>"$T/in"
# `--fresh`: the same file on the same tree may have a run that ended already (the case above), and a joined one ends at once.
# Darwin's script requires a terminal on stdin. Allocate a fresh pty and propagate the child's exit status.
if [ "$(uname)" = Darwin ]; then
  python3 -c 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' node "$HERE/tooling/test-remote/main.ts" run unit --fresh t/hold.test.ts <&9 >"$T/term" 2>"$T/err" & term=$!
else script -qfec "node '$HERE/tooling/test-remote/main.ts' run unit --fresh t/hold.test.ts" /dev/null <&9 >"$T/term" 2>"$T/err" & term=$!; fi
# The Node client is read at its first look, while it still waits: the run may end soon after.
for _ in $(seq 1 200); do [ "$(wc -l <"$T/waits")" -ge 1 ] && break; sleep 0.05; done
node_pid=$(child_of $term); kept=1; [ -n "$node_pid" ] && ps -o command= -p "$node_pid" | grep -q 'main[.]ts' && kept=0
for _ in $(seq 1 200); do [ "$(wc -l <"$T/waits")" -ge 2 ] && break; sleep 0.05; done; looks=$(wc -l <"$T/waits")
touch "$T/go"; wait $term; rc=$?; rm "$T/go"
check "in a terminal the command stays a Node process while its run goes on, and ends as before" '[ "$looks" -ge 2 ] && [ $kept = 0 ] && [ $rc = 1 ] && grep -q "is red" "$T/term"'
# Two runs (25 system files of three runs): the codes of all three give one exit code, the red one's.
names=$(for n in $(seq 10 34); do echo "t/s$n.system.test.ts"; done); for f in $names; do echo '// batch' >"$f"; done; echo '// HOLD TALKS RED' >t/s34.system.test.ts
node "$HERE/tooling/test-remote/main.ts" system $names >"$T/many" 2>"$T/err" & many=$!
now_is $many 'hold[.]pl'; handed=$?
for _ in $(seq 1 200); do [ "$(wc -l <"$T/waits")" -ge 2 ] && break; sleep 0.05; done
touch "$T/go"; wait $many; rc=$?; rm "$T/go"
check "runs one after another come back with every line and the red code" '[ $handed = 0 ] && [ $rc = 1 ] && [ "$(grep -c "^Green" "$T/many")" = 2 ] && grep -q "is red" "$T/many"'
# A variable that names another run is ignored: no ending of this command is performed for it.
echo '// HOLD ended' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); touch "$T/go"; remote wait "$id" 20 >/dev/null; rm "$T/go"
other='{"waiting":"0000000000000000","ids":[],"codes":[],"ending":{"_tag":"handover","tested":"other"}}'
NOTRECODE_TEST_REMOTE_AFTER=$other node "$HERE/tooling/test-remote/main.ts" wait "$id" >"$T/other" 2>"$T/err"; rc=$?
check "a variable for another run is ignored: a plain wait ends with the run and prints no other ending" '[ $rc = 0 ] && ! grep -q "handover" "$T/err" "$T/other"'
mine=$(printf '{"waiting":"%s","ids":[],"codes":[],"ending":{"_tag":"handover","tested":"mine"}}' "$id")
NOTRECODE_TEST_REMOTE_AFTER=$mine node "$HERE/tooling/test-remote/main.ts" wait "$id" >"$T/mine" 2>"$T/err"; rc=$?
check "the same variable naming this run performs its ending, once" '[ $rc = 0 ] && [ "$(grep -c "\[handover\] green on mine" "$T/err")" = 1 ]'
fi

# A single part needs its host label. Two parts need independent output positions.
if want light-hosts; then
hosts a=a,b=b; export NOTRECODE_TEST_DETACHED_WAIT_SECONDS=1
echo '// HOLD AFTER_GO' >t/hold.test.ts
node "$HERE/tooling/test-remote/main.ts" unit t/hold.test.ts >"$T/light" 2>"$T/err" & light=$!
now_is $light 'hold[.]pl'; handed=$?
touch "$T/go"; wait $light; rc=$?; rm "$T/go"
check "the helper labels live output with its host" '[ $handed = 0 ] && [ $rc = 0 ] && [ "$(grep -c "^\[[ab]\] after release$" "$T/light")" = 1 ]'

for h in a b; do mkdir -p "$T/$h/d"; printf 't/two.test.ts\t60000\nt/three.test.ts\t60000\n' >>"$T/$h/d/durations.tsv"; echo 0 >"$T/$h/d/idle"; done
echo '// TALKS RED' >t/two.test.ts; echo '// HOLD' >t/three.test.ts
id=$(remote submit unit t/two.test.ts t/three.test.ts)
: >"$T/waits"
node "$HERE/tooling/test-remote/main.ts" wait "$id" >"$T/light" 2>"$T/err" & light=$!
for _ in $(seq 1 200); do [ "$(wc -l <"$T/waits")" -ge 4 ] && break; sleep 0.05; done
touch "$T/go"; wait $light; rc=$?
check "a finished host's output appears once while its peer keeps running" '[ -d "$T/a/d/runs/$id" ] && [ -d "$T/b/d/runs/$id" ] && [ $rc = 1 ] && [ "$(grep -c "and more" "$T/light")" = 1 ]'
fi

# Several runs whose first one talks: the process that came back prints the lines of each run, and only what each one printed.
if want light-several; then
hosts a=a; export NOTRECODE_TEST_DETACHED_WAIT_SECONDS=1; : >"$T/waits"
names=$(for n in $(seq 10 34); do echo "t/s$n.system.test.ts"; done); for f in $names; do echo '// batch' >"$f"; done
echo '// HOLD TALKS' >t/s10.system.test.ts; echo '// TALKS RED' >t/s34.system.test.ts
node "$HERE/tooling/test-remote/main.ts" system $names >"$T/several" 2>"$T/err" & several=$!
now_is $several 'hold[.]pl'; handed=$?
for _ in $(seq 1 200); do [ "$(wc -l <"$T/waits")" -ge 2 ] && break; sleep 0.05; done
touch "$T/go"; wait $several; rc=$?; rm "$T/go"
check "runs one after another where the first talks: every line of the later run is printed, and the red code comes back" '[ $handed = 0 ] && [ $rc = 1 ] && [ "$(grep -c "and more" "$T/several")" = 2 ] && [ "$(grep -c "first words" "$T/several")" = 2 ] && grep -q "is red" "$T/several"'
fi

# A run with a note (what `unit --changed` left out) that hold.pl stands in for: the note is printed once, as the Node client prints it.
if want light-note; then
hosts a=a; export NOTRECODE_TEST_DETACHED_WAIT_SECONDS=1
mkdir -p .jj node_modules/vitest && cp "$T/vitest.mjs" node_modules/vitest/; echo .jj >>.git/info/exclude; echo '// HOLD' >t/new.test.ts; : >mod.ts
printf 'case "$*" in *root) echo "%s";; *diff*) printf "A t/new.test.ts\\nA mod.ts\\n";; esac\n' "$T/w" | fake_command "$T/bin" jj
node "$HERE/tooling/test-remote/main.ts" unit --changed >"$T/noted" 2>"$T/err" & noted=$!
now_is $noted 'hold[.]pl'; handed=$?
touch "$T/go"; wait $noted; rc=$?; rm "$T/go"
check "a note that hold.pl carries is printed exactly once" '[ $handed = 0 ] && [ $rc = 0 ] && grep -q "^Green (narrowed): 1 files" "$T/noted" && [ "$(grep -c "^Narrowed:" "$T/noted")" = 1 ]'
fi

if want whole; then
# One look lasts a second here, and the run ends only after three.
hosts a=a; export NOTRECODE_TEST_DETACHED_WAIT_SECONDS=1
(remote run unit t/hold.test.ts >"$T/ran-whole"; echo $? >"$T/ran-whole.rc") & whole=$!
until_file "$T/waits"; id=$(ls "$T/a/d/runs")
for _ in $(seq 1 200); do [ "$(wc -l <"$T/waits")" -ge 3 ] && break; sleep 0.05; done; looks=$(wc -l <"$T/waits"); touch "$T/go"; wait $whole; rm "$T/go"
check "a run is followed until it has ended, however many looks that takes" '[ "$looks" -ge 3 ] && [ "$(cat "$T/ran-whole.rc")" = 0 ] && grep -q "^Green: 1 files" "$T/ran-whole"'
echo '// HOLD again' >t/hold.test.ts; : >"$T/waits"; id=$(remote submit unit t/hold.test.ts)
check "a submitted run names the one command that ends with it" 'grep -q -- "-- wait $id ends with the run" "$T/err.submit"'
(remote wait "$id" >"$T/waited"; echo $? >"$T/waited.rc") & whole=$!
for _ in $(seq 1 200); do [ "$(wc -l <"$T/waits")" -ge 3 ] && break; sleep 0.05; done; looks=$(wc -l <"$T/waits")
gone() { HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$(ls "$T"/a/d/host-*.sh | head -1)" wait "$id" 10 "$@" | true; echo "${PIPESTATUS[0]}"; }
check "a wait on the host ends at once when its caller is gone, with the output of the run or without" '[ "$(gone) $(gone live 0)" = "3 3" ]'
remote wait "$id" 0 >/dev/null; bounded=$?; touch "$T/go"; wait $whole; rm "$T/go"
check "and so does a wait, while one that names its seconds ends after them" '[ "$looks" -ge 3 ] && [ $bounded = 75 ] && [ "$(cat "$T/waited.rc")" = 0 ] && grep -q "^Green: 1 files" "$T/waited"'
fi

# The stand-in gate lives until a line reaches its pipe.
# A process that names the stub's folder, so it ends with a stub that is killed.
gate_until() { exec bash -c 'read -r _ <>"$1"' gate "$1"; }
gate_starts() { mkfifo "$T/gate-ends"; gate_until "$T/gate-ends" & gate=$!; mkdir -p "$T/gate" "$T/a/d"; echo $gate >"$T/gate/pid"; echo 100 >"$T/a/d/idle"; }
gate_ends() { echo >"$T/gate-ends"; wait $gate; gate=; rm -r "$T/gate" "$T/gate-ends"; }
if want gate; then
hosts a=a; gate_starts
id=$(remote submit unit t/one.test.ts); remote wait "$id" 1 >/dev/null; rc=$?; cp "$T/err" "$T/said-wait"
check "beside a landing gate that is not in its slice nothing starts, and the wait says why it stays" '[ $rc = 75 ] && [ ! -e "$T/a/d/runs/$id/pid" ] && grep -q "waits for a landing gate there.*the only host it may use" "$T/said-wait"'
other=$(remote submit unit t/two.test.ts)
# The gate ends while two runs wait, and the next one is there before the queue looks again: one run starts, not both.
# Its pipe keeps its name: a gate that starts late would open the old name, end at once, and leave `gate_ends` waiting for ever.
echo '// HOLD owed' >t/hold.test.ts; mkfifo "$T/gate-ends-2"; gate_until "$T/gate-ends-2" & next=$!
echo $next >"$T/gate/pid"; echo >"$T/gate-ends"; wait $gate; gate=$next; ln -sf "$T/gate-ends-2" "$T/gate-ends"
remote wait "$id" 20 >/dev/null; rc=$?; remote wait "$other" 1 >/dev/null; held=$?
echo "the first wait ended $rc, the second $held; runs with a process: $(cd "$T/a/d/runs" && ls -d */pid | tr '\n' ' ')"
check "after a gate one waiting run starts, also when the next gate is already there, and only one" '[ $rc = 0 ] && [ $held = 75 ] && [ ! -e "$T/a/d/runs/$other/pid" ]'
check "and the run says that a gate was there" 'grep -q "free-mb [0-9]* gate$" "$T/a/d/runs/$id/measured" && [ -e "$T/a/d/runs/$id/gate" ]'
mv "$T/gate" "$T/was-gate"; remote wait "$other" 20 >/dev/null; rc=$?
check "and the other one when no gate is left" '[ $rc = 0 ]'
drained a; free=$(remote ls); mkdir "$T/shards"; : >"$T/shards/$gate"; busy=$(remote ls)
# Its number, on a file from before that process started: the shard died without removing its file, and the number came round.
touch -t 202001010000 "$T/shards/$gate"; reused=$(remote ls); mv "$T/was-gate" "$T/gate"; gate_ends
check "a shard of a gate on another host counts as a gate, and a dead one's file does not, also when a later process has its number" '! echo "$free$reused" | grep -q "gate runs here" && echo "$busy" | grep -q "gate runs here" && ! remote ls | grep -q "gate runs here"'
fi

# A host that cannot fence a gate, with its switch on: one run of test files goes on beside the gate.
if want seat; then
hosts a=a; export NOTRECODE_TEST_DETACHED_FREE_MB=5000; gate_starts; echo 4500 >"$T/a/d/beside-gate"; echo '// HOLD page' >t/page.system.test.ts
printf '%s\t90000\n' t/page.system.test.ts t/two.test.ts >"$T/a/d/durations.tsv"
id=$(remote submit system t/page.system.test.ts); until_file "$T/a/d/runs/$id/pid"; other=$(remote submit unit t/two.test.ts)
check "one system run starts beside a landing gate, with one worker" '[ "$(state "$id")" = running ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 1 ] && [ -e "$T/a/d/runs/$id/gate" ]'
# The next gate is there while the run beside the first one still goes on.
mkfifo "$T/gate-ends-2"; gate_until "$T/gate-ends-2" & next=$!; echo $next >"$T/gate/pid"; echo >"$T/gate-ends"; wait $gate; gate=$next; ln -sf "$T/gate-ends-2" "$T/gate-ends"
touch "$T/a/d/beside-gate"; remote wait "$other" 1 >/dev/null; rc=$?
check "it outlives its gate, which ends without waiting for it, and the next gate gets no second one" '[ $rc = 75 ] && [ "$(state "$id")" = running ] && [ ! -e "$T/a/d/runs/$other/pid" ]'
touch "$T/a/d/beside-gate" "$T/go"; remote wait "$other" 20 >/dev/null; rc=$?
check "the next one starts beside that gate when it has ended" '[ $rc = 0 ] && [ -e "$T/a/d/runs/$other/gate" ] && [ "$(at "$other" picked)" -ge "$(at "$id" ended)" ]'
gate_ends; unset NOTRECODE_TEST_DETACHED_FREE_MB
fi

# Which run may start beside a gate, asked of the queue's own loop over run folders written here: nothing is started.
if want 'seat-turns'; then
{ cat "$HERE/tooling/test-remote/disk.sh"; sed '/^verb=/,$d' "$HERE/tooling/test-remote/host.sh"; } >"$T/functions.sh"
gate_starts; d=$T/a/d; echo 4500 >"$d/beside-gate"
printf '%s\t%s\n' t/page.ts 90000 t/half.ts 150000 t/rest.ts 149000 t/edge.ts 150000 t/long.ts 473000 >"$d/durations.tsv"
waits() { # ID PROJECT MINUTES IT HAS WAITED [FILE [ITS TEST FILES]]
  local dir=$d/runs/$1; mkdir -p "$dir"; echo waiting >"$dir/state"; echo "$2" >"$dir/project"; echo "$1" >"$dir/owner"; echo 4 >"$dir/want"
  : >"$dir/files"; [ "$2" = typecheck ] || printf '%s\n' ${5:-t/page.ts} >"$dir/files"
  echo $((($(date +%s) - $3 * 60) * 1000)) >"$dir/order"; [ -z "${4:-}" ] || : >"$dir/$4"
}
# The run its first look would start and with how many workers, or nothing. The second look ends it.
starts() { # FREE_MB [SECONDS SINCE THE SWITCH WAS TOUCHED]
  : >"$T/looks"; : >"$T/taken"
  [ ! -e "$d/beside-gate" ] || perl -e 'my $t = time - $ARGV[1]; utime $t, $t, $ARGV[0]' "$d/beside-gate" "${2:-0}"
  HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$d NOTRECODE_TEST_DETACHED_FREE_MB=$1 NOTRECODE_TEST_DETACHED_NOTE_SECONDS=0 LOOKS=$T/looks TAKEN=$T/taken bash -c '. "$1"
    eval "real_$(declare -f next_run)"; next_run() { echo look >>"$LOOKS"; [ "$(grep -c look "$LOOKS")" -lt 2 ] || kill -TERM $$; echo >&8; real_next_run; }
    take() { echo "$1 $free" >>"$TAKEN"; return 1; }; sample_cpu() { :; }; cores() { echo 10; }; young() { echo 0; }
    drain' _ "$T/functions.sh"
  first=$(head -1 "$T/taken"); echo "with $1 MB: ${first:-none}"
}
waits types typecheck 9; waits page system 5; waits files unit 1; starts 4500
check "a typecheck that came first is passed over, and the oldest run of test files starts with one worker" '[ "$first" = "page 1" ]'
starts 4500 30; fresh=$first; starts 9000 61
check "a switch nobody touched for more than 60 seconds is off" '[ "$fresh" = "page 1" ] && [ -z "$first" ]'
starts 4499
check "with less free memory than the file names none starts, and the note says that the gate is the reason" '[ -z "$first" ] && [ "$(tail -1 "$d/waits.tsv" | cut -f2)" = gate ]'
: >"$d/owed"; starts 4499; rm "$d/owed"
check "after a gate no typecheck takes the turn while the switch is on, and the runs of test files still wait for that memory" '[ -z "$first" ]'
waits urgent unit 0 urgent; waits fix unit 0 landing; starts 5000; one=$first; rm -r "$d/runs/fix"; starts 5000
check "a landing run goes first, then an urgent one" '[ "$one" = "fix 1" ] && [ "$first" = "urgent 1" ]'
echo running >"$d/runs/urgent/state"; echo $gate >"$d/runs/urgent/pid"; echo 1 >"$d/runs/urgent/workers"; echo 1 >"$d/runs/urgent/lane"; starts 9000
check "beside a run that goes on none starts, however much memory is free" '[ -z "$first" ]'
rm -r "$d/runs/urgent"; echo all >"$d/beside-gate"; starts 9000; none=$first; rm "$d/beside-gate"; starts 9000
check "without the file, or with no number in it, none starts" '[ -z "$none$first" ]'
echo 4500 >"$d/beside-gate"; rm -r "$d/runs/page" "$d/runs/files"
waits long system 8 '' t/long.ts; waits sum unit 7 '' 't/half.ts t/edge.ts'; waits new unit 6 '' 't/page.ts t/new.ts'; starts 9000; none=$first
: >"$d/owed"; starts 9000; rm "$d/owed"; none=$none$first; waits brief unit 1 '' 't/half.ts t/rest.ts'; starts 9000
check "a run recorded at five minutes or more, or with a file nobody recorded, does not start beside a gate, also not after one, and a shorter one behind it does" '[ -z "$none" ] && [ "$first" = "brief 1" ]'
brief_status() { printf '%s\n' "$@" | HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$d NOTRECODE_TEST_DETACHED_FREE_MB=9000 bash "$T/host-asked.sh" status - - - - unit; }
cat "$HERE/tooling/test-remote/disk.sh" "$HERE/tooling/test-remote/host.sh" >"$T/host-asked.sh"
touch "$d/beside-gate"; short=$(brief_status t/page.ts); long=$(brief_status t/long.ts); unknown=$(brief_status t/new.ts)
check "and the host tells a sender so: the gate is in the way of the long and the unknown run, not of the brief one" '! echo "$short" | grep -q "^gate yes" && echo "$long" | grep -q "^gate yes" && echo "$unknown" | grep -q "^gate yes"'
rm -r "$d/runs"/{long,sum,new,brief}; starts 9000
check "a typecheck alone in the line stays there" '[ -z "$first" ] && [ "$(tail -1 "$d/waits.tsv" | cut -f2)" = gate ]'
gate_ends; starts 9000
check "and starts once no gate runs" '[ "${first% *}" = types ]'
fi

# A short unit run takes the seat that a long run leaves beside it, while the file `seat-behind-long` is there. Asked of the queue's
# own loop: its starts are real, a run script that ends at once stands for each run (fake-run.sh), and TAKEN lists `ID WORKERS` of
# every start.
if want 'seat-behind'; then
{ cat "$HERE/tooling/test-remote/disk.sh"; sed '/^verb=/,$d' "$HERE/tooling/test-remote/host.sh"; } >"$T/functions.sh"; d=$T/a/d; mkdir -p "$d"
echo 'set -u; [ "$1" = _run ] || exit 2; echo 0 >"$NOTRECODE_TEST_DETACHED_ROOT/runs/$2/rc"; echo done >"$NOTRECODE_TEST_DETACHED_ROOT/runs/$2/state"' >"$d/fake-run.sh"
# No idle CPU at all: no run has room, so a start is a seat or nothing.
busy() { local _; for _ in 1 2 3 4 5; do echo 0; done >"$d/idle"; }
# A run of this queue: ID STATE PROJECT SECONDS OWNER MINUTES-AGO (its order). A running one holds a lane and a process of its own.
put() {
  local dir=$d/runs/$1; mkdir -p "$dir"; echo "$2" >"$dir/state"; echo "$3" >"$dir/project"; printf '%s\n0\n' "$4" >"$dir/seconds"
  echo "$5" >"$dir/owner"; echo 1 >"$dir/want"; echo fake-run.sh >"$dir/script"; echo $(( ($(date +%s) - $6 * 60) * 1000 )) >"$dir/order"
  if [ "$2" = running ]; then sleep 900 & echo $! >"$dir/pid"; echo 1 >"$dir/workers"; echo 1 >"$dir/lane"; echo $(( $(date +%s) - 120 )) >"$dir/start"; fi
}
fresh_queue() { local p; for p in "$d"/runs/*/pid; do [ -e "$p" ] && kill "$(cat "$p")" 2>/dev/null; done; rm -rf "$d/runs" "$d/seat-behind-long" "$d/host-limits"; busy; }
# One drain of this host. Looks are counted from 1. The look KILL_AT still picks and starts its run, then the drain ends. The look
# END_AT ends the run RUN (a long one) inside its pick; the walk of the look started before, so the next look is the first to see
# it gone. From the second look on, a short run that started has ended before the look is asked.
queue_looks() { # KILL_AT [END_AT RUN]
  : >"$T/looks"; : >"$T/taken"
  HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$d NOTRECODE_TEST_DETACHED_FREE_MB=${MB:-9000} NOTRECODE_TEST_DETACHED_NOTE_SECONDS=0 LOOKS=$T/looks TAKEN=$T/taken RUNS=$d/runs REST=${REST:-600} KILL_AT=$1 END_AT=${2:-0} END_RUN=${3:-none} CLOSED=${CLOSED:-} bash -c '. "$1"
    eval "real_$(declare -f next_run)"; eval "real_$(declare -f take)"
    seat_rest_seconds=$REST; if [ -n "$CLOSED" ]; then closed() { return 0; }; fi
    busy_short() { local f; for f in "$RUNS"/short-*/state; do [ -e "$f" ] && grep -qx running "$f" && return 0; done; return 1; }
    next_run() {
      if [ $# = 0 ]; then
        echo look >>"$LOOKS"; n=$(grep -c look "$LOOKS")
        [ "$n" -lt 2 ] || for _ in $(seq 1 200); do busy_short || break; sleep 0.05; done
        [ "$n" -ne "$END_AT" ] || { echo done >"$RUNS/$END_RUN/state"; kill "$(cat "$RUNS/$END_RUN/pid")"; }
        [ "$n" -lt "$KILL_AT" ] || kill -TERM $$
        echo >&8
      fi
      real_next_run "$@"
    }
    take() { echo "$1 $free" >>"$TAKEN"; real_take "$@"; }
    sample_cpu() { :; }; cores() { echo 10; }; young() { echo 0; }
    drain' _ "$T/functions.sh"
}
fresh_queue; put long-run running unit 900 lead 30; put long-first waiting unit 900 big 20; put short-behind waiting unit 60 small 1
touch "$d/seat-behind-long"; queue_looks 2
check "with the switch, a short unit run starts with one worker beside a long one that goes on, when the long one is first in line, and passes nobody" '[ "$(cat "$T/taken")" = "short-behind 1" ] && [ ! -e "$d/runs/long-first/passed" ]'
fresh_queue; put long-run running unit 900 lead 30; put long-first waiting unit 900 big 20; put short-behind waiting unit 60 small 1
queue_looks 2
check "without the switch file nothing starts" '[ ! -s "$T/taken" ]'
fresh_queue; put busy-short running unit 60 mine 30; put long-first waiting unit 900 big 20; put short-behind waiting unit 60 small 1
touch "$d/seat-behind-long"; queue_looks 2
check "a short run that goes on is no long one, so no seat is granted beside it" '[ ! -s "$T/taken" ]'
fresh_queue; put long-first waiting unit 900 big 20; put short-behind waiting unit 60 small 1
touch "$d/seat-behind-long"; queue_looks 2
check "with nothing running the first in line starts, and not the short run behind it" '[ "$(head -1 "$T/taken")" = "long-first 1" ]'
fresh_queue; put long-run running unit 900 lead 30; put long-first waiting unit 900 big 20
for n in 1 2 3 4 5; do put "short-$n" waiting unit 60 "o$n" $((6 - n)); done
touch "$d/seat-behind-long"; queue_looks 4 3 long-run
check "never starved: one seat is granted, none in the pause after it ended, and once the long run ended the first in line starts" '[ "$(paste -sd, "$T/taken")" = "short-1 1,long-first 1" ]'
fresh_queue; put long-run running unit 900 lead 30; put long-first waiting unit 900 big 20
for n in 1 2 3 4 5; do put "short-$n" waiting unit 60 "o$n" $((6 - n)); done
touch "$d/seat-behind-long"; REST=0 queue_looks 5 3 long-run # the owner of short-1 had the last start, so the next one goes first
check "after the pause the next short one gets it, and the first in line still starts next once the long run ended" '[ "$(head -3 "$T/taken" | paste -sd, -)" = "short-2 1,short-3 1,long-first 1" ]'
fresh_queue; put long-run running unit 900 lead 30; put heavy-first waiting preflight 300 big 20; put short-behind waiting unit 60 small 1
touch "$d/seat-behind-long"; NOTRECODE_TEST_DETACHED_HEAVY_MB=99999 queue_looks 2
check "a heavy run that waits for memory is passed too" '[ "$(cat "$T/taken")" = "short-behind 1" ]'
fresh_queue; put long-run running unit 900 lead 30
put nightly-short waiting unit 60 nightly-main 2; put system-short waiting system 60 sys 2; put handover-short waiting handover 60 ho 2; put unit-long waiting unit 300 mine 2
touch "$d/seat-behind-long"; queue_looks 2
check "a nightly, a system or a handover run, and a unit run over 240 seconds, get no seat" '[ ! -s "$T/taken" ]'
fresh_queue; put long-run running unit 900 lead 30; put long-first waiting unit 900 big 20; put short-behind waiting unit 60 small 1
touch "$d/seat-behind-long"; gate_starts; queue_looks 2; gate_ends
check "beside a landing gate no seat is granted" '[ ! -s "$T/taken" ]'
fresh_queue; put long-run running unit 900 lead 30; put long-first waiting unit 900 big 20; put short-behind waiting unit 60 small 1
touch "$d/seat-behind-long"; CLOSED=1 queue_looks 2
check "a closed host starts nothing, so it grants no seat" '[ ! -s "$T/taken" ]'
fresh_queue; put long-run running unit 900 lead 30; put long-first waiting unit 900 big 20; put short-behind waiting unit 60 small 1
touch "$d/seat-behind-long"; MB=1 queue_looks 2
check "with no free memory for a second worker no seat is granted" '[ ! -s "$T/taken" ]'
fresh_queue; put long-run running unit 900 lead 30; put long-first waiting unit 900 big 20; put short-behind waiting unit 60 small 1
echo 'workers 1' >"$d/host-limits"; touch "$d/seat-behind-long"; queue_looks 2
check "and none when the host's worker limit is used up by the long run" '[ ! -s "$T/taken" ]'
fresh_queue; put long-run running unit 900 lead 30; put long-landing waiting unit 900 lead 20; : >"$d/runs/long-landing/landing"; put short-behind waiting unit 60 small 1
touch "$d/seat-behind-long"; queue_looks 4 2 long-run
check "a long landing run first in line: the short run takes the seat, and the landing run starts once the long one ended, with no pass mark" '[ "$(paste -sd, "$T/taken")" = "short-behind 1,long-landing 1" ] && [ ! -e "$d/runs/long-landing/passed" ]'
fresh_queue
fi

# A run whose workspace folder is gone leaves the queue, seen by the next send from the same machine. Nothing serves the queue, so all wait.
switch=$T/a/d/leave-when-gone
sent_from() { # FOLDER [WORDS]; the id of a run a copy of this workspace there sent
  local at=$1; shift; mkdir -p "$(dirname "$at")"; cp -R "$T/w" "$at"; (cd "$at" && queue unit "${@:-t/one.test.ts}")
}
send() { echo "// $1" >t/two.test.ts; NOTRECODE_TEST_DETACHED_OWNER=$1 queue unit t/two.test.ts >/dev/null; }
word() { cat "$T/a/d/runs/$1/from"; }
if want 'sender-gone'; then
hosts a=a
gone=$(sent_from "$T/ws/gone"); rm -r "$T/ws/gone"; send first; off=$(state "$gone"); touch "$switch"; send second; cp "$T/err" "$T/said"
check "a waiting run leaves at the next send once its folder is gone, and without the host's file it stays" '[ "$off" = waiting ] && [ "$(state "$gone")" = done ]'
check "the sender is told which one, and the run's log says why" 'grep -q "$gone left the queue, its workspace gone is gone" "$T/said" && grep -q "the workspace that sent this is gone" "$T/a/d/runs/$gone/log"'
remote wait "$gone" 0 >/dev/null; rc=$?
check "waiting for it is no red, and says why it never ran" '[ $rc = 2 ] && grep -q "$gone never ran: the workspace that sent it is gone" "$T/err"'
fix=$(sent_from "$T/ws/fix" --main-red t/one.test.ts); raised=$(sent_from "$T/ws/raised" t/hold.test.ts); on_a raise "$raised" landing >/dev/null
rm -r "$T/ws/fix" "$T/ws/raised"; send third; on_a gone "$fix" "$(word "$fix")" >"$T/kept"; on_a gone "$raised" "$(word "$raised")" >>"$T/kept"
check "a landing run never leaves, also one raised after it was sent, and also when the host is told so" '[ "$(state "$fix")$(state "$raised")" = waitingwaiting ] && [ "$(paste -sd, "$T/kept")" = kept,kept ]'
fi
if want 'sender-stays'; then
hosts a=a; mkdir -p "$T/a/d"; touch "$switch"; echo '// quiet' >t/three.test.ts
quiet=$(sent_from "$T/ws/quiet" t/three.test.ts); echo 1000 >"$T/a/d/runs/$quiet/order"
away=$(XDG_CACHE_HOME=$T/cache-2 sent_from "$T/ws/away" t/silent.test.ts); far=$(sent_from "$T/disk/far" t/silent.test.ts t/three.test.ts)
old=$(sent_from "$T/ws/old" t/hold.test.ts t/three.test.ts); echo - >"$T/a/d/runs/$old/from"
rm -r "$T/ws/away" "$T/disk" "$T/ws/old"; send fourth
check "silence proves nothing: a run that waits for years stays while its folder is there" '[ "$(state "$quiet")" = waiting ]'
check "one from another machine stays, one whose parent folder is missing too, and one that names no folder" '[ "$(word "$away")" != - ] && [ "$(state "$away")$(state "$far")$(state "$old")" = waitingwaitingwaiting ]'
mkdir "$T/disk"
both=$(sent_from "$T/ws/both" t/one.test.ts t/three.test.ts); joined=$(NOTRECODE_TEST_DETACHED_OWNER=other queue unit t/one.test.ts t/three.test.ts); rm -r "$T/ws/both"; send fifth
check "one that another workspace joined stays" '[ "$both" = "$joined" ] && [ "$(state "$both")" = waiting ]'
held=$(sent_from "$T/ws/held" t/one.test.ts t/hold.test.ts); sh -c 'sleep 60; :' x wait "$held" & waiter=$!; until ps -o args= -p $waiter | grep -q "wait $held"; do sleep 0.05; done
rm -r "$T/ws/held"; send sixth; kept=$(state "$held"); pkill -P $waiter; kill $waiter 2>/dev/null
check "one that somebody waits for now stays" '[ "$kept" = waiting ]'
echo running >"$T/a/d/runs/$held/state"; on_a gone "$held" "$(word "$held")" >"$T/kept"
check "one that has started stays" '[ "$(cat "$T/kept")" = kept ] && [ "$(state "$held")" = running ]'
fi

# The wait a host names, over lines recorded on 2026-12-26 at 10:02:35. The oldest run on the first host had waited 80 minutes.
if want 'line-length'; then
{ cat "$HERE/tooling/test-remote/disk.sh"; sed '/^verb=/,$d' "$HERE/tooling/test-remote/host.sh"; } >"$T/functions.sh"; d=$T/a/d
recorded() { # ID STATE PROJECT WANT SECONDS [WORKERS SECONDS IT RAN]
  local dir=$d/runs/$1; mkdir -p "$dir"; echo "$2" >"$dir/state"; echo "$3" >"$dir/project"; echo "$1" >"$dir/owner"; echo "$4" >"$dir/want"; printf '%s\n0\n' "$5" >"$dir/seconds"
  echo "$(date +%s)000" >"$dir/order"; [ -z "${6:-}" ] || { echo "$6" >"$dir/workers"; echo $(($(date +%s) - $7)) >"$dir/start"; echo $$ >"$dir/pid"; }
}
line() { HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$d NOTRECODE_TEST_DETACHED_FREE_MB=9000 bash -c '. "$1"; walked=$(walk -v "done"); ahead any 0 "" - "$2" yes' _ "$T/functions.sh" "$1"; }
near() { [ "$1" -ge $(($2 - 3)) ] && [ "$1" -le $(($2 + 3)) ]; } # the clock moves between the writing and the reading
mkdir -p "$d"; echo 'workers 2' >"$d/host-limits"
recorded a running unit 4 47 1 38; recorded b running system 1 267 1 9
recorded c waiting unit 2 21; recorded d waiting system 2 64; recorded e waiting system 1 2; recorded f waiting unit 1 3; recorded g waiting system 2 41
recorded h waiting precheck 4 175; recorded i waiting unit 6 88; recorded j waiting handover 4 48; recorded k waiting system 1 40; recorded l waiting handover 4 102; recorded m waiting unit 1 0
limited=$(line unit); rm "$d/host-limits"; free=$(line unit); echo "line-length: $limited s under the limit, $free s without"
check "under a limit of two workers the line is as long as two workers need, not as long as the workers its runs ask for" 'near "$limited" 343 && near "$free" 254'
rm -r "$d/runs"; gate_starts; echo 4500 >"$d/beside-gate"; echo 'workers 2' >"$d/host-limits"
recorded n running system 1 14 1 4; recorded o waiting system 1 14; seat=$(line system); types=$(line typecheck)
touch -t 202001010000 "$d/beside-gate"; off=$(line system); echo "line-length: $seat s beside a gate, $types s for a typecheck, $off s with the switch off"
check "a run that may start beside a gate waits for the one that is there, and every other one for the gate as well" 'near "$seat" 28 && near "$types" 328 && near "$off" 328'
gate_ends
fi

# A host whose gate and runs have groups of their own, with a gate that runs.
fence() {
# A stand-in systemd: it notes each move in a /proc of the test's own, where the host script looks.
hosts a=a; mkdir -p "$T/proc/self"
fake_command "$T/bin" busctl <<'E'
all="$*"; unit=${all%% fail *}; unit=${unit##* }; set -- ${all#*PIDs au 1 }
# `stay`: systemd says yes to a memory limit and moves nothing; the process is in the slice already, in the run's own scope.
case $all in *MemoryMax*) [ ! -e "$STUB/stay" ] || unit=old.scope;; esac
mkdir -p "$STUB/proc/$1"; echo "0::/none/$4/$unit" >"$STUB/proc/$1/cgroup"; echo "$all" >>"$STUB/moves"
# Every group shows the numbers of the one the test wrote.
[ ! -d "$STUB/groups/none/$4" ] || ln -s x.scope "$STUB/groups/none/$4/$unit"
E
fake_command "$T/bin" systemctl <<<'echo "$*" >>"$STUB/weights"'
# The host script puts the system's folders before the test's.
for tool in busctl systemctl; do ln -s "$T/bin/$tool" "$T/a/.nix-profile/bin/$tool"; cp "$T/bin/$tool.fake" "$T/a/.nix-profile/bin/"; done
export NOTRECODE_TEST_DETACHED_SLICE=fj.slice NOTRECODE_TEST_DETACHED_PROC=$T/proc NOTRECODE_TEST_DETACHED_BESIDE_MB=7 NOTRECODE_TEST_DETACHED_GATE_GROWS_MB=1
fenced_gate
}
fenced_gate() { gate_starts; mkdir -p "$T/proc/$gate"; echo '0::/none/gate.slice/x.scope' >"$T/proc/$gate/cgroup"; }

if want fenced; then
fence; echo '// HOLD fenced' >t/hold.test.ts
id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"; other=$(remote submit unit t/three.test.ts); remote wait "$other" 1 >/dev/null; rc=$?
check "beside a gate in its slice one run starts, and a second one waits" '[ $rc = 75 ] && [ "$(state "$id")" = running ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 1 ] && [ ! -e "$T/a/d/runs/$other/pid" ]'
touch "$T/go"; remote wait "$id" 20 >/dev/null; rc=$?; remote wait "$other" 20 >/dev/null; rm "$T/go"
check "it runs in the slice of the idle weight, its tests under the memory limit without swap" '[ $rc = 0 ] && grep -q "Slice s fj.slice" "$T/moves" && grep -q "MemoryMax t 7340032 MemorySwapMax t 0" "$T/moves" && grep -q "fj.slice CPUWeight=idle" "$T/weights"'
# The wait gets the same switch as the submit: on a busy machine it may be the one that starts the queue.
drained a; echo '// low' >t/three.test.ts; id=$(NOTRECODE_TEST_DETACHED_BESIDE_MB=99999999 remote submit unit t/three.test.ts); NOTRECODE_TEST_DETACHED_BESIDE_MB=99999999 remote wait "$id" 1 >/dev/null; rc=$?
check "and none when its limit and room for the gate are not free" '[ $rc = 75 ] && [ ! -e "$T/a/d/runs/$id/pid" ]'
remote stop "$id" >/dev/null; drained a; : >"$T/moves"
id=$(NOTRECODE_TEST_DETACHED_BESIDE_TYPECHECK_MB=9 remote submit typecheck); remote wait "$id" 20 >/dev/null; rc=$?
check "a typecheck beside a gate has a memory limit of its own" '[ $rc = 0 ] && grep -q "MemoryMax t 9437184 MemorySwapMax t 0" "$T/moves"'
drained a; echo '// quick' >t/three.test.ts; export NOTRECODE_TEST_DETACHED_BESIDE_TYPECHECK_MB=99999999
id=$(remote submit typecheck); other=$(remote submit unit t/three.test.ts); remote wait "$other" 20 >/dev/null; rc=$?
check "and waits for that much free memory, while the run behind it goes on" '[ $rc = 0 ] && [ "$(state "$id")" = waiting ]'
unset NOTRECODE_TEST_DETACHED_BESIDE_TYPECHECK_MB; remote stop "$id" >/dev/null
fi

if want crawls; then
fence
# The group of the fake systemd, as the kernel shows one that reads its own file pages again and again.
group=$T/groups/none/fj.slice/x.scope; mkdir -p "$group"; echo 7340032 >"$group/memory.max"; echo 'workingset_refault_file 5000000' >"$group/memory.stat"
export NOTRECODE_TEST_DETACHED_GROUPS=$T/groups NOTRECODE_TEST_DETACHED_CRAWL_SECONDS=2
echo '// HOLD crawl' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"; remote wait "$id" 4 >/dev/null; rc=$?
check "pages a run read back long ago do not end it" '[ $rc = 75 ] && [ "$(state "$id")" = running ]'
perl -e 'my $n = 5000000; while (!-e $ARGV[0]) { $n += 5000; open my $f, ">", "$ARGV[1].new"; print $f "workingset_refault_file $n\n"; close $f; rename "$ARGV[1].new", $ARGV[1]; select undef, undef, undef, 0.1 }' "$T/a/d/runs/$id/requeued" "$group/memory.stat" &
until_file "$T/a/d/runs/$id/requeued"; log=$(cat "$T/a/d/runs/$id/log"); unset NOTRECODE_TEST_DETACHED_GROUPS NOTRECODE_TEST_DETACHED_CRAWL_SECONDS; remote wait "$id" 1 >/dev/null
check "a run that crawls at its memory limit is ended, says how much was too little, and waits for the end of the gate" '[ -e "$T/a/d/runs/$id/alone" ] && [ "$(state "$id")" = waiting ] && echo "$log" | grep -q "needs more than 7 MB"'
remote stop "$id" >/dev/null
fi

if want alone; then
fence; touch "$T/stay"; echo '// stays' >t/three.test.ts; before=$(ran three.test)
id=$(remote submit unit t/three.test.ts); until_file "$T/a/d/runs/$id/requeued"; remote wait "$id" 1 >/dev/null; rc=$?; log=$(cat "$T/a/d/runs/$id/log")
check "a run that is not in its limited group after a short wait does not start, says why, and waits for the end of the gate" '[ $rc = 75 ] && [ "$(ran three.test)" = "$before" ] && echo "$log" | grep -q "not started: its limit of 7 MB" && [ "$(state "$id")" = waiting ]'
check "wait says that it stays there and when it gives up" 'grep -q "this run stays there: .* in 30 minutes it ends" "$T/err" && ! grep -q "sends it to a host" "$T/err"'
other=$(remote submit unit t/one.test.ts); rm "$T/stay"; remote wait "$other" 20 >/dev/null; rc=$?
check "another run passes it beside the gate" '[ $rc = 0 ] && [ "$(state "$id")" = waiting ]'
: >"$T/moves"; gate_ends; remote wait "$id" 20 >/dev/null; rc=$?
check "without a gate a run has the idle weight and no memory limit" '[ $rc = 0 ] && grep -q "Slice s fj.slice" "$T/moves" && ! grep -q MemoryMax "$T/moves"'
check "a shortage ends it as a whole, and before the programs of the user" 'grep -q "OOMPolicy s kill" "$T/moves" && [ "$(cat "$T/proc/self/oom_score_adj")" = 800 ]'
drained a; fenced_gate; touch "$T/stay"; echo '// gates all evening' >t/three.test.ts
id=$(NOTRECODE_TEST_DETACHED_ALONE_SECONDS=1 remote submit unit t/three.test.ts); out=$(NOTRECODE_TEST_DETACHED_ALONE_SECONDS=1 remote wait "$id" 20); rc=$?; rm "$T/stay"; gate_ends
check "when no moment without a gate comes it does not wait for ever: it ends and says so" '[ $rc = 1 ] && echo "$out" | grep -q "^Incomplete: .* 0 red" && echo "$out" | grep -q "no moment without a gate"'
fi

if want short; then
hosts a=a; echo '// SHORT once' >t/one.test.ts; echo 1 >"$T/short"
id=$(remote submit unit t/one.test.ts); out=$(remote wait "$id" 20); rc=$?
check "a run ended by a shortage of memory runs once more by itself, and its first try shows no red" '[ $rc = 0 ] && [ "$(ran one.test)" = 2 ] && echo "$out" | grep -q "^Green: 1 files, 1 tests" && ! echo "$out" | grep -q starved'
check "the log and the line of the run say that it was killed and repeated once" 'grep -q "^\[queue\] killed, repeated once" "$T/a/d/runs/$id/log" && grep -q "^\[a\] done rc=0 .*; killed for lack of memory, repeated once$" "$T/err"'
drained a; echo '// SHORT twice' >t/one.test.ts; echo 9 >"$T/short"; id=$(remote submit unit t/one.test.ts); out=$(remote wait "$id" 20); rc=$?
check "ended a second time it stops, and says memory and not a red" '[ $rc = 1 ] && [ "$(ran one.test)" = 4 ] && echo "$out" | grep -q "^Incomplete: .* 0 red" && echo "$out" | grep -q "for lack of memory, also when it was repeated" && ! echo "$out" | grep -q "is starved" && echo "$out" | grep -q "killed again after it was repeated once"'
fi

# Only a kill is repeated.
if want once; then
hosts a=a; once() { [ "$(cat "$T/a/d/runs/$1/rc")" = "$2" ] && [ ! -e "$T/a/d/runs/$1/requeued" ] && [ "$(ran "$3")" = 1 ]; }
echo '// RED once' >t/three.test.ts; id=$(remote submit unit t/three.test.ts); remote wait "$id" 20 >/dev/null; rc=$?; drained a
check "a run that is red by its own tests is not repeated" '[ $rc = 1 ] && once "$id" 1 three.test'
echo '// HOLD cut once' >t/hold.test.ts; id=$(NOTRECODE_TEST_DETACHED_CAP_SECONDS=1 remote submit unit t/hold.test.ts); remote wait "$id" 20 >/dev/null; rc=$?; drained a
check "a run cut at its time limit is not repeated" '[ $rc = 1 ] && once "$id" 124 hold.test'
: >"$T/ran"; rm -f "$T/holding"; echo '// HOLD stopped once' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/holding"; remote stop "$id" >/dev/null; remote wait "$id" 20 >/dev/null; rc=$?; drained a
check "a run its client stopped is not repeated" '[ $rc = 1 ] && once "$id" 143 hold.test'
# The kill reaches the process of the run before the stop does.
: >"$T/ran"; rm -f "$T/holding"; echo '// HOLD stopped and killed' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/holding"
: >"$T/a/d/runs/$id/stop"; kill -9 "$(cat "$T/a/d/runs/$id/pid")"; touch "$T/go"; remote wait "$id" 20 >/dev/null; rc=$?; rm "$T/go"; drained a
check "nor is one that was killed after its client stopped it" '[ $rc = 1 ] && once "$id" 143 hold.test'
: >"$T/ran"; fake_command "$T/bin" jj <<<'cat "$STUB/change"'; echo aaaa >"$T/change"; echo '// v1' >t/one.test.ts; old=$(queue unit t/one.test.ts); echo '// v2' >t/one.test.ts; new=$(queue unit t/one.test.ts); serve; remote wait "$new" 20 >/dev/null; rc=$?
check "a run replaced by a newer commit is not repeated: only the newer one runs" '[ $rc = 0 ] && [ "$old" != "$new" ] && once "$old" 143 one.test && once "$new" 0 one.test'
fi

if want slowed; then
hosts a=a; gate_starts; : >"$T/a/d/owed"; echo '// RED LATE' >t/one.test.ts
id=$(remote submit unit t/one.test.ts); out=$(remote wait "$id" 20); rc=$?
check "a red of time limits alone beside a gate says so in one line, and stays red" '[ $rc = 1 ] && [ "$(echo "$out" | grep -c "Every red here is a time limit, and a landing gate ran on a")" = 1 ]'
drained a; : >"$T/a/d/owed"; echo '// RED real' >t/one.test.ts; id=$(remote submit unit t/one.test.ts); out=$(remote wait "$id" 20); rc=$?
check "another red beside a gate does not" '[ $rc = 1 ] && ! echo "$out" | grep -q "time limit"'
gate_ends
fi

if want leaves; then
# Only a has a gate, and b is off at submit: the later wait finds b and takes the run there.
hosts a=a,b=b; gate_starts; touch "$T/off-b"; echo 'export NOTRECODE_TEST_DETACHED_GATE_LOCK=$STUB/none' >"$T/env-b"
id=$(remote submit unit t/one.test.ts); [ -e "$T/a/d/runs/$id/order" ]; there=$?; rm "$T/off-b"
printf 'submitted\t%s\n' $(( ($(date +%s) - 700) * 1000 )) >"$T/a/d/runs/$id/events"
out=$(remote wait "$id" 20); rc=$?
check "a run a gate kept waiting for ten minutes goes to another host when its wait is asked, and says so" '[ $there = 0 ] && [ $rc = 0 ] && [ -e "$T/b/d/runs/$id/pid" ] && grep -q "a landing gate has kept this run waiting on a for 1[12] minutes: it goes to b" "$T/err"'
out=$(remote wait "$id" 5); check "and a later wait finds it there" '[ $? = 0 ] && echo "$out" | grep -q "^Green: 1 files"'
gate_ends
fi

if want restart; then
# A file under node_modules outlives the clean before a run, like a package the crash left empty.
hosts a=a; echo first >"$T/boot"; echo 'export NOTRECODE_TEST_DETACHED_BOOT=$STUB/boot' >"$T/env-a"
remote unit t/one.test.ts >/dev/null; drained a; old=$T/a/d/lanes/1/node_modules/old; : >"$old"
remote unit t/two.test.ts >/dev/null; rc=$?; drained a
check "a lane and its packages stay from run to run" '[ $rc = 0 ] && [ -e "$old" ] && [ "$(wc -l <"$T/installs" | tr -d " ")" = 1 ]'
echo second >"$T/boot"; : >"$T/a/d/repo.git/refs/runs/feedfeedfeedfeed"
remote unit t/three.test.ts >/dev/null; rc=$?; drained a
check "after a restart the first run gets a new checkout with new packages, and an empty ref is gone" '[ $rc = 0 ] && [ ! -e "$old" ] && [ "$(wc -l <"$T/installs" | tr -d " ")" = 2 ] && [ ! -e "$T/a/d/repo.git/refs/runs/feedfeedfeedfeed" ] && grep -q "lane 1 went: this host restarted" "$T/a/d/drain.log"'
fi
if want closed; then
# The file `boot` is the machine's start id: another word in it is a restart. A run on a host with no room starts at once here
# (NOTRECODE_TEST_DETACHED_STARVE_SECONDS=0), so nothing but the closed queue keeps one waiting.
hosts a=a; echo first >"$T/boot"; echo 'export NOTRECODE_TEST_DETACHED_BOOT=$STUB/boot' >"$T/env-a"; mkdir -p "$T/a/d"
opened_for() { printf 'workers 2\nboot %s\n' "$1" >"$T/a/d/host-limits"; }
opened_for first; remote unit t/one.test.ts >/dev/null; rc=$?; drained a
check "a host opened for this start of the machine runs what it is sent" '[ $rc = 0 ]'
echo second >"$T/boot"; id=$(remote submit unit t/two.test.ts); sent=$(cat "$T/err"); remote wait "$id" 2 >/dev/null; rc=$?; said=$(cat "$T/err")
check "after a restart nothing starts there, and the queue notes why" '[ $rc = 75 ] && [ "$(state "$id")" = waiting ] && [ "$(tail -1 "$T/a/d/waits.tsv" | cut -f2)" = closed ]'
at='closed (it restarted at 20[0-9-]* [0-9][0-9]:[0-9][0-9], and nobody has opened it since)'
check "the sender, a wait and the list of runs say that it is closed, and since when" 'echo "$sent" | grep -q "queue of a is $at: this run waits there" && echo "$said" | grep -q "this run waits: the queue there is $at" && remote ls | grep -q "$at: nothing starts here"'
opened_for second; remote wait "$id" 20 >/dev/null; rc=$?; drained a
check "written the new id, the host starts what waited" '[ $rc = 0 ]'
echo third >"$T/boot"; id=$(remote submit unit t/three.test.ts); hosts a=a,b=b; remote wait "$id" 20 >/dev/null; rc=$?
check "a run that waits on a closed host goes to an open one with room, and its time on the closed one gives it no place before others" '[ $rc = 0 ] && [ -e "$T/b/d/runs/$id/pid" ] && grep -q "of a is $at: this run goes to b" "$T/err" && [ "$(cat "$T/b/d/runs/$id/order")" = "$(awk '"'"'$1 == "submitted" { print $2; exit }'"'"' "$T/b/d/runs/$id/events")" ]'
echo '// again' >t/one.test.ts; remote unit t/one.test.ts t/two.test.ts >/dev/null; rc=$?
check "and a new one gets no part there" '[ $rc = 0 ] && [ -z "$(grep -lx waiting "$T"/a/d/runs/*/state)" ] && grep -q "of a is $at: it gets no part" "$T/err"'
fi
if want hold-note; then
# hold.sh (fleet scratch) keeps drain.lock and names itself in `hold` while it lives: the stub's own shell stands in for it.
hosts a=a; mkdir -p "$T/a/d"; echo "$$ test-heat since 18:03:23 fj held" >"$T/a/d/hold"
at='closed (held by test-heat since 18:03:23)'
check "a held host says so in the list of runs, not that it has room" 'remote ls | grep -q "$at: nothing starts here"'
hosts a=a,b=b; remote unit t/one.test.ts >/dev/null; rc=$?
check "a run sent there goes to an open host with room" '[ $rc = 0 ] && grep -q "of a is $at" "$T/err" && [ -z "$(grep -lx waiting "$T"/a/d/runs/*/state 2>/dev/null)" ]'
true & gone=$!; wait "$gone"; echo "$gone test-heat since 18:03:23 fj held" >"$T/a/d/hold"; hosts a=a
check "the note of a hold that ended closes nothing" '! remote ls | grep -q "closed"'
fi
if want opening; then
# Whether the lines `hours` and `free-disk` of `host-limits` close a host, asked of the function itself with a clock and a disk of our own.
mkdir -p "$T/a/d"; limits=$T/a/d/host-limits
mkdir "$T/df"; printf '#!/bin/sh\n[ -e "$2" ] || exit 1\necho head; echo "x x x 500 x"\n' >"$T/df/df"; chmod +x "$T/df/df"
closes() { PATH=$T/df:$PATH bash -c '. "$1"; clock=$3; date() { echo "$clock"; }; closed_by "$2"' _ "$HERE/tooling/test-remote/disk.sh" "$T/a/d" "${1:-12:00}"; }
at() { local time; for time in "$@"; do closes "$time" >/dev/null && printf 'shut ' || printf 'open '; done; }
echo 'hours 08:00 20:00' >"$limits"
check "a host with hours is open from the first minute to before the last, and says its hours when closed" '[ "$(at 07:59 08:00 19:59 20:00)" = "shut open open shut " ] && [ "$(closes 20:00)" = "its hours are 08:00 to 20:00" ]'
echo 'hours 22:00 06:00' >"$limits"
check "hours may go past midnight" '[ "$(at 21:59 22:00 00:00 05:59 06:00)" = "shut open open open shut " ]'
printf 'hours 8 20' >"$limits"
check "hours nobody can read close it, and the reason shows the line" '[ "$(closes)" = "its line \"hours 8 20\" is not of the form \"hours 08:00 20:00\"" ]'
disk_line() { printf 'workers 2\nfree-disk %s\n' "$1" >"$limits"; closes; }
check "a named disk under its limit closes it, one with enough room does not" '[ "$(disk_line "501 $T")" = "$T has 500 MB free of the 501 MB it must keep" ] && ! disk_line "500 $T"'
check "a disk or a limit nobody can read closes it" 'disk_line "1 $T/none" | grep -q "cannot be read" && disk_line "many $T" | grep -q "is not of the form"'
hosts a=a; disk_real() { printf 'workers 2\nfree-disk %s %s\n' "$1" "$T" >"$limits"; }
disk_real 99999999999; id=$(remote submit unit t/one.test.ts); sent=$(cat "$T/err"); remote wait "$id" 2 >/dev/null; rc=$?; said=$(cat "$T/err"); was=$(state "$id")
check "a run sent to a host whose disk is short waits there, and the sender and a wait say why" '[ $rc = 75 ] && [ "$was" = waiting ] && echo "$sent" | grep -q "queue of a is closed ($T has [0-9]* MB free" && echo "$said" | grep -q "closed ($T has [0-9]* MB free"'
disk_real 1; remote wait "$id" 20 >/dev/null; rc=$?; drained a
check "with room on the disk again it starts by itself" '[ $rc = 0 ]'
printf 'quiet %s 15\n' "$T/a/playing" >"$limits"; echo "yes $(date +%s)" >"$T/a/playing"
# A new file: a submit of the same file as the run before may take that run's finished place, and then nothing starts.
echo '// quiet' >t/quiet.test.ts
id=$(remote submit unit t/quiet.test.ts); sent=$(cat "$T/err"); remote wait "$id" 2 >/dev/null; rc=$?; said=$(cat "$T/err"); was=$(state "$id")
# Diagnostics for a red: what the file says and what the closing rule answers at this moment.
echo "diag: limits=[$(cat "$limits")] playing=[$(cat "$T/a/playing")] now=$(date +%s) answer=[$(bash -c '. "$1"; closed_by "$2"' _ "$HERE/tooling/test-remote/disk.sh" "$T/a/d")] was=$was rc=$rc" >&2
check "a PC someone plays on holds a run sent to it, and the sender and a wait say why" '[ $rc = 75 ] && [ "$was" = waiting ] && echo "$sent" | grep -q "queue of a is closed (it is in use)" && echo "$said" | grep -q "closed (it is in use)"'
echo "no $(( $(date +%s) - 15 * 60 ))" >"$T/a/playing"; remote wait "$id" 20 >/dev/null; rc=$?; drained a
check "15 quiet minutes after the last play it starts by itself" '[ $rc = 0 ]'
fi
if want limited; then
# Someone plays on this PC while a run goes: play-watch.sh touched the queue's slowed file (the fake vitest does it on SLOWED).
hosts a=a; mkdir -p "$T/a/d"; rm -f "$T/a/d/slowed"
echo '// RED SLOWED' >t/one.test.ts; id=$(remote submit unit t/one.test.ts); out=$(remote wait "$id" 20); rc=$?
check "a red run that a play limit touched ends with 76 and says why, not as a red test" '[ "$(cat "$T/a/d/runs/$id/rc")" = 76 ] && grep -q "\[queue\] not finished: this host was needed for something else" "$T/a/d/runs/$id/log" && [ $rc != 0 ] && grep -q "its host was needed for something else" <<<"$out"'
echo '// SLOWED' >t/one.test.ts; id=$(remote submit unit t/one.test.ts); out=$(remote wait "$id" 20); rc=$?
check "a green run that a play limit touched stays green" '[ $rc = 0 ]'
rm -f "$T/a/d/slowed"; touch -t 202001010000 "$T/a/d/slowed"; echo '// RED' >t/one.test.ts; id=$(remote submit unit t/one.test.ts); out=$(remote wait "$id" 20); rc=$?
check "a red run with no play limit in its time stays red" '[ $rc = 1 ] && ! grep -q "not finished" <<<"$out"'
fi
if want tool-version; then
# Host a has room and an older jj, host b the version of this machine. A test that runs jj says nothing on a.
says_jj() { echo "echo 'jj $2'" | fake_command "$1" jj; }
says_jj "$T/bin" 0.48.0-abc; says_jj "$T/a/.nix-profile/bin" 0.47.1-def; says_jj "$T/b/.nix-profile/bin" 0.48.0
hosts a=a,b=b; echo "// run('jj')" >t/one.test.ts
echo 'export NOTRECODE_TEST_DETACHED_CORES=1' >"$T/env-b"
id=$(remote submit unit t/one.test.ts t/two.test.ts); sent=$(cat "$T/err"); remote wait "$id" 20 >/dev/null; rc=$?
check "the file that runs jj goes to the host with this machine's version" '[ $rc = 0 ] && grep -qx t/one.test.ts "$T/b/d/runs/$id/files" && ! grep -qsx t/one.test.ts "$T/a/d/runs/$id/files"'
check "one line says why, with both versions and how many files" '[ "$(echo "$sent" | grep -c "a has jj 0.47.1 and this machine 0.48.0: 1 file that runs it goes to another host")" = 1 ]'
id=$(remote submit unit t/two.test.ts); check "a run without such a file says nothing about versions" '! grep -q "has jj" "$T/err"'; remote wait "$id" 20 >/dev/null
drained b; echo first >"$T/boot"; echo 'export NOTRECODE_TEST_DETACHED_BOOT=$STUB/boot' >"$T/env-b"; echo 'boot other' >"$T/b/d/host-limits"; echo '// again' >>t/one.test.ts
id=$(remote submit unit t/one.test.ts); remote wait "$id" 4 >/dev/null; rc=$?
check "with that host closed it waits there, and no move brings it to the other" '[ $rc = 75 ] && [ "$(cat "$T/b/d/runs/$id/state")" = waiting ] && [ ! -e "$T/a/d/runs/$id" ]'
remote stop "$id" >/dev/null; says_jj "$T/b/.nix-profile/bin" 0.49.0; before=$(ls "$T"/?/d/runs | wc -l); out=$(remote submit unit --fresh t/one.test.ts); rc=$?
check "with no host of this version nothing is sent, and the message names each version" '[ $rc != 0 ] && [ "$(ls "$T"/?/d/runs | wc -l)" = "$before" ] && grep -q "a has jj 0.47.1" "$T/err" && grep -q "b has jj 0.49.0" "$T/err"'
fi
if want modules; then
# Each run is told where Vitest keeps what it compiled; the fake one writes a file there. The other parts have an empty lockfile.
hosts a=a; lane=$T/a/d/lanes/1; kept=$lane/node_modules/.notrecode-module-cache; lock=$lane/node_modules/.pnpm/lock.yaml
with() { echo "$1" >pnpm-lock.yaml; remote run unit --fresh t/one.test.ts >/dev/null; rc=$?; drained a; compiled=$(tail -1 "$T/compiled"); }
# Which folder a lane gets, asked of host.sh itself up to its verbs: a run for each lockfile would say the same 2 s later.
here=$(dirname "$0")/..; { cat "$here/disk.sh"; sed '/^verb=/,$d' "$here/host.sh"; } >"$T/functions.sh"
# Another Node and the room to spare are arguments: pnpm gives all it starts a NODE of its own, as the line below does.
export NODE=/pnpm/sets/this
folder() { # LOCKFILE [NODE] [SPARE MB]
  echo "$1" >"$lock"
  HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d NOTRECODE_TEST_DETACHED_SPARE_DISK_MB=${3:-1} bash -c '. "$1"; other=$3; [ -z "$other" ] || node() { echo "$other"; }; module_cache "$2"' _ "$T/functions.sh" "$lane" "${2:-}"
}
remote unit t/one.test.ts >/dev/null; rc=$?; drained a
check "no installed lockfile to go by: Vitest gets the arguments it always got" '[ $rc = 0 ] && [ "$(cat "$T/compiled")" = - ] && [ ! -e "$kept" ]'
with first; first=$compiled; second=$(folder second)
check "a lockfile finds its folder again after another one ran in the lane" '[ $rc = 0 ] && [ "$(folder first)" = "$first" ] && [ "$second" != "$first" ] && [ "$(dirname "$first")" = "$kept" ] && [ "$(dirname "$second")" = "$kept" ] && [ -e "$first/module" ]'
other=$(folder first 'v0.0.0 other')
check "another Node has a folder of its own" '[ -d "$other" ] && [ "$other" != "$first" ]'
mkdir "$T/outside" "$kept/mine"; : >"$T/outside/file"; link=$kept/lock-$(printf '0%.0s' $(seq 40)); ln -s "$T/outside" "$link"; touch -h -t 200001010000 "$link"; touch -t 200001010000 "$kept/mine"
third=$(folder third); touch -t 200101010000 "$first"; touch -t 200201010000 "$second"; touch -t 200301010000 "$other"; touch -t 200401010000 "$third"
folder first >/dev/null; fourth=$(folder fourth)
check "the four used last stay: the oldest one, used again, outlives a newer one" '[ -e "$first/module" ] && [ -d "$other" ] && [ -d "$third" ] && [ -d "$fourth" ] && [ ! -e "$second" ]'
short=$(folder first "" 99999999)
check "on a disk short of room only the folder in use stays, and what the queue did not make is left alone" '[ "$short" = "$first" ] && [ "$(ls "$kept" | sort | tr "\n" " ")" = "$(printf "%s\n" "${link##*/}" "${first##*/}" mine | sort | tr "\n" " ")" ] && [ -e "$T/outside/file" ]'
rm -rf "$kept"; ln -s "$T/outside" "$kept"; linked=$(folder first); rm "$kept"; : >"$kept"; with first
check "a folder that is a link or cannot be made: the run goes on as if there were none" '[ -z "$linked" ] && [ "$compiled$rc" = -0 ] && [ "$(ls "$T/outside")" = file ]'
fi
# `order`, `places` and `strangers` are one subject in three parts: as one it was the longest of all and the first to be cut on a
# loaded host.
if want order || want places || want strangers; then
# Each run is submitted with no process to serve it, so all three wait when the order is asked for.
hosts a=a; mkdir -p "$T/a/d"
# Said again before each case: a run writes the few milliseconds it really took.
times() { printf 't/one.test.ts\t500000\nt/two.test.ts\t2000\nt/three.test.ts\t700000\n' >>"$T/a/d/durations.tsv"; }
fi
if want order; then
# How often the choice of the next run goes through the runs that go on: that is every run the host keeps, once a second.
looks() {
  { cat "$HERE/tooling/test-remote/disk.sh"; sed '/^verb=/,$d' "$HERE/tooling/test-remote/host.sh"; } >"$T/functions.sh"; : >"$T/looks"
  HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d LOOKS=$T/looks bash -c '. "$1"; eval "all_$(declare -f ids)"; ids() { echo "$1" >>"$LOOKS"; all_ids "$1"; }; next_run >/dev/null' _ "$T/functions.sh"
  grep -c running "$T/looks"
}
times; long=$(queue unit t/one.test.ts); one=$(looks); short=$(queue unit t/two.test.ts); two=$(looks)
# A list already in hand is asked ten times for one answer to a client, so asking it again starts no program.
: >"$T/programs"; known=$(HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d PROGRAMS=$T/programs bash -c '. "$1"; walked=$(walk -v "done"); awk() { echo awk >>"$PROGRAMS"; command awk "$@"; }; ids waiting; ids running; walked=; ids waiting' _ "$T/functions.sh"); serve
check "the runs of a list already read are named in their order, without a program" '[ "$known" = "$long"$'"'\\n'"'"$short" ] && [ ! -s "$T/programs" ]'
check "a second run that waits costs no second look at the ones that go on" '[ "$one" -gt 0 ] && [ "$two" = "$one" ]'
check "a run of few recorded seconds overtakes a longer one that came first" '[ "$(at "$short" picked)" -lt "$(at "$long" picked)" ]'
times; echo '// again' >t/two.test.ts; long=$(queue unit t/one.test.ts --fresh); short=$(queue unit t/two.test.ts); serve NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS=0
check "but not one that waited past the bound" '[ "$(at "$long" picked)" -lt "$(at "$short" picked)" ]'
fi
if want places; then
times; first=$(queue unit t/three.test.ts); second=$(queue unit t/one.test.ts); serve
check "two long ones keep their order" '[ "$(at "$first" picked)" -lt "$(at "$second" picked)" ]'
times; echo '// fourth' >t/two.test.ts; long=$(queue unit t/one.test.ts --fresh); echo nightly-main >"$T/a/d/runs/$long/owner"; short=$(queue unit t/two.test.ts); serve NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS=0
check "and the nightly run gives way however long it waited" '[ "$(at "$short" picked)" -lt "$(at "$long" picked)" ]'
fi
if want strangers; then
# The sender of the first run below is a name the host has served.
times; queue unit t/one.test.ts >/dev/null; serve; times
first=$(queue unit t/three.test.ts --fresh); second=$(NOTRECODE_TEST_DETACHED_OWNER=never-seen queue unit t/one.test.ts --fresh); serve
check "a name the host never served does not go before a run that was there first" '[ "$(at "$first" picked)" -lt "$(at "$second" picked)" ]'
# A host keeps thousands of ended runs for days, and every command asks each host for its status before it sends anything.
for v in "$T"/a/d/host-*.sh; do :; done
env HOME="$T/a" NOTRECODE_TEST_DETACHED_ROOT="$T/a/d" bash -x "$v" status '' '' me none unit </dev/null 2>"$T/trace" >/dev/null
walks=$(grep -cE '^\++ walk( |$)' "$T/trace"); looks=$(grep -c "$first/state" "$T/trace")
check "one question about the host goes through the runs once, not once per answer, and the shell opens no ended one ($walks, $looks)" '[ "$walks" = 1 ] && [ "$looks" = 0 ]'
fi

if want patience; then
# A run that waited 45 minutes against landing runs, asked like `turns`.
{ cat "$HERE/tooling/test-remote/disk.sh"; sed '/^verb=/,$d' "$HERE/tooling/test-remote/host.sh"; } >"$T/functions.sh"; now=$(date +%s)
run() { # ID STATE PROJECT OWNER MINUTES [landing|passed…]
  local dir=$T/line/runs/$1 mark; mkdir -p "$dir"; echo "$2" >"$dir/state"; echo "$3" >"$dir/project"; echo 90 >"$dir/seconds"; echo "$4" >"$dir/owner"; echo 1 >"$dir/workers"; echo $(((now - $5 * 60) * 1000)) >"$dir/order"
  shift 5; for mark in "$@"; do : >"$dir/$mark"; done
}
next() { # ID [SPARE_MB]
  local said; said=$(HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/line NOTRECODE_TEST_DETACHED_HEAVY_MB=3000 SPARE=${2:-99999} bash -c '. "$1"; gate_runs() { return 1; }; spare_mb() { echo "$SPARE"; }; next_run' _ "$T/functions.sh")
  rm -rf "$T/line"; [ "$said" = "$1" ]
}
run fix waiting unit lead 9 landing; run old waiting unit one 46; run older waiting unit two 50
check "the oldest run that waited 45 minutes goes before a landing run" 'next older'
run going running unit lead 9 landing; run fix waiting unit lead 9 landing; run old waiting unit one 46
check "also beside a landing run that is going on" 'next old'
run going running unit two 5; run fix waiting unit lead 9 landing; run old waiting unit one 46
check "but not beside another thread's run: the landing runs keep every place but one" 'next fix'
run fix waiting unit lead 9 landing passed; run new waiting unit lead 1 landing; run old waiting unit one 46
check "nor before a landing run that waited for one already" 'next fix'
run fix waiting unit lead 9 landing; run nightly waiting unit nightly-main 200
check "nor when it is the nightly run" 'next fix'
run going running unit lead 9 landing; run fix waiting unit lead 9 landing; run old waiting system one 46
check "nor when the memory for it is not there yet" 'next fix 2000'
fi

if want passed; then
hosts a=a; mkdir -p "$T/a/d" .notrecode
for f in one two three silent; do echo "// passed" >"t/$f.test.ts"; done
old=$(NOTRECODE_TEST_DETACHED_OWNER=p queue unit t/one.test.ts); second=$(NOTRECODE_TEST_DETACHED_OWNER=q queue unit t/two.test.ts)
: >.notrecode/landing-runs; fix=$(queue unit t/three.test.ts); last=$(queue unit t/silent.test.ts); rm .notrecode/landing-runs
serve NOTRECODE_TEST_DETACHED_PATIENCE_SECONDS=0
check "one old run goes first, then the landing runs that waited for it, then the next old one" '[ "$(at "$old" picked)" -lt "$(at "$fix" picked)" ] && [ "$(at "$fix" picked)" -lt "$(at "$last" picked)" ] && [ "$(at "$last" picked)" -lt "$(at "$second" picked)" ]'
fi

if want turns; then
# Whose turn it is with the host's own bounds, asked of the functions themselves over run folders written here: nothing is started.
{ cat "$HERE/tooling/test-remote/disk.sh"; sed '/^verb=/,$d' "$HERE/tooling/test-remote/host.sh"; } >"$T/functions.sh"
now=$(date +%s)
waits() { # ID SECONDS OWNER MINUTES IT HAS WAITED
  local dir=$T/turns/runs/$1; mkdir -p "$dir"; echo waiting >"$dir/state"; echo unit >"$dir/project"; echo "$2" >"$dir/seconds"; echo "$3" >"$dir/owner"; echo $(((now - $4 * 60) * 1000)) >"$dir/order"
}
served() { mkdir -p "$T/turns/served"; echo $(((now - $2 * 60) * 1000)) >"$T/turns/served/$1"; } # OWNER MINUTES AGO
asked() { HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/turns bash -c '. "$1"; gate_runs() { return 1; }; spare_mb() { echo 99999; }; shift; "$@"' _ "$T/functions.sh" "$@"; }
next() { [ "$(asked next_run)" = "$1" ]; rc=$?; rm -rf "$T/turns"; return $rc; }
waits longer 90 one 14; waits short 60 two 1
check "a run of a minute goes before one of 90 s that has waited 14 minutes" 'next short'
waits longer 90 one 16; waits short 60 two 1
check "and after it once that one has waited a quarter of an hour" 'next longer'
waits longer 90 one 16; waits short 60 two 1; echo 1200 >"$T/turns/overtake-seconds"
check "the host's file overtake-seconds says another number" 'next short'
waits longer 90 one 16; waits short 60 two 1; echo soon >"$T/turns/overtake-seconds"
check "and changes nothing without a whole number in it" 'next longer'
waits longer 90 one 44; waits raised 90 two 1; : >"$T/turns/runs/raised/urgent"
check "an urgent run goes before one that has waited 44 minutes" 'next raised'
waits longer 90 one 44; waits raised 90 two 9; : >"$T/turns/runs/raised/urgent"; waits fix 90 three 1; : >"$T/turns/runs/fix/landing"
check "and a landing run before both" 'next fix'
waits short 30 one 63; waits longer 90 two 16; served one 1; served two 50
check "a short run that has waited so long gains by it too: the oldest goes first, though its owner was served last" 'next short'
waits nightly 90 nightly-main 200; waits short 60 two 1
check "the nightly run gives way however long it waited" 'next short'
waits few 200 one 1; waits many 300 one 1
check "the place beside long runs on a full host is open to a unit run of up to four minutes" 'asked short_seat few && ! asked short_seat many'
fi

# How many workers the file `host-limits` lets start, asked of the queue's own loop over run folders written here: nothing is started.
if want 'worker-limit'; then
{ cat "$HERE/tooling/test-remote/disk.sh"; sed '/^verb=/,$d' "$HERE/tooling/test-remote/host.sh"; } >"$T/functions.sh"; d=$T/a/d
run_folder() { # ID STATE WORKERS SECONDS
  local dir=$d/runs/$1; mkdir -p "$dir"; echo "$2" >"$dir/state"; echo unit >"$dir/project"; echo "$1" >"$dir/owner"; echo "$4" >"$dir/seconds"
  echo "$3" | tee "$dir/want" >"$dir/workers"; echo "$(date +%s)000" >"$dir/order"; echo 1 >"$dir/lane"; echo $$ >"$dir/pid"
}
# The run its first look would start and with how many workers, or nothing. The second look ends it.
starts() {
  : >"$T/looks"; : >"$T/taken"; printf '100\n100\n100\n100\n100\n' >"$d/idle"
  HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$d NOTRECODE_TEST_DETACHED_FREE_MB=9000 NOTRECODE_TEST_DETACHED_NOTE_SECONDS=0 LOOKS=$T/looks TAKEN=$T/taken bash -c '. "$1"
    eval "real_$(declare -f next_run)"; next_run() { echo look >>"$LOOKS"; [ "$(grep -c look "$LOOKS")" -lt 2 ] || kill -TERM $$; echo >&8; real_next_run; }
    take() { echo "$1 $free" >>"$TAKEN"; return 1; }; sample_cpu() { :; }; cores() { echo 10; }; young() { echo 0; }
    starve_seconds=9999; drain' _ "$T/functions.sh"
  first=$(head -1 "$T/taken"); echo "limits: $(cat "$d/host-limits" 2>/dev/null || echo none): ${first:-nothing} starts"
}
run_folder next waiting 4 30; starts; free=$first; printf 'runs 2\nworkers 3' >"$d/host-limits"; starts
check "a run gets all the workers it wants with no limit, and no more than the limit" '[ "$free" = "next 4" ] && [ "$first" = "next 3" ]'
run_folder other running 2 9000; starts
check "the workers of the runs that go on count" '[ "$first" = "next 1" ]'
run_folder other running 3 9000; starts
check "with all of them in use nothing starts, not even a short run beside a long one, and the note names the limit" '[ -z "$first" ] && [ "$(tail -1 "$d/waits.tsv" | cut -f2)" = limit ]'
echo 'workers many' >"$d/host-limits"; starts; busy=$first; rm -r "$d/runs/other"; starts
check "a limit that is no number is one worker" '[ -z "$busy" ] && [ "$first" = "next 1" ]'
echo 'workers 2' >"$d/host-limits"; echo typecheck >"$d/runs/next/project"; starts; alone=$first; run_folder other running 1 9000; starts
check "a typecheck that asks for more than the limit starts with what is left of it, and does not wait for more" '[ "$alone" = "next 2" ] && [ "$first" = "next 1" ]'
# What the job runner writes, with the pid of a process that goes on, and one job whose process has ended.
job_folder() { local dir=$T/a/fleet/scratch/fj/$1; mkdir -p "$dir"; echo running >"$dir/state"; echo "$2" >"$dir/pid"; date +%s >"$dir/start"; [ -z "${3:-}" ] || echo "$3" >"$dir/workers"; }
rm -r "$d/runs/other"; echo unit >"$d/runs/next/project"; echo 'workers 4' >"$d/host-limits"
true & dead=$!; wait $dead; job_folder 100000-dead-1 $dead 3; job_folder 100001-one-2 $$ 1; starts; one=$first
job_folder 100002-two-3 $$ 2; mkdir "$d/other-workers"; echo 1 >"$d/other-workers/$$"; starts
check "a job of the job runner and what left a file of its own count too, and an ended one does not" '[ "$one" = "next 3" ] && [ -z "$first" ]'
rm -r "$T/a/fleet" "$d/other-workers"; job_folder 100003-silent-4 $$; echo 100 >"$d/host-limits"
place() { HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$d bash -c '. "$1"; cores() { echo 12; }; uname() { echo '"$1"'; }; taken_workers "$root" "$jobs" '"$2" _ "$T/functions.sh"; }
check "one that does not say its workers counts as a full place: four of twelve cores, six on a Mac" '[ "$(place Linux 0)" = 4 ] && [ "$(place Darwin 0)" = 6 ]'
young=$(place Linux 6); echo $(($(date +%s) - 6)) >"$T/a/fleet/scratch/fj/100003-silent-4/start"
check "a job of the last six seconds is one no measurement shows yet, an older one is not" '[ "$young" = 4 ] && [ "$(place Linux 6)" = 0 ]'
# Another program holds the lock and starts a job before it lets go: the queue counts again and finds the place taken.
rm -r "$T/a/fleet"; echo 'workers 1' >"$d/host-limits"; exec 5>>"$d/workers.lock"; flock 5
(for _ in $(seq 1 100); do [ -s "$T/looks" ] && break; sleep 0.05; done; sleep 0.5; job_folder 100004-late-5 $$ 1) 5>&5 & late=$!; exec 5>&-
starts; wait $late
check "a job that starts while the queue waits for the lock keeps the place" '[ -z "$first" ] && [ -d "$T/a/fleet" ]'
rm -r "$T/a/fleet"
rm "$d/host-limits"; starts
check "without the file it has all its workers again at the next look" '[ "$first" = "next 4" ]'
fi

if want limit; then
# Nothing serves the queue, so every run waits.
hosts a=a; first=$(queue unit t/one.test.ts); second=$(queue unit t/two.test.ts); queue unit t/three.test.ts >/dev/null; rc=$?
waiting() { cat "$T/$1"/d/runs/*/state 2>/dev/null | grep -c waiting; }
check "a third waiting run of one workspace is refused: it names the two and says to make them one run" '[ $rc != 0 ] && [ "$(waiting a)" = 2 ] && grep -q "$first" "$T/err" && grep -q "$second" "$T/err" && grep -q "into one run" "$T/err"'
again=$(queue unit t/one.test.ts); rc=$?
check "asking again for one of the two still joins it" '[ $rc = 0 ] && [ "$again" = "$first" ]'
NOTRECODE_TEST_DETACHED_OWNER=other queue unit t/three.test.ts >/dev/null; rc=$?
check "another workspace is not held up by it" '[ $rc = 0 ] && [ "$(waiting a)" = 3 ]'
hosts a=a,b=b; queue unit t/silent.test.ts >/dev/null; rc=$?
check "a host with a free place takes the third one" '[ $rc = 0 ] && [ "$(waiting a)" = 3 ] && [ "$(waiting b)" = 1 ]'
fi
if want batch; then
# 25 system files are three runs of one command. The queue is served once all three wait, so the command ends by itself.
hosts a=a; names=$(for n in $(seq 10 34); do echo "t/s$n.system.test.ts"; done); for f in $names; do echo '// batch' >"$f"; done
(NOTRECODE_TEST_DETACHED_OWNER=batch NOTRECODE_TEST_DETACHED_LAUNCHER=: client system $names >"$T/batch") & batch=$!
of_batch() { cat "$T"/a/d/runs/*/owner 2>/dev/null | grep -c '^batch$'; }
for _ in $(seq 1 200); do [ "$(of_batch)" = 3 ] && break; kill -0 $batch 2>/dev/null || break; sleep 0.05; done
sent=$(of_batch); serve; wait $batch; rc=$?
check "one command that is sent as three runs counts once" '[ "$sent" = 3 ] && [ $rc = 0 ] && [ "$(grep -c "^Green" "$T/batch")" = 3 ]'
fi

if want newer; then
hosts a=a; fake_command "$T/bin" jj <<<'cat "$STUB/change"'; echo aaaa >"$T/change"
old=$(queue unit t/one.test.ts t/two.test.ts); echo '// v2' >t/one.test.ts; new=$(queue unit t/one.test.ts t/two.test.ts t/three.test.ts); rc=$?
check "a newer version of the same change takes the place of the run that still waits, and says so" '[ $rc = 0 ] && [ "$(state "$old")" = done ] && [ "$(state "$new")" = waiting ] && grep -q "$old.*older version" "$T/err"'
out=$(remote wait "$old" 0); rc=$?
check "waiting for the replaced run names the one to wait for, and is not a red" '[ $rc = 2 ] && grep -q "replaced by $new" "$T/err" && ! echo "$out" | grep -q "Run it again"'
echo '// v3' >t/one.test.ts; part=$(queue unit t/one.test.ts)
check "a newer version of fewer files leaves it" '[ "$(state "$new")" = waiting ] && [ "$(state "$part")" = waiting ]'
remote stop "$part" >/dev/null; echo bbbb >"$T/change"; other=$(queue unit t/one.test.ts t/two.test.ts t/three.test.ts)
check "and so does another change of the same workspace" '[ "$(state "$new")" = waiting ] && [ "$(state "$other")" = waiting ]'
echo '// v4' >t/one.test.ts; last=$(queue unit t/one.test.ts t/two.test.ts t/three.test.ts); rc=$?
check "a replaced run gives its place back: two wait, and the newer version is not refused" '[ $rc = 0 ] && [ "$(state "$other")" = done ] && [ "$(state "$last")" = waiting ]'
remote stop "$new" >/dev/null; echo '// v5' >t/one.test.ts; both=$(queue unit --keep-older t/one.test.ts t/two.test.ts t/three.test.ts)
check "--keep-older keeps both" '[ "$(state "$last")" = waiting ] && [ "$(state "$both")" = waiting ]'
remote stop "$both" >/dev/null; mkdir .notrecode; echo '{"workers":[{"name":"a","ssh":"a"},{"name":"b","ssh":"b"}]}' >.notrecode/test-workers.json
hosts b=b; echo '// v6' >t/one.test.ts; there=$(queue unit t/one.test.ts t/two.test.ts t/three.test.ts); rc=$?
check "a newer version sent to one host takes the place of the older one that waits on another" '[ $rc = 0 ] && [ "$(state "$last")" = done ] && [ "$(cat "$T/b/d/runs/$there/state")" = waiting ] && grep -q "$last.*older version" "$T/err"'
touch "$T/off-b"; hosts a=a; echo '// v7' >t/one.test.ts; queue unit t/one.test.ts t/two.test.ts t/three.test.ts >/dev/null; rc=$?; rm "$T/off-b"
check "and another host that does not answer holds nothing up" '[ $rc = 0 ] && [ "$(cat "$T/b/d/runs/$there/state")" = waiting ] && ! grep -q "did not answer" "$T/err"'
rm -r .notrecode; serve; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"; echo '// HOLD v2' >t/hold.test.ts; next=$(remote submit unit t/hold.test.ts)
running=$(state "$id"); touch "$T/go"; remote wait "$id" 20 >/dev/null; rc=$?; remote wait "$next" 20 >/dev/null
check "a run that has started is never replaced" '[ "$running" = running ] && [ $rc = 0 ]'
check "the record of a run is dropped once its end was told, and nothing is kept in .notrecode, which the trust check reads whole" '[ -d .tmp/test-remote/sent ] && [ ! -e ".tmp/test-remote/sent/$id" ] && [ ! -e ".tmp/test-remote/sent/$id.json" ] && [ -z "$(find .notrecode -name "test-remote*" 2>/dev/null)" ]'
remote wait "$id" 20 >/dev/null; rc=$?
check "a run without a record here, as one sent before the records moved, is still waited for on its host" '[ $rc = 0 ]'
rm "$T/go" "$T/bin/jj"
fi

if want edited; then
# Two edits and the look between them in one second, made certain: every time is the same, and ctime, which nobody can set, is left out.
hosts a=a; git config core.trustctime false; same='touch -t 202601010000'
echo '// v2' >t/one.test.ts; $same t/one.test.ts; before=$(queue unit t/one.test.ts); $same .tmp/test-remote/index
echo '// v3' >t/one.test.ts; $same t/one.test.ts; after=$(queue unit t/one.test.ts)
check "an edit of the same length in the second of the last submit is sent, not answered by the run before it" '[ -n "$before" ] && [ -n "$after" ] && [ "$before" != "$after" ] && [ "$(git -C "$T/a/d/repo.git" show "$(cat "$T/a/d/runs/$after/sha"):t/one.test.ts")" = "// v3" ]'
fi

if want landing; then
hosts a=a; mkdir -p "$T/a/d" .notrecode; long='t/one.test.ts t/two.test.ts t/three.test.ts'
for f in $long t/silent.test.ts; do echo "// landing" >"$f"; printf '%s	500000
' "$f" >>"$T/a/d/durations.tsv"; done; echo '// short' >t/hold.test.ts; printf 't/hold.test.ts	1000
' >>"$T/a/d/durations.tsv"
others=$(NOTRECODE_TEST_DETACHED_OWNER=other queue unit t/silent.test.ts); short=$(NOTRECODE_TEST_DETACHED_OWNER=other queue unit t/hold.test.ts)
: >.notrecode/landing-runs; ids=; rcs=; for f in $long; do ids="$ids $(queue unit "$f")"; rcs="$rcs$?"; done; rm .notrecode/landing-runs; listed=$(remote ls); read -r first second third <<<"$ids"
check "the landing workspace may have more than two waiting, and ls names them" '[ "$rcs" = 000 ] && [ "$(echo "$listed" | grep -c "waiting.* landing$")" = 3 ]'
serve NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS=0
check "landing runs go first, before a short run and one that waited past the bound" '[ "$(at "$third" picked)" -lt "$(at "$others" picked)" ] && [ "$(at "$third" picked)" -lt "$(at "$short" picked)" ]'
check "among themselves they keep the order they were sent in" '[ "$(at "$first" picked)" -lt "$(at "$second" picked)" ] && [ "$(at "$second" picked)" -lt "$(at "$third" picked)" ]'
fi

if want urgent; then
hosts a=a; mkdir -p "$T/a/d"
for f in one two three silent; do echo "// urgent" >"t/$f.test.ts"; printf 't/%s.test.ts\t500000\n' "$f" >>"$T/a/d/durations.tsv"; done; echo '// short' >t/hold.test.ts; printf 't/hold.test.ts\t1000\n' >>"$T/a/d/durations.tsv"
as() { local owner=$1; shift; NOTRECODE_TEST_DETACHED_OWNER=$owner queue "$@"; }
long=$(as p unit t/silent.test.ts); short=$(as q unit t/hold.test.ts); raised=$(as r unit t/one.test.ts); named=$(as s unit --urgent t/two.test.ts); again=$(as r unit --urgent t/one.test.ts); red=$(as u unit --main-red t/three.test.ts); listed=$(remote ls --all)
check "ls names the urgent runs, and asking again with the flag moves up the one that waits" '[ "$again" = "$raised" ] && [ "$(echo "$listed" | grep -c "waiting.* urgent$")" = 2 ] && [ "$(echo "$listed" | grep -c "waiting.* landing$")" = 1 ]'
serve NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS=0
check "the fix of a red main goes first, then the urgent runs in the order they were sent" '[ "$(at "$red" picked)" -lt "$(at "$raised" picked)" ] && [ "$(at "$raised" picked)" -lt "$(at "$named" picked)" ]'
check "then the rest: one that waited past the bound, and a short one" '[ "$(at "$named" picked)" -lt "$(at "$long" picked)" ] && [ "$(at "$named" picked)" -lt "$(at "$short" picked)" ]'
fi

if want hosts; then
hosts a=a,b=b
# Three lanes from an earlier day on a host short of disk; the second was used just now.
mkdir -p "$T"/a/d/lanes/{2,3}; touch -t 202001010000 "$T/a/d/lanes/3"; export NOTRECODE_TEST_DETACHED_SPARE_DISK_MB=999999999
# The recorded times make two workers worth it, and neither host has more room than one.
for h in a b; do mkdir -p "$T/$h/d"; printf 't/two.test.ts\t60000\nt/three.test.ts\t60000\n' >>"$T/$h/d/durations.tsv"; echo 0 >"$T/$h/d/idle"; done
echo '// split' >t/one.test.ts
id=$(remote submit unit t/two.test.ts t/three.test.ts); out=$(remote wait "$id" 20); rc=$?
check "two long files go to two hosts, and both answers make the verdict" '[ $rc = 0 ] && [ -d "$T/a/d/runs/$id" ] && [ -d "$T/b/d/runs/$id" ] && echo "$out" | grep -q "^Green: 2 files"'
check "short of disk, a lane idle for hours goes and one used lately stays" '[ ! -e "$T/a/d/lanes/3" ] && [ -d "$T/a/d/lanes/2" ] && grep -q "lane 3 went" "$T/a/d/drain.log"'
unset NOTRECODE_TEST_DETACHED_SPARE_DISK_MB; rm -r "$T/a/d/lanes/2"
rm -r "$T/b/d/runs/$id"; again=$(remote submit unit t/two.test.ts t/three.test.ts); out=$(remote wait "$again" 20); rc=$?
check "a run one of its hosts lost is replaced on both" '[ $rc = 0 ] && [ "$again" = "$id" ] && grep -q "replacing the earlier" "$T/err.submit" && echo "$out" | grep -q "^Green: 2 files"'
touch "$T/off-b"; out=$(remote wait "$id" 20); rc=$?
check "a host that does not answer is never green" '[ $rc = 1 ] && echo "$out" | grep -q "1 requested files are on a host that did not answer"'
touch "$T/off-a"; remote wait "$id" 0 >/dev/null; rc=$?
check "no host answers: named, and not taken for an unknown run" '[ $rc = 75 ] && grep -q "is not known" "$T/err"'
check "a host that was off is asked with a short connection until it answers" '[ "$(sort "$T/refused" | tr "\n" " ")" = "a ConnectTimeout=10 b ConnectTimeout=10 b ConnectTimeout=2 " ]'
remote ls >/dev/null; check "ls names a host that did not answer" 'grep -q "^\[a\] did not answer" "$T/err" && grep -q "^\[b\] did not answer" "$T/err"'
rm "$T/off-a" "$T/off-b"
hosts a=a; echo '// paused' >t/one.test.ts; id=$(NOTRECODE_TEST_DETACHED_RESERVE_MB=99999999 remote submit unit t/one.test.ts); remote stop "$id" >/dev/null
hosts a=a,b=b; mkdir -p "$T/none/data/fleet"
printf '{"version":1,"hosts":[{"id":"a","name":"","firstSeenAt":1,"lastSeenAt":1,"platform":"linux","arch":"x64","cpus":1,"slots":1,"weight":1,"pause":{"at":1,"until":null},"note":""}]}' >"$T/none/data/fleet/hosts.json"
out=$(remote run unit t/one.test.ts); rc=$?; rm "$T/none/data/fleet/hosts.json"
check "a paused host takes no run, and the stopped one it still holds does not speak for the new" '[ $rc = 0 ] && grep -q "a skipped: .*paused" "$T/err" && [ ! -e "$T/cache/notrecode/test-remote/off/b" ] && [ "$(cat "$T/a/d/runs/$id/rc")" = 143 ] && echo "$out" | grep -q "^Green: 1 files"'
check "the host that took the run is noted beside the roster, and the paused one is not" 'grep -q "\"host\":\"b\"" "$T/none/data/fleet/ssh-use/b.json" && [ ! -e "$T/none/data/fleet/ssh-use/a.json" ]'
fi

if want renamed; then
hosts old=a; echo 'export NOTRECODE_TEST_DETACHED_RESERVE_MB=99999999' >"$T/env-a"
id=$(remote submit unit t/one.test.ts)
hosts renamed=a,b=b
out=$(remote wait "$id" 10); rc=$?
check "a renamed host releases its waiting part once" '[ "$rc" = 0 ] && grep -q "renamed is still busy: this run goes to b" "$T/err" && [ "$(ran one.test)" = 1 ] && [ ! -e "$T/a/d/runs/$id" ]'
fi

if want moves; then
# Host b is off when the run is sent, and host a has no memory to start it: it waits there until b answers again.
hosts a=a,b=b; echo 'export NOTRECODE_TEST_DETACHED_RESERVE_MB=99999999' >"$T/env-a"; touch "$T/off-b"
sent() { for run in "$T"/a/d/runs/*/state; do [ -e "$run" ] && return 0; done; return 1; }
began=$(perl -MTime::HiRes=time -e 'printf "%d", time * 1000')
(remote run unit t/one.test.ts >"$T/moved"; echo $? >"$T/moved.rc") & moving=$!
for _ in $(seq 1 400); do sent && break; sleep 0.05; done; sent; waited=$?
raised=$(on_a raise "$(ls "$T/a/d/runs")" urgent)
rm "$T/off-b"; wait $moving
check "a run that waits goes to a host that would start it sooner, once" '[ $waited = 0 ] && [ "$(cat "$T/moved.rc")" = 0 ] && grep -q "^Green: 1 files" "$T/moved" && [ "$(ran one.test)" = 1 ] && grep -q "a is still busy: this run goes to b" "$T/err"'
moved=$(ls "$T/b/d/runs"); order=$(cat "$T/b/d/runs/$moved/order"); came=$(awk '$1 == "submitted" {print $2}' "$T/b/d/runs/$moved/events")
# Both stub hosts read one clock, so its place is a time between the command and the move.
check "it keeps the place its first host gave it" '[ "$began" -le "$order" ] && [ "$order" -lt "$came" ]'
check "and the rank it was given while it waited there" '[ "$raised" = raised ] && [ -e "$T/b/d/runs/$moved/urgent" ]'
check "and the host it left keeps nothing of it" '! sent && [ "$(ls "$T/b/d/runs" | wc -l | tr -d " ")" = 1 ]'
rm "$T/env-a"; hosts a=a; drained a
echo '// HOLD release' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"
held=$(on_a release "$id" "$(cat "$T/a/d/runs/$id/attempt")"); started=$(on_a started "$id" 0); touch "$T/go"; out=$(remote wait "$id" 20); rc=$?; rm "$T/go"
check "a run that has started is not given back, and ends where it is" '[ "$held" = kept ] && [ "$started" = running ] && [ $rc = 0 ]'
drained a; id=$(NOTRECODE_TEST_DETACHED_LAUNCHER=: remote submit unit t/two.test.ts); other=$(on_a release "$id" 1); kept=$(cat "$T/a/d/runs/$id/state")
check "nor one a later submission replaced" '[ "$other" = kept ] && [ "$kept" = waiting ]'
mv "$T/a/d/runs/$id/state" "$T/a/d/runs/$id/taken"; echo '// next' >t/three.test.ts; remote run unit t/three.test.ts >/dev/null; out=$(remote wait "$id" 20); rc=$?
check "a run whose queue was killed while it took it is started by the next one" '[ $rc = 0 ] && echo "$out" | grep -q "^Green: 1 files"'
fi

if want silent; then
# As above, but a stops answering while the run waits there, and b is back first.
hosts a=a,b=b; echo 'export NOTRECODE_TEST_DETACHED_RESERVE_MB=99999999' >"$T/env-a"; touch "$T/off-b"
(NOTRECODE_TEST_DETACHED_WAIT_SECONDS=40 remote run unit t/one.test.ts >"$T/moved"; echo $? >"$T/moved.rc") & moving=$!
for _ in $(seq 1 400); do ls "$T"/a/d/runs/*/state >/dev/null 2>&1 && break; sleep 0.05; done
touch "$T/off-a"; rm "$T/off-b"
for _ in $(seq 1 400); do [ "$(grep -c '^a ' "$T/refused")" -ge 2 ] && break; sleep 0.05; done
check "a run on a host that stopped answering is not started elsewhere: it may have started there" '[ "$(grep -c "^a " "$T/refused")" -ge 2 ] && ! ls "$T"/b/d/runs/*/state >/dev/null 2>&1'
rm "$T/off-a"; wait $moving
check "once the host answers and the run still waits there it moves, and runs once" '[ "$(cat "$T/moved.rc")" = 0 ] && [ "$(ran one.test)" = 1 ] && grep -q "a does not answer" "$T/err" && grep -q "this run goes to b" "$T/err"'
hosts a=a; id=$(remote submit unit t/two.test.ts); hosts a=a,b=b; touch "$T/off-a"; again=$(remote submit unit t/two.test.ts)
check "asked for again while its host is silent, it is not started a second time" '[ "$again" = "$id" ] && [ ! -e "$T/b/d/runs/$id" ] && grep -q "may still run there" "$T/err"'
again=$(remote submit unit --fresh t/two.test.ts); remote wait "$again" 20 >/dev/null
check "unless --fresh asks for it" '[ "$again" = "$id" ] && [ "$(cat "$T/b/d/runs/$id/rc")" = 0 ]'
fi

if want memory; then
# The host's own CPU stays out of these, as in `workers`, and so does its memory: other programs take and free it meanwhile.
hosts a=a; mkdir -p "$T/a/d"; export NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS=600 NOTRECODE_TEST_DETACHED_FREE_MB=100000; idle() { printf '100\n100\n100\n100\n100\n' >"$T/a/d/idle"; }
idle; id=$(NOTRECODE_TEST_DETACHED_HEAVY_MB=99999999 remote submit typecheck); other=$(remote submit unit t/one.test.ts); remote wait "$other" 20 >/dev/null; rc=$?
check "a typecheck waits until the memory it needs is free, and a small run does not wait for it" '[ $rc = 0 ] && [ "$(state "$id")" = waiting ]'
remote stop "$id" >/dev/null; drained a
idle; export NOTRECODE_TEST_DETACHED_WORKER_MB=60000; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"
echo $(( $(date +%s) - 20 )) >"$T/a/d/runs/$id/start"; other=$(remote submit unit t/two.test.ts)
now=$(HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$(ls "$T"/a/d/host-*.sh | head -1)" started "$other" 3); touch "$T/go"; remote wait "$other" 20 >/dev/null; rc=$?
check "the memory a run has not taken yet is not given to the next one" '[ "$now" = waiting ] && [ $rc = 0 ]'
rm "$T/go"; drained a; export NOTRECODE_TEST_DETACHED_WORKER_MB=1; echo 1 >"$T/a/d/heavy-limit"; echo '// HOLD' >t/page.system.test.ts; echo '// other' >t/other.system.test.ts
idle; id=$(remote submit system t/page.system.test.ts); until_file "$T/a/d/runs/$id/pid"; heavy=$(remote submit system --keep-older t/other.system.test.ts); other=$(remote submit unit t/three.test.ts); remote wait "$other" 20 >/dev/null; rc=$?
check "a host with a heavy-limit of 1 starts no second browser test beside the first, and unit files still run" '[ $rc = 0 ] && [ "$(state "$id")" = running ] && [ "$(state "$heavy")" = waiting ]'
before() { HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$(ls "$T"/a/d/host-*.sh | head -1)" status none-none "" me req "$1" - - | awk '$1 == "ahead-short" {print $2}'; }
idle; check "a run that the heavy-limit holds back is before the next browser test, not before unit files or a typecheck" '[ "$(before unit)" = 0 ] && [ "$(before typecheck)" = 0 ] && [ "$(before system)" -gt 0 ]'
idle; types=$(remote submit typecheck); remote wait "$types" 20 >/dev/null; rc=$?
check "a typecheck does not wait for the browser test that runs, nor for the one that waits" '[ $rc = 0 ] && [ "$(state "$id")" = running ] && [ "$(state "$heavy")" = waiting ]'
touch "$T/go"; remote wait "$heavy" 20 >/dev/null; rc=$?
check "and starts it when that one has ended" '[ $rc = 0 ] && [ "$(at "$heavy" picked)" -ge "$(at "$id" ended)" ]'
fi

if want heavy; then
hosts a=a; mkdir -p "$T/a/d"; export NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS=600 NOTRECODE_TEST_DETACHED_WORKER_MB=1; idle() { printf '100\n100\n100\n100\n100\n' >"$T/a/d/idle"; }
echo 2 >"$T/a/d/heavy-limit"; echo '// HOLD page' >t/page.system.test.ts; echo '// HOLD other' >t/other.system.test.ts; echo '// third' >t/third.system.test.ts
idle; id=$(remote submit system t/page.system.test.ts); until_file "$T/a/d/runs/$id/pid"
idle; second=$(remote submit system --keep-older t/other.system.test.ts); until_file "$T/a/d/runs/$second/pid"
idle; heavy=$(remote submit system --keep-older t/third.system.test.ts); other=$(remote submit unit t/one.test.ts); remote wait "$other" 20 >/dev/null; rc=$?
check "with a heavy-limit of 2 a second one starts beside the first, a third waits, and unit files still run" '[ $rc = 0 ] && [ "$(state "$id")" = running ] && [ "$(state "$second")" = running ] && [ "$(state "$heavy")" = waiting ]'
echo none >"$T/a/d/heavy-limit"; idle; other=$(remote submit unit t/two.test.ts); remote wait "$other" 20 >/dev/null
check "a heavy-limit that is no number lets no further one start" '[ "$(state "$heavy")" = waiting ]'
touch "$T/go"; remote wait "$heavy" 20 >/dev/null; rc=$?
check "and the third starts once they have ended" '[ $rc = 0 ] && [ "$(at "$heavy" picked)" -ge "$(at "$id" ended)" ] && [ "$(at "$heavy" picked)" -ge "$(at "$second" ended)" ]'
fi

if want outlives; then
hosts a=a; own_ends() { [ -s "$T/own" ] || return 1; for _ in $(seq 1 100); do kill -0 "$(cat "$T/own")" 2>/dev/null || return 0; sleep 0.1; done; kill "$(cat "$T/own")"; return 1; }
echo '// OWN HOLD cut' >t/hold.test.ts; NOTRECODE_TEST_DETACHED_CAP_SECONDS=2 remote run unit t/hold.test.ts >/dev/null; drained a
check "a run cut at its time limit ends the process it started in a session of its own" 'own_ends'
rm "$T/own"; echo '// OWN HOLD stop' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/own"; remote stop "$id" >/dev/null
check "so does a stopped one" 'own_ends'
echo '// OWN' >t/one.test.ts; remote run unit t/one.test.ts >/dev/null; rc=$?
check "and one that ends by itself, whose verdict stays green" '[ $rc = 0 ] && own_ends'
fi

if want looks; then
# The host script finds this `cat` before the real one: a status call that starts it for every waiting run cost a host 700 starts.
hosts a=a; id=$(NOTRECODE_TEST_DETACHED_LAUNCHER=: remote submit unit t/one.test.ts); d=$T/a/d/runs
mkdir -p "$T/a/.nix-profile/bin"; printf '#!/bin/sh\necho >>"$STUB/looks"\nexec /bin/cat "$@"\n' >"$T/a/.nix-profile/bin/cat"; chmod +x "$T/a/.nix-profile/bin/cat"
asks() { : >"$T/looks"; for v in "$T"/a/d/host-*.sh; do :; done; echo t/two.test.ts | HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$v" status aaaaaaaa "" me aaaaaaaa unit - - >"$T/said"; started=$(wc -l <"$T/looks"); before=$(sed -n 's/^ahead-any //p' "$T/said"); }
for tool in awk grep wc perl; do printf '#!/bin/sh\necho >>"$STUB/lists"\nexec %s "$@"\n' "$(command -v $tool)" >"$T/a/.nix-profile/bin/$tool"; chmod +x "$T/a/.nix-profile/bin/$tool"; done
lists() { : >"$T/looks"; : >"$T/lists"; HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$v" ls >"$T/listed"; listed=$(cat "$T/looks" "$T/lists" | wc -l); }
asks; one=$started short=$before; lists; one_listed=$listed
for n in 1 2 3 4 5; do cp -R "$d/$id" "$d/copy-$n"; done; asks; lists; rm -r "$T/a/.nix-profile"
echo "cat started $one times with 1 run waiting, $started with 6; ls started $one_listed programs, then $listed"
check "nor does the list of runs, which still names each one" '[ "$listed" = "$one_listed" ] && [ "$(grep -c " waiting .* unit 0/1 files, 0 red, rc=, for [0-9]*s$" "$T/listed")" = 6 ]'
# A host keeps the runs of three days: some thousand ended ones, of which `ls` names ten. Before the
# next check, whose queue may start and end some of the copies where memory is free.
for n in 01 02 03 04 05 06 07 08 09 10 11 12; do cp -R "$d/$id" "$d/ended-$n"; echo "done" >"$d/ended-$n/state"; echo "1$n" >"$d/ended-$n/order"; done; : >"$T/walked"
awk '/^verb=/{print "eval \"real_$(declare -f walk)\"; walk() { echo walk >>\"$WALKED\"; real_walk \"$@\"; }"} {print}' "$v" >"$T/a/d/host-walks.sh"
WALKED=$T/walked HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$T/a/d/host-walks.sh" ls >"$T/listed"; named=$(awk '/^ended-/{printf "%s ", $1}' "$T/listed"); walked=$(wc -l <"$T/walked" | tr -d ' ')
echo "ls went through the kept runs $walked times and named $named"
check "ls goes through the kept runs once, and names those that wait and the ten that ended last" '[ "$walked" = 1 ] && [ "$named" = "ended-03 ended-04 ended-05 ended-06 ended-07 ended-08 ended-09 ended-10 ended-11 ended-12 " ] && grep -q "^$id waiting " "$T/listed"'
# The process that serves a queue looks once a second for as long as anything waits. Three looks at a line it cannot serve, for want of a lane.
walks() {
  { cat "$HERE/tooling/test-remote/disk.sh"; sed '/^verb=/,$d' "$HERE/tooling/test-remote/host.sh"; } >"$T/functions.sh"; : >"$T/walked"
  HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d NOTRECODE_TEST_DETACHED_LANES=0 WALKED=$T/walked bash -c '. "$1"
    eval "real_$(declare -f walk)"; walk() { echo walk >>"$WALKED"; real_walk "$@"; }
    eval "real_$(declare -f next_run)"; next_run() { echo look >>"$WALKED"; [ "$(grep -c look "$WALKED")" -lt 3 ] || kill -TERM $$; real_next_run; }
    drain' _ "$T/functions.sh"
  walked=$(awk '/look/{looks++; next} looks==1 || looks==2{n++} END{print n+0}' "$T/walked")
}
walks; echo "between three looks the queue went through the kept runs $walked times"
check "the process that serves the queue goes through the kept runs once for each look" '[ "$(grep -c look "$T/walked")" = 3 ] && [ "$walked" = 2 ]'
check "a status starts no process for each run that waits" '[ "$started" = "$one" ]'
check "and still counts the work of every one of them" 'grep -q "^queued 6$" "$T/said" && [ "$before" -ge $((short + 5 * 4)) ]'
fi

# Why the next run waits, for a replay of the day. The queue is asked to end after so many looks.
if want notes; then
hosts a=a; one=$(queue unit t/one.test.ts); two=$(queue unit t/two.test.ts); notes=$T/a/d/waits.tsv
{ cat "$HERE/tooling/test-remote/disk.sh"; sed '/^verb=/,$d' "$HERE/tooling/test-remote/host.sh"; } >"$T/functions.sh"
# Each look wakes the next one, so none waits out its second.
noting() { # LOOKS SETUP [NAME=VALUE…]
  local looks=$1 setup=$2; shift 2; : >"$T/noted"
  env HOME="$T/a" NOTRECODE_TEST_DETACHED_ROOT="$T/a/d" NOTED="$T/noted" LOOKS="$looks" "$@" bash -c '. "$1"
    eval "real_$(declare -f next_run)"; next_run() { echo look >>"$NOTED"; [ "$(grep -c look "$NOTED")" -lt "$LOOKS" ] || kill -TERM $$; echo >&8; real_next_run; }
    sample_cpu() { :; }; free_mb() { echo 9700; }; cores() { echo 10; }; young() { echo 0; }
    '"$setup"'
    drain' _ "$T/functions.sh"
}
field() { tail -1 "$notes" | cut -f"$1"; }
printf '50\n50\n50\n50\n50\n' >"$T/a/d/idle"
# With no PATH a note that started a program would fail: this one is made every few seconds, on hosts where starts are what is short.
noting 3 'eval "real_$(declare -f note_wait)"; note_wait() { local PATH=/none; real_note_wait "$@"; }' NOTRECODE_TEST_DETACHED_MIN_DISK_MB=999999999 NOTRECODE_TEST_DETACHED_NOTE_SECONDS=0
check "a run that waits leaves one line while nothing changes: why, which, and what the look had read, without starting a program" '[ "$(wc -l <"$notes")" -eq 1 ] && [ "$(field 2-9 | tr "\t" " ")" = "disk $one unit 5 9500 2 0 0" ]'
rm "$notes"; noting 3 'measure_room() { room_is=0 spare_is=$((8000 - 500 * $(grep -c look "$NOTED"))); }; short_seat() { return 1; }; starve_seconds=9999' NOTRECODE_TEST_DETACHED_NOTE_SECONDS=0
check "a number that changes leaves another line" '[ "$(cut -f2,6 "$notes" | tr "\t\n" "  ")" = "cpu 7500 cpu 7000 cpu 6500 " ]'
rm "$notes"; noting 3 'measure_room() { room_is=0 spare_is=$((8000 - 500 * $(grep -c look "$NOTED"))); }; short_seat() { return 1; }; starve_seconds=9999'
check "but not within ten seconds of the last" '[ "$(wc -l <"$notes")" -eq 1 ]'
gate_starts; noting 2 'gate_fenced() { return 1; }' NOTRECODE_TEST_DETACHED_GATE_LOCK="$T/gate"; gate_ends
check "a landing gate is the reason while it has the host" '[ "$(field 2)" = gate ]'
for n in $(seq 1 12); do echo "$n"; done >"$notes"; noting 2 : NOTRECODE_TEST_DETACHED_MIN_DISK_MB=999999999 NOTRECODE_TEST_DETACHED_NOTE_LIMIT=8
check "the file keeps its newest lines and no more than its limit" '[ "$(wc -l <"$notes")" -eq 6 ] && [ "$(head -1 "$notes")" = 8 ] && [ "$(field 2)" = disk ]'
fi

if want live; then
hosts a=a; echo '// TALKS HOLD live' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"
on_a wait "$id" 20 live 0 >"$T/live" & reading=$!
for _ in $(seq 1 200); do grep -q '^@@live and more$' "$T/live" && break; sleep 0.05; done
check "the output arrives while the run still runs" 'grep -q "^@@live first words$" "$T/live" && [ "$(cat "$T/a/d/runs/$id/state")" = running ] && ! grep -q "^state " "$T/live"'
rest=$(on_a wait "$id" 1 live "$(grep -n "first words" "$T/live" | cut -d: -f1)")
check "a second wait goes on after the lines the first one printed" 'echo "$rest" | grep -q "^@@live and more$" && ! echo "$rest" | grep -q "first words"'
# The host script finds this `sleep` before the real one. A shell loop starts one for each look, ten times a second.
mkdir -p "$T/a/.nix-profile/bin"; printf '#!/bin/sh\necho >>"$STUB/looks"\nexec /bin/sleep "$@"\n' >"$T/a/.nix-profile/bin/sleep"; chmod +x "$T/a/.nix-profile/bin/sleep"
: >"$T/looks"; out=$(on_a wait "$id" 2); echo "a wait of 2 s started sleep $(wc -l <"$T/looks") times"; rm -r "$T/a/.nix-profile"
check "a wait looks at its run without a process for each look" 'echo "$out" | grep -q "^state running" && [ ! -s "$T/looks" ]'
touch "$T/go"; wait $reading; rm "$T/go"
check "and the result follows the last line, without the reporter's own marks before it" 'grep -q "^state done" "$T/live" && ! grep -q "^@@live @@notre-file" "$T/live"'
echo '// TALKS RED' >t/one.test.ts; out=$(remote run unit t/one.test.ts); rc=$?
check "a red run prints its output once" '[ $rc = 1 ] && [ "$(echo "$out" | grep -c "first words")" = 1 ] && echo "$out" | grep -q "✗ t/one.test.ts > is red"'
fi

if want versions; then
# A checkout of another version serves the queue: its own `_run` knows nothing.
hosts a=a; id=$(NOTRECODE_TEST_DETACHED_LAUNCHER=: remote submit unit t/one.test.ts); first=$(cat "$T/a/d/runs/$id/state")
cat "$HERE"/tooling/test-remote/{disk,host}.sh | sed 's/^  _run) .*/  _run) exit 1;;/' >"$T/a/d/host-other.sh"
HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$T/a/d/host-other.sh" drain; out=$(remote wait "$id" 0); rc=$?
check "a run is run by the script it came with, whoever serves the queue" '[ $rc = 0 ] && echo "$out" | grep -q "^Green: 1 files"'
id=$(NOTRECODE_TEST_DETACHED_LAUNCHER=: remote submit unit t/two.test.ts); echo queued >"$T/a/d/runs/$id/state"; rm "$T/a/d/runs/$id/script"; out=$(remote wait "$id" 20); rc=$?
check "a run waits under a word an older process does not serve, and the run of an older checkout is served too" '[ "$first" = waiting ] && [ $rc = 0 ] && echo "$out" | grep -q "^Green: 1 files"'
fi

if want newest; then
hosts a=a; export NOTRECODE_TEST_DETACHED_LANES=1; echo '// HOLD newest' >t/hold.test.ts
older() { HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$T/a/d/host-older.sh" "$@"; }
served_by() { for pid in $(serving); do ps -o args= -p "$pid"; done | awk '{print $2}' | sort -u; }
# A submit does not wait for the queue process it starts, so on a loaded host that one shows up a moment later.
serves() { for _ in $(seq 1 100); do [ "$(served_by)" = "$1" ] && return 0; sleep 0.1; done; return 1; }
held=$(queue unit t/hold.test.ts); this=$(cat "$T/a/d/runs/$held/script"); waits=$(queue unit t/two.test.ts)
# Both were sent by a checkout with the older script.
for id in "$held" "$waits"; do echo host-older.sh >"$T/a/d/runs/$id/script"; done
check "a version that is not on main names itself on no host" '[ ! -e "$T/a/d/newest" ]'
{ cat "$HERE/tooling/test-remote/disk.sh" "$HERE/tooling/test-remote/host.sh"; echo '# older'; } >"$T/a/d/host-older.sh"
older started "$held" 10 >/dev/null; until_file "$T/a/d/runs/$held/pid"; first=$(cat "$T/a/d/runs/$held/pid"); before=$(served_by)
cp "$HERE/tooling/test-remote/disk.sh" "$HERE/tooling/test-remote/host.sh" tooling/test-remote/; git add -A; git commit -qm landed; git update-ref refs/remotes/origin/main HEAD
# A loaded host: the new queue process gets its own group a second late, and the submit that started it ends with its group.
mkdir "$T/late"; echo 'package Late; use POSIX (); no warnings; my $own = \&POSIX::setsid; *POSIX::setsid = sub { sleep 1; $own->() }; 1' >"$T/late/Late.pm"
next=$(PERL5OPT="-I$T/late -MLate" remote submit unit t/one.test.ts)
check "main's version takes a queue over from an older one, and no run is lost or started twice" '[ "$before" = "$T/a/d/host-older.sh" ] && serves "$T/a/d/$this" && [ "$(state "$held")" = running ] && [ "$(cat "$T/a/d/runs/$held/pid")" = "$first" ] && kill -0 "$first" && ps -o args= -p "$first" | grep -q "host-older.sh _run" && [ "$(state "$waits")" = waiting ] && [ "$(state "$next")" = waiting ]'
touch "$T/go"; remote wait "$held" 20 >/dev/null; one=$?; remote wait "$next" 20 >/dev/null; two=$?; remote wait "$waits" 20 >/dev/null; three=$?; rm "$T/go"; drained a
check "the run it found running, the one it found waiting and the new one end green, each started once" '[ $one = 0 ] && [ $two = 0 ] && [ $three = 0 ] && [ "$(sort "$T/ran" | uniq -c | awk "{print \$1}" | tr "\n" " ")" = "1 1 1 " ]'
echo '// HOLD again' >t/hold.test.ts; held=$(queue unit t/hold.test.ts); older started "$held" 10 >/dev/null; until_file "$T/a/d/runs/$held/pid"
check "an older workspace that submits to an empty queue starts main's version, not its own" 'serves "$T/a/d/$this"'
older started "$held" 0 >/dev/null
check "and it does not end the one that serves" '[ "$(served_by)" = "$T/a/d/$this" ] && [ "$(state "$held")" = running ]'
# The next version of main, which says so in each answer. `$this` was main's before it; host-older.sh never was.
{ sed 's/^  status)$/  status) echo "from newer $*"/; s/^  ls)/  ls) echo "from newer"/' "$T/a/d/$this"; } >"$T/a/d/host-newer.sh"
asks() { echo t/one.test.ts | HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d NOTRECODE_TEST_DETACHED_MAIN=${main:-} bash "$T/a/d/$1" "${@:2}"; }
main=99999999999 asks host-newer.sh ls >/dev/null
check "a checkout with an earlier version of main is answered by main's newest, with its own words" '[ "$(asks "$this" ls | head -n 1)" = "from newer" ] && asks "$this" status aaaaaaaa "" me aaaaaaaa unit - - >"$T/said"; grep -q "^from newer aaaaaaaa  me aaaaaaaa unit - -$" "$T/said" && grep -q "^queued [0-9]" "$T/said"'
check "a version main never had answers for itself" 'asks host-older.sh ls >"$T/said"; [ -s "$T/said" ] && ! grep -q "from newer" "$T/said"'
rm "$T/a/d/host-newer.sh"
check "and so does an earlier one when the newest is gone from the host" 'asks "$this" ls >"$T/said"; [ -s "$T/said" ] && ! grep -q "from newer" "$T/said"'
touch "$T/go"; remote wait "$held" 20 >/dev/null; unset NOTRECODE_TEST_DETACHED_LANES
fi

# The host's own CPU stays out of the next two parts: the queue under test takes no reading of its own while they run.
# Nor its CPU count: this test itself may run beside a landing gate, on four CPUs, and `nproc` counts only those.
own_readings() {
hosts a=a; export NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS=600; mkdir -p "$T/a/d"
fake_command "$T/a/.nix-profile/bin" nproc <<<'echo 12'
}
long_files() { printf 't/one.test.ts\t20000\nt/two.test.ts\t20000\n' >>"$T/a/d/durations.tsv"; }
if want workers; then
own_readings; long_files; printf '100\n100\n100\n100\n0\n' >"$T/a/d/idle"
id=$(remote submit unit t/one.test.ts t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "one busy second among idle ones does not leave a run with one worker" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 2 ]'
check "and the run keeps what was measured when it started" 'grep -q "^idle 100 100 100 100 0 free-mb [0-9]* no-gate$" "$T/a/d/runs/$id/measured"'
unset NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS; drained a
echo '// HOLD killed' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"
end_queue -9
check "a killed queue leaves nothing that measures on" '[ -n "$queue" ] && ! serving'
touch "$T/go"; until_file "$T/a/d/runs/$id/rc"; rm "$T/go"
fi

if want readings; then
own_readings; export NOTRECODE_TEST_DETACHED_STARVE_SECONDS=600
long_files; echo 0 >"$T/a/d/idle"; touch -t 202001010000 "$T/a/d/idle"
id=$(remote submit unit t/one.test.ts t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "a reading from the queue's last time awake decides nothing" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 2 ]'
drained a; long_files; echo 0 >"$T/a/d/idle"; echo '// one reading' >t/one.test.ts
id=$(remote submit unit t/one.test.ts t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "the first second after the queue woke does not decide alone" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 2 ]'
fi

if want takeover; then
hosts a=a; export NOTRECODE_TEST_DETACHED_LANES=1; echo '// HOLD takeover' >t/hold.test.ts; echo '// takeover' >t/one.test.ts
going=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$going/pid"; next=$(remote submit unit t/one.test.ts)
end_queue -TERM
check "a run goes on without its queue, and the next one still waits" '[ -n "$queue" ] && ! serving && kill -0 "$(cat "$T/a/d/runs/$going/pid")" && [ "$(state "$going")" = running ] && [ "$(state "$next")" = waiting ]'
# As after a machine that went down in the middle of a start: the run is taken, and its new state came back empty.
mv "$T/a/d/runs/$next/state" "$T/a/d/runs/$next/taken"; : >"$T/a/d/runs/$next/state"
serve & served=$!; touch "$T/go"; one=$(remote wait "$going" 20); two=$(remote wait "$next" 20); wait $served; rm "$T/go"
check "the next queue ends the one, starts the other though its state is empty, and runs neither twice" 'echo "$one" | grep -q "^Green: 1 files" && echo "$two" | grep -q "^Green: 1 files" && [ "$(sort "$T/ran" | uniq -c | awk "{print \$1}" | sort -u)" = 1 ] && [ ! -e "$T/a/d/runs/$going/requeued" ]'
drained a; echo '// looked at' >t/two.test.ts; id=$(queue unit t/two.test.ts)
(exec 9>"$T/a/d/drain.lock"; flock 9; : >"$T/held"; sleep 0.3) & until_file "$T/held"; serve; wait $!
check "a queue that starts while another call looks at its lock serves the run" '[ "$(state "$id")" = done ]'
unset NOTRECODE_TEST_DETACHED_LANES
fi

if want full; then
# A file size limit is a full disk to whoever writes: the write stops part-way, while a rename and an empty file still work.
hosts a=a; echo '// full' >t/one.test.ts; echo "trap '' XFSZ; ulimit -f 8" >"$T/env-a"; remote submit unit t/one.test.ts >/dev/null; rc=$?
check "half a queue script is never put in place, and the reason is said" '[ $rc != 0 ] && [ -d "$T/a/d" ] && [ -z "$(ls "$T/a/d" | grep "^host-")" ] && grep -q "could not be written there" "$T/err"'
rm "$T/env-a"; remote run unit t/one.test.ts >/dev/null; rc=$?; id=$(ls "$T/a/d/runs"); script=$(ls "$T"/a/d/host-*.sh); drained a
check "with room again the same command runs" '[ $rc = 0 ] && [ "$(ran one)" = 1 ]'
echo "trap '' XFSZ; ulimit -f 0" >"$T/env-a"; remote wait "$id" 5 >/dev/null; rc=$?; rm "$T/env-a"
check "a result is still collected from a full host" '[ $rc = 0 ]'
size=$(wc -c <"$script"); printf 'echo half\n' >"$script"; remote wait "$id" 5 >/dev/null; rc=$?
check "a script an earlier client cut off is replaced" '[ $rc = 0 ] && [ "$(wc -c <"$script")" = "$size" ]'
# The disk fills while the tests run: they passed, and the queue cannot write that down.
cat >"$T/env-a" <<'E'
env() { command env "$@"; local code=$?; trap '' XFSZ; ulimit -f 0; return $code; }; export -f env
E
echo '// full later' >t/one.test.ts; out=$(remote run unit t/one.test.ts); rc=$?; rm "$T/env-a"; drained a
check "a passed run whose result finds no room is no red: it says why there is no verdict" '[ $rc = 1 ] && echo "$out" | grep -q "No verdict from a: its disk was full" && echo "$out" | grep -q "^Incomplete: 1 files, 1 tests, 0 red" && ! echo "$out" | grep -q "^Red"'
remote run unit t/one.test.ts >/dev/null; rc=$?
check "it ran once for that, and the same command runs it again" '[ $rc = 0 ] && [ "$(ran one)" = 3 ]'
fi

if want limits; then
mkdir -p "$T"/a/fleet/scratch/{small,speed/big}; echo thread:one >"$T/a/fleet/scratch/speed/big/.owner"; dd if=/dev/zero of="$T/a/fleet/scratch/speed/big/data" bs=1048576 count=3 2>/dev/null
hosts a=a; export NOTRECODE_TEST_DETACHED_MIN_DISK_MB=999999999; echo '// disk' >t/one.test.ts; remote submit unit t/one.test.ts >/dev/null; rc=$?
check "no host with disk space left: refused with what to do" '[ $rc != 0 ] && grep -q "a: [0-9]* MB of disk free, and nothing starts under 999999999 MB" "$T/err"'
check "with the largest folders and their threads" 'grep -q " 3 MB  $T/a/fleet/scratch/speed/big  (thread:one)" "$T/err" && grep -q "/small  (owner not recorded)" "$T/err"'
hosts a=a,b=b; echo 'export NOTRECODE_TEST_DETACHED_MIN_DISK_MB=1' >"$T/env-b"; remote run unit t/one.test.ts >/dev/null; rc=$?; hosts a=a
check "a host with room takes the run, and the full one is named" '[ $rc = 0 ] && grep -q "a takes nothing new: its disk is nearly full" "$T/err"'
export NOTRECODE_TEST_DETACHED_MIN_DISK_MB=1; touch "$T/no-flock-a"; echo '// flock' >t/one.test.ts; remote submit unit t/one.test.ts >/dev/null; rc=$?; rm "$T/no-flock-a"
check "a host without flock is refused at submit, with what to install" '[ $rc != 0 ] && grep -q "has no flock.*install" "$T/err"'
export NOTRECODE_TEST_DETACHED_MAX_PACKS=1; remote submit unit t/two.test.ts >/dev/null; echo '// pack' >t/one.test.ts; remote run unit t/one.test.ts >/dev/null
for _ in $(seq 1 200); do grep -q repacked "$T/a/d/drain.log" 2>/dev/null && break; sleep 0.05; done
check "the packs become one when nothing runs, and ls says the size" 'grep -q "now 1 packs" "$T/a/d/drain.log" && remote ls | grep -q "MB in 1 packs"'
out=$(remote run unit t/one.test.ts t/two.test.ts); rc=$?
check "and the next run still finds its commits" '[ $rc = 0 ]'
fi

if want verbs; then
hosts a=a; : >"$T/ran"; echo '// verbs' >t/one.test.ts
out=$(remote unit t/one.test.ts t/two.test.ts --typecheck); rc=$?
check "the older verb runs on the queue, with the typecheck beside it" '[ $rc = 0 ] && [ "$(echo "$out" | grep -c "^Green")" = 2 ]'
out=$(remote run typecheck); rc=$?
check "a typecheck asked for by itself is the same run" '[ $rc = 0 ] && grep -q joining "$T/err" && echo "$out" | grep -q "^Green: 1 files"'
again=$(remote unit t/one.test.ts t/two.test.ts); rc=$?
check "and the same command again takes the answer it left" '[ $rc = 0 ] && [ "$(ran one.test)" = 1 ] && echo "$again" | grep -q "^Green: 2 files, 2 tests"'
touch type-error; out=$(remote unit t/one.test.ts --typecheck); rc=$?; rm type-error
check "green tests beside a red typecheck are red" '[ $rc = 1 ] && echo "$out" | grep -q "^Green: 1 files, 1 tests" && echo "$out" | grep -q "error TS1" && echo "$out" | grep -q "run typecheck --fresh"'
out=$(remote unit t/silent.test.ts --typecheck); rc=$?
check "and so is a file that never finished beside a green typecheck" '[ $rc = 1 ] && echo "$out" | grep -q "^Incomplete" && echo "$out" | grep -q "^Green: 1 files"'
hosts a=a,b=b; touch "$T/off-a" "$T/off-b"; echo '// nobody' >t/one.test.ts; remote unit t/one.test.ts >/dev/null; rc=$?
check "no host takes it: refused by default, with the way to run it here" '[ $rc != 0 ] && grep -q "workers tried: a, b" "$T/err" && grep -q -- "--allow-local" "$T/err" && [ "$(ran one.test)" = 2 ]'
mkdir -p node_modules/vitest && cp "$T/vitest.mjs" node_modules/vitest/; remote unit t/one.test.ts --allow-local >/dev/null; rc=$?
check "and runs here when that was asked for" '[ $rc = 0 ] && grep -q "running here instead" "$T/err" && [ "$(ran one.test)" = 3 ]'
fi
if want changed; then
# A new module: no record can say who loads it, so the selector answers "everything" and the run is narrowed.
hosts a=a; mkdir -p .jj node_modules/vitest && cp "$T/vitest.mjs" node_modules/vitest/; echo .jj >>.git/info/exclude; echo '// new' >t/new.test.ts; : >mod.ts
printf 'case "$*" in *root) echo "%s";; *diff*) printf "A t/new.test.ts\\nA mod.ts\\n";; esac\n' "$T/w" | fake_command "$T/bin" jj
out=$(remote unit --changed); rc=$?; id=$(echo "$out" | head -1); later=$(remote wait "$id" 20)
check "a change no record can answer for runs the new test alone, and the last line counts the rest, also for a later wait" '[ $rc = 0 ] && echo "$out" | grep -q "^Green (narrowed): 1 files" && echo "$out" | tail -1 | grep -q "^Narrowed: 1 unit files in this run, 5 left" && [ "$(echo "$later" | tail -1)" = "$(echo "$out" | tail -1)" ] && [ "$(ran new.test)" = 1 ]'
fi
if want preflight || want preflight-red || want preflight-small || want handover || want light-preflight || want light-handover; then
hosts a=a; mkdir -p node_modules/vitest && cp "$T/vitest.mjs" node_modules/vitest/; mkdir -p .jj plugins/integration-queue/src tooling/preflight; echo .jj >>.git/info/exclude; : >.node-version
printf 'case "$*" in *root) echo "%s";; *diff*) printf "A t/new.test.ts\\nA mod.ts\\n";; *main@origin*) git rev-parse refs/remotes/origin/main;; *) git rev-parse HEAD;; esac\n' "$T/w" | fake_command "$T/bin" jj
# The static checks: red when the tree holds both the line and what main got since, two changes that only break together.
cat >tooling/preflight/main.ts <<'E'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
fs.appendFileSync(`${process.env.STUB}/static`, `${process.argv.slice(2).join(' ')}\n`)
const red = fs.existsSync('mod.ts') && fs.existsSync('main-only')
if (fs.existsSync(`${process.env.STUB}/move-main`)) execFileSync('git', ['-C', `${process.env.STUB}/w`, 'update-ref', 'refs/remotes/origin/main', 'HEAD'])
console.error(red ? '== typecheck (exit 1)\nerror TS2\nred typecheck 1.0 s' : 'ok  typecheck 1.0 s\nfix fmt 1.0 s')
process.exit(red ? 1 : 0)
E
# The small check: red on the same two changes, and it reads the line against main.
cat >tooling/preflight/quick.ts <<'E'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
const args = process.argv.slice(2)
const changed = execFileSync('git', ['diff', '--name-only', args[args.indexOf('--base') + 1], 'HEAD']).toString().trim().split('\n').join(',')
fs.appendFileSync(`${process.env.STUB}/small`, `${args.join(' ')} ${changed}\n`)
const red = fs.existsSync('mod.ts') && fs.existsSync('main-only')
console.error(red ? 'red: tests: t/new.test.ts > breaks' : 'preflight: green')
process.exit(red ? 1 : 0)
E
cat >plugins/integration-queue/src/landing-preflight-main.ts <<'E'
import fs from 'node:fs'
const of = name => process.argv[process.argv.indexOf(name) + 1]
fs.writeFileSync(`${process.env.STUB}/stamp-${of('--tree')}`, of('--steps'))
console.log(`${of('--root')}/stamp`)
E
git add -A && git commit -qm tools && git update-ref refs/remotes/origin/main HEAD
echo '// new' >t/new.test.ts; : >mod.ts; git add -A && git commit -qm line; line=$(git rev-parse HEAD)
stamps() { ls "$T" | grep -c '^stamp-'; }
statics() { wc -l <"$T/static" | tr -d ' '; }
fi
if want preflight; then
out=$(remote preflight --full); rc=$?
check "green: tests and static checks ran, each step is named, and the stamp names the line's tree" '[ $rc = 0 ] && [ "$(ran new.test)" = 1 ] && grep -q "^--at-once [1-9]" "$T/static" && echo "$out" | grep -q "^fix fmt" && [ "$(cat "$T/stamp-$(git rev-parse "HEAD^{tree}")")" = unit,preflight ] && [ "$(readlink "$T/a/d/lanes/1/link")" = t/one.test.ts ]'
tested=$(git rev-parse --short=12 refs/remotes/origin/main); touch "$T/move-main"; remote preflight --full >/dev/null; rc=$?; once=$(statics); before=$(stamps); remote preflight --full --fresh >/dev/null; again=$?; rm "$T/move-main"
check "the same command again takes the answers, and --fresh runs both again" '[ $rc = 0 ] && [ $once = 1 ] && [ "$(statics)" = 2 ] && [ "$(ran new.test)" = 2 ]'
check "green, but main moved while it ran: exit 0, no stamp, and the last line says green, on which main, and not to run it again" '[ $again = 0 ] && tail -1 "$T/err" | grep -q "green on line .* merged onto main@origin $tested.*No stamp.*moved to $(git rev-parse --short=12 refs/remotes/origin/main).*No need to run it again" && [ "$(stamps)" = "$before" ]'
line=$(git rev-parse HEAD); git checkout -q --detach HEAD~1 && echo '// theirs' >t/new.test.ts && git add -A && git commit -qm theirs && git update-ref refs/remotes/origin/main HEAD && git checkout -q "$line"
count=$(statics); remote preflight --full >/dev/null; rc=$?
check "a line that conflicts with main stops before anything is sent, with the files and the next command" '[ $rc != 0 ] && grep -q "conflicts with main@origin .* in: t/new.test.ts$" "$T/err" && grep -q "jj rebase" "$T/err" && [ "$(statics)" = "$count" ]'
fi
if want preflight-red; then
git checkout -q --detach refs/remotes/origin/main && : >main-only && git add -A && git commit -qm main && git update-ref refs/remotes/origin/main HEAD && git checkout -q "$line"
before=$(stamps); out=$(remote preflight --full); rc=$?
check "green alone but red on today's main: red, the step's errors and both commits shown, no stamp" 'grep -q "no stamp for line $(git rev-parse --short=12 HEAD) merged onto main@origin $(git rev-parse --short=12 refs/remotes/origin/main)" "$T/err" && [ $rc = 1 ] && [ ! -e main-only ] && echo "$out" | grep -q "error TS2" && echo "$out" | grep -q "test:remote -- preflight --full --fresh" && grep -q "no stamp" "$T/err" && [ "$(stamps)" = "$before" ]'
git update-ref refs/remotes/origin/main HEAD~1; echo '// RED' >t/new.test.ts; git add -A && git commit -qm red
out=$(remote preflight --full); rc=$?
check "a red test beside green static checks leaves no stamp" '[ $rc = 1 ] && echo "$out" | grep -q "✗ t/new.test.ts > is red" && echo "$out" | grep -q "^Green: 1 files, 0 tests" && [ "$(stamps)" = "$before" ]'
touch "$T/off-a"; count=$(statics); echo '// off' >t/new.test.ts; git add -A && git commit -qm off; remote preflight --full --fresh >/dev/null; rc=$?; rm "$T/off-a"
check "no host answers: refused, and it never runs here" '[ $rc != 0 ] && grep -q "never runs on this machine" "$T/err" && [ "$(statics)" = "$count" ] && [ "$(stamps)" = "$before" ]'
fi
if want preflight-small; then
small() { wc -l <"$T/small" | tr -d ' '; }
out=$(remote preflight); rc=$?
check "the small check is one run on the line merged onto main, reads what the line changed, and stamps itself as small" '[ $rc = 0 ] && [ "$(small)" = 1 ] && grep -q "^--small --base HEAD^ --concurrency [1-9] mod.ts,t/new.test.ts$" "$T/small" && [ ! -e "$T/static" ] && [ ! -e "$T/ran" ] && [ "$(cat "$T/stamp-$(git rev-parse "HEAD^{tree}")")" = precheck ]'
rm "$T"/stamp-*
git checkout -q --detach refs/remotes/origin/main && : >main-only && git add -A && git commit -qm main && main=$(git rev-parse HEAD) && git checkout -q "$line"
git update-ref refs/remotes/origin/main "$main"; out=$(remote preflight); rc=$?
check "red: its errors and the command that repeats it, and no stamp" '[ $rc = 1 ] && echo "$out" | grep -q "t/new.test.ts > breaks" && echo "$out" | grep -q "test:remote -- preflight --fresh" && [ "$(stamps)" = 0 ]'
git update-ref refs/remotes/origin/main "$main~1"
# Nothing serves the queue yet, so each of these commands waits. The first one's line is edited and asked again meanwhile.
ask() { NOTRECODE_TEST_DETACHED_LAUNCHER=: node "$HERE/tooling/test-remote/main.ts" preflight "$@" >"$T/$name.out" 2>"$T/$name.err"; }
sent_by() { for _ in $(seq 1 400); do grep -qE '^[0-9a-f]{16}$' "$T/$1.out" 2>/dev/null && break; sleep 0.05; done; grep -m1 -E '^[0-9a-f]{16}$' "$T/$1.out"; }
echo '// v2' >t/new.test.ts; git commit -qam v2; name=older; ask --full & older=$!; first=$(sent_by older)
for _ in $(seq 1 400); do grep -q "this waits until it ends" "$T/older.err" && break; sleep 0.05; done; full=$(grep -cE '^[0-9a-f]{16}$' "$T/older.out")
echo '// v3' >t/new.test.ts; git commit -qam v3; name=newer; ask & newer=$!; second=$(sent_by newer)
wait $older; rc=$?; waiting=$(cat "$T"/a/d/runs/*/state | grep -c waiting)
check "a new preflight of a workspace takes the place of every run of its older one, small or full" '[ $full = 2 ] && [ $rc = 2 ] && grep -q "$first never ran: it was replaced by $second" "$T/older.err" && [ $waiting = 1 ] && [ "$(state "$second")" = waiting ]'
serve; wait $newer; rc=$?
check "and the new one runs, answers and stamps" '[ $rc = 0 ] && [ "$(stamps)" = 1 ] && [ ! -e "$T/static" ]'
name=full; echo '// v4' >t/new.test.ts; git commit -qam v4; ask --full & full=$!; sent_by full >/dev/null
for _ in $(seq 1 400); do grep -q "this waits until it ends" "$T/full.err" && break; sleep 0.05; done; waiting=$(cat "$T"/a/d/runs/*/state | grep -c waiting); serve; wait $full; rc=$?
check "the runs of one full preflight never replace each other" '[ $waiting = 2 ] && [ $rc = 0 ]'
fi
if want handover; then
# The one check before a handover: red on the same two changes as the small check.
sed 's#/small`#/handed`#; s#^console.error(red.*#console.error(red ? "red: tree mod.ts" : "handover: green")#' tooling/preflight/quick.ts >tooling/preflight/handover.ts
git add -A && git commit -qm handover-tool && git update-ref refs/remotes/origin/main HEAD && echo '// handed' >mod.ts && git add -A && git commit -qm line; line=$(git rev-parse HEAD); before=$(stamps)
handed() { wc -l <"$T/handed" | tr -d ' '; }
out=$(remote handover); rc=$?
check "the handover check is one run on the line merged onto main, reads what the line changed, and leaves no stamp" '[ $rc = 0 ] && [ "$(handed)" = 1 ] && grep -q "^--lane --base HEAD^ --concurrency [1-9] mod.ts$" "$T/handed" && echo "$out" | grep -q "handover: green" && grep -q "name the run id" "$T/err" && [ "$(stamps)" = "$before" ]'
remote handover >/dev/null; once=$(handed); remote handover --fresh >/dev/null
check "the same command again takes the answer, and --fresh repeats it" '[ $once = 1 ] && [ "$(handed)" = 2 ]'
git checkout -q --detach refs/remotes/origin/main && : >main-only && git add -A && git commit -qm main && git update-ref refs/remotes/origin/main HEAD && git checkout -q "$line"
out=$(remote handover); rc=$?
check "red: its lines and the exit code" '[ $rc = 1 ] && echo "$out" | grep -q "red: tree mod.ts" && grep -q "not green on line" "$T/err"'
touch "$T/off-a"; count=$(handed); remote handover --fresh >/dev/null; rc=$?; rm "$T/off-a"
check "no host answers: refused, and it never runs here" '[ $rc != 0 ] && grep -q "never runs on this machine" "$T/err" && [ "$(handed)" = "$count" ]'
fi
if want one-tree; then
hosts a=a,b=b
of() { local owner=$1; shift; NOTRECODE_TEST_DETACHED_OWNER=$owner queue "$@"; }
runs() { ls -d "$T"/[ab]/d/runs/*/ 2>/dev/null | wc -l | tr -d ' '; }
echo '// tree' >t/one.test.ts; whole=$(of p unit t/one.test.ts t/two.test.ts); part=$(of q unit t/two.test.ts); rc=$?
check "files that a waiting run of the same tree holds are not sent again, on any host" '[ $rc = 0 ] && [ "$part" = "$whole" ] && [ "$(runs)" = 1 ] && grep -q "joining that run" "$T/err"'
more=$(of q unit t/two.test.ts t/three.test.ts)
check "a file it does not hold makes another run" '[ "$more" != "$whole" ] && [ "$(runs)" = 2 ]'
echo '// other tree' >t/one.test.ts; other=$(of q unit t/two.test.ts)
check "and so does another tree" '[ "$other" != "$whole" ] && [ "$(runs)" = 3 ]'
echo '// at once' >t/one.test.ts; before=$(runs)
for n in 1 2 3; do NOTRECODE_TEST_DETACHED_OWNER=at-once-$n NOTRECODE_TEST_DETACHED_LAUNCHER=: node "$HERE/tooling/test-remote/main.ts" submit unit t/one.test.ts >"$T/at-once-$n" 2>&1 & all="${all:-} $!"; done; wait $all
check "three commands that ask at the same moment send it once" '[ "$(runs)" = $((before + 1)) ] && [ "$(cat "$T"/at-once-* | grep -cE "^[0-9a-f]{16}$")" = 3 ]'
fi
if want record; then
# Two system tests: one records an image, a new file and a shared text file, the other nothing.
hosts a=a,b=b; : >"$T/ran"; mkdir -p shots; printf 'old\0image' >shots/one.png; printf 'budget 1\n' >shots/budget.txt
echo '// RECORD' >t/look.system.test.ts; echo '// plain' >t/plain.system.test.ts; git add -A && git commit -qm shots && git update-ref refs/remotes/origin/main HEAD
out=$(remote system t/look.system.test.ts look.system plain.system); rc=$?
check "system files run on the queue, once each, and rewrite nothing here without the switch" '[ $rc = 0 ] && echo "$out" | grep -q "^Green: 2 files, 2 tests" && [ "$(ran look.system)" = 1 ] && [ -z "$(git status --porcelain)" ]'
# Recorded times that make two hosts worth it, as in the part `hosts`.
for h in a b; do mkdir -p "$T/$h/d"; printf 't/look.system.test.ts\t60000\nt/plain.system.test.ts\t60000\n' >>"$T/$h/d/durations.tsv"; echo 0 >"$T/$h/d/idle"; done
export NOTRECODE_SCREENSHOTS=1
out=$(remote system look.system plain.system); rc=$?
check "a recording run is another run, on one host, and its files come back byte for byte" '[ $rc = 0 ] && [ "$(ran look.system)" = 2 ] && [ "$(grep -c "done in about [0-9]*s, waiting included" "$T/err")" = 1 ] && grep -q "3 recorded files brought back" "$T/err" && printf "new\0image\377" | cmp -s - shots/one.png && [ "$(cat shots/added.txt)" = added ]'
git checkout -q -- . && rm shots/added.txt; id=$(remote submit system look.system plain.system); remote wait "$id" 20 >/dev/null; first=$?; remote wait "$id" 20 >/dev/null; rc=$?
check "a later wait brings them back too, and a second one changes nothing" '[ $first = 0 ] && [ $rc = 0 ] && [ "$(ran look.system)" = 2 ] && [ "$(cat shots/budget.txt)" = "budget 2" ] && ! grep -q "brought back" "$T/err"'
git checkout -q -- . && rm shots/added.txt; echo mine >shots/budget.txt; remote wait "$id" 20 >/dev/null; rc=$?
check "a file edited since is not overwritten: nothing is written, the patch is kept, and the exit code says so" '[ $rc = 1 ] && [ "$(cat shots/budget.txt)" = mine ] && [ ! -e shots/added.txt ] && ls .tmp/test-remote/recorded-"$id"-*.patch >/dev/null && grep -q "do not fit" "$T/err"'
unset NOTRECODE_SCREENSHOTS; git checkout -q -- .
remote system plain.system --shards 2 >/dev/null; rc=$?
check "the shard options are refused, with the command that works" '[ $rc != 0 ] && grep -q "test:remote -- system <test files>" "$T/err"'
fi
if want nightly; then
# The checkout of main the queue host keeps: every system file of its commit, whatever else its folder holds.
hosts a=a,b=b; : >"$T/ran"; echo '// plain' >t/good.system.test.ts; echo '// RED' >t/bad.system.test.ts; echo '// SILENT' >t/mute.system.test.ts
git add -A && git commit -qm nightly; echo '// RED' >t/untracked.system.test.ts
said() { node -e 'const r = JSON.parse(require("fs").readFileSync(process.argv[1])); console.log(r.results.map(f => `${f.file}=${f.state}`).sort().join(" "), r.results.flatMap(f => f.reds).join(), r.runs.flat().join())' "$T/report.json"; }
out=$(remote system --nightly-main --report "$T/report.json"); rc=$?
check "every system file of the commit runs, and one that says nothing stays to do, never passed" '[ $rc = 1 ] && [ "$(said)" = "t/bad.system.test.ts=failed t/good.system.test.ts=passed t/bad.system.test.ts > is red t/mute.system.test.ts" ] && echo "$out" | grep -q "3 system files: 1 passed, 1 red, 0 need splitting, 1 not finished" && [ "$(ran untracked)" = 0 ]'
touch "$T/speak"; out=$(remote system --nightly-main --report "$T/report.json"); rc=$?
check "the same command goes on with that file alone" '[ $rc = 1 ] && [ "$(ran good.system)" = 1 ] && [ "$(ran bad.system)" = 1 ] && [ "$(ran mute.system)" = 2 ] && echo "$out" | grep -q "2 passed, 1 red, 0 need splitting, 0 not finished"'
echo '// plain now' >t/bad.system.test.ts; git add t/bad.system.test.ts && git commit -qm fixed; remote system --nightly-main --report "$T/report.json" >/dev/null; rc=$?
check "the next commit starts over, and exits 0 once every file passed" '[ $rc = 0 ] && [ "$(ran good.system)" = 2 ] && [ "$(said | cut -d" " -f1-3)" = "t/bad.system.test.ts=passed t/good.system.test.ts=passed t/mute.system.test.ts=passed" ]'
fi
if want vanishes; then
# The client takes its run back after the queue has chosen it and before the queue reads it: `df` is asked in between.
hosts a=a; gone=$(queue unit t/one.test.ts); next=$(queue unit t/two.test.ts)
df() { [[ "${FUNCNAME[*]}" != *" disk_mb drain "* || -e $STUB/went ]] || { : >"$STUB/went"; rm -r "$VANISHES"; }; command df "$@"; }; export -f df
export VANISHES=$T/a/d/runs/$gone; serve 2>"$T/err"; unset -f df
check "a run that is taken back while the queue looks at it does not end the queue" '[ -e "$T/went" ] && [ ! -d "$VANISHES" ] && [ "$(state "$next")" = done ] && ! grep -q "error" "$T/err"'
fi

# The stub of the next part: its queue has a run that waits for a gate, and then it stands still until it is killed.
if want stands; then
hosts a=a; gate_starts; remote submit unit t/one.test.ts >/dev/null; mkfifo "$T/never"; echo "$T"; read -r _ <>"$T/never"
fi

if want killed; then
mkfifo "$T/says"; bash "$0" stands >"$T/says" & stub=$!; read -r left <"$T/says"
for _ in $(seq 1 100); do pgrep -f "bash $left/a/d/host-[^ ]* drain$" >/dev/null && break; sleep 0.1; done
check "a stub with a waiting run has a queue" 'pgrep -f "bash $left/a/d/host-[^ ]* drain$" >/dev/null'
kill -9 $stub; wait $stub 2>/dev/null
for _ in $(seq 1 100); do [ -d "$left" ] || break; sleep 0.1; done
check "a stub that is killed leaves no process and no folder" '[ -n "$left" ] && [ ! -d "$left" ] && ! pgrep -f "$left/" >/dev/null'
[ -z "$left" ] || pkill -9 -f "$left/"
fi
if want orphans; then
# The tests of a run name no folder in their command line, only `node node_modules/vitest/…`.
mkfifo "$T/says"; bash "$0" holds >"$T/says" & stub=$!; read -r left holding <"$T/says"; kill -0 "$holding"; held=$?
kill -9 $stub; wait $stub 2>/dev/null
for _ in $(seq 1 100); do kill -0 "$holding" 2>/dev/null || break; sleep 0.1; done
check "a stub that is killed leaves no tests of a run that had started" '[ $held = 0 ] && ! kill -0 "$holding" 2>/dev/null'
kill -9 "$holding" 2>/dev/null
fi
if want beside; then
mkdir "$T/in" "$T/in/deep" "$T/in-next" "$T/checkout"; cp "$ENDS" "$T/checkout/ends.sh"
for at in in/deep in-next . checkout; do cd "$T/$at" || exit 1; sleep 300 & at_pids="${at_pids:-} $!"; done; cd "$HERE" || exit 1
read -r inside next above checkout <<<"$at_pids"
bash "$ENDS" "$T/in"
check "only what works in the folder ends, not what works next to it or above it" '[ ! -d "$T/in" ] && ! kill -0 $inside 2>/dev/null && kill -0 $next && kill -0 $above'
(cd "$T/checkout" && bash ends.sh "$T/checkout") 2>"$T/refusal"; rc=$?
check "a folder that holds the script is refused and stays whole" '[ $rc = 2 ] && [ -f "$T/checkout/ends.sh" ] && kill -0 $checkout && grep -q "nothing ended" "$T/refusal"'
fi
if want holds; then
hosts a=a; remote submit unit t/hold.test.ts >/dev/null; until_file "$T/holding"; until [ -s "$T/holding" ]; do sleep 0.05; done
mkfifo "$T/never"; echo "$T $(cat "$T/holding")"; read -r _ <>"$T/never"
fi

# The same preflight, handed to hold.pl while its run goes on: a green one comes back and writes its stamp, a red one writes none.
if want light-preflight; then
echo '// HOLD ended' >t/new.test.ts; git add -A && git commit -qm hold-green
node "$HERE/tooling/test-remote/main.ts" preflight --full >"$T/pf" 2>"$T/err" & pf=$!
now_is $pf 'hold[.]pl'; handed=$?; touch "$T/go"; wait $pf; rc=$?; rm "$T/go"
check "a green preflight is hold.pl while it runs, and comes back to write its stamp" '[ $handed = 0 ] && [ $rc = 0 ] && [ "$(cat "$T/stamp-$(git rev-parse "HEAD^{tree}")")" = unit,preflight ] && grep -q "^\[preflight\] green: stamped" "$T/err"'
echo '// HOLD TALKS RED' >t/new.test.ts; git add -A && git commit -qm hold-red; before=$(stamps)
node "$HERE/tooling/test-remote/main.ts" preflight --full >"$T/pfr" 2>"$T/err" & pf=$!
now_is $pf 'hold[.]pl'; handed=$?; touch "$T/go"; wait $pf; rc=$?; rm "$T/go"
check "a red preflight that came back writes no stamp, and says how to repeat it" '[ $handed = 0 ] && [ $rc = 1 ] && [ "$(stamps)" = "$before" ] && grep -q "^\[preflight\] no stamp" "$T/err"'
fi
if want light-handover; then
{ printf '%s\n' "const gate = await import('node:fs'); while (!gate.existsSync(process.env.STUB + '/go')) await new Promise(r => setTimeout(r, 50))"; sed 's#/small`#/handed`#; s#^console.error(red.*#console.error(red ? "red: tree mod.ts" : "handover: green")#' tooling/preflight/quick.ts; } >tooling/preflight/handover.ts
git add -A && git commit -qm handover-held && git update-ref refs/remotes/origin/main HEAD && echo '// handed' >mod.ts && git add -A && git commit -qm line
node "$HERE/tooling/test-remote/main.ts" handover >"$T/ho" 2>"$T/err" & ho=$!
now_is $ho 'hold[.]pl'; handed=$?; touch "$T/go"; wait $ho; rc=$?; rm "$T/go"
check "a handover is hold.pl while its check runs, and comes back with its final line" '[ $handed = 0 ] && [ $rc = 0 ] && grep -q "^\[handover\] green on line" "$T/err" && grep -q "name the run id" "$T/err"'
fi
echo "pass=$pass fail=$fail"; [ "$fail" = 0 ]
