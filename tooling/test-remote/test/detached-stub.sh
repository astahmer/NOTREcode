#!/usr/bin/env bash
# detached-stub.sh <part>: the real client and the real host.sh over a fake `ssh` that runs the command on this machine
# with a home per host, and a fake `pnpm` whose install writes a small vitest. That vitest reads the test files it is given:
# RED fails, HOLD waits for a file, SILENT ends green without a word about the file. Every wait is for a signal with a
# bound; the bound is only reached when a case fails. The parts share nothing and each is a few seconds long. `remote` asks the
# client in the process of the test that runs this part (stub-part.ts); `client` is a process of its own (main.ts), for a
# claim about that process. The parts `stop` and `held` are such claims and belong to detached.system.test.ts.
set -u
PART=${1:-}
: "${DETACHED_SERVED:?run it with: pnpm exec vitest run tooling/test-remote/test/detached.test.ts -t \"<part>:\"}"
want() { [ "$PART" = "$1" ]; }
HERE=$(cd "$(dirname "$0")/../../.." && pwd)
T=$(cd "$(mktemp -d)" && pwd -P) || exit 1
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; [ ! -s "$T/err" ] || sed 's/^/     said: /' "$T/err"; fail=$((fail + 1)); fi; }
until_file() { for _ in $(seq 1 200); do [ -e "$1" ] && return 0; sleep 0.05; done; return 1; }
# The process that serves a host's queue has ended: the next submit starts one with its own switches.
drained() { for _ in $(seq 1 100); do [ -d "$T/$1/d" ] || break; (exec 9>"$T/$1/d/drain.lock"; flock -n 9) && break; sleep 0.1; done; }
finish() {
  touch "$T/go"; [ -z "${gate:-}" ] || kill "$gate"
  drained a; drained b
  rm -rf "$T"
}
trap finish EXIT
# This test may itself run inside a detached run, whose switches would reach the queue under test.
unset ${!NOTRECODE_TEST_DETACHED_@}
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t STUB=$T NOTRECODE_HOME=$T/none XDG_CACHE_HOME=$T/cache
mkdir -p "$T/bin" "$T/answers" "$T/w/t" "$T/w/tooling/test-remote"
cat >"$T/bin/ssh" <<'E'
#!/usr/bin/env bash
while [ "$1" != -- ]; do case $1 in ConnectTimeout=*) limit=$1;; esac; shift; done
[ -e "$STUB/off-$2" ] && { echo "$2 $limit" >>"$STUB/refused"; echo "ssh: connect to host $2 port 22: Operation timed out" >&2; exit 255; }
# Every system folder of a Linux host has a flock, so the host without one is told so by the shell itself.
if [ -e "$STUB/no-flock-$2" ]; then command() { [ "$*" = "-v flock" ] && return 1; builtin command "$@"; }; export -f command; fi
# One host's own switches, where the two must differ.
[ -e "$STUB/env-$2" ] && . "$STUB/env-$2"
export HOME=$STUB/$2; unset XDG_CACHE_HOME; exec bash -c "$3"
E
cat >"$T/vitest.mjs" <<'E'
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
  if (text.includes('HOLD')) while (!fs.existsSync(`${process.env.STUB}/go`)) await new Promise(done => setTimeout(done, 20))
  if (text.includes('SILENT') && !fs.existsSync(`${process.env.STUB}/speak`)) continue
  if (text.includes('RECORD') && process.env.NOTRECODE_SCREENSHOTS === '1') {
    fs.writeFileSync('shots/one.png', Buffer.from([...Buffer.from('new\0image'), 255]))
    fs.writeFileSync('shots/added.txt', 'added\n')
    fs.writeFileSync('shots/budget.txt', 'budget 2\n')
  }
  if (red) rc = 1
  console.log(`\n@@notre-file ${JSON.stringify({ file, state: red ? 'failed' : 'passed', at, ms: 5, passed: red ? 0 : 1, failed: red ? 1 : 0, skipped: 0, reds: red ? ['is red'] : [], slow: text.includes('LATE') ? 1 : 0 })}`)
}
process.exit(rc)
E
for h in a b; do
  mkdir -p "$T/$h/.nix-profile/bin"
  printf '#!/usr/bin/env bash\necho "$*" >>"%s/installs"\nmkdir -p node_modules/vitest && cp "%s/vitest.mjs" node_modules/vitest/\nmkdir -p node_modules/.pnpm && cp pnpm-lock.yaml node_modules/.pnpm/lock.yaml\n' "$T" "$T" >"$T/$h/.nix-profile/bin/pnpm"
  printf '#!/usr/bin/env bash\necho "$*" >>"%s/awake"\nwhile case $1 in -*) [ "$1" != -- ];; *) false;; esac; do shift; done\n[ "$1" = -- ] && shift\nexec "$@"\n' "$T" >"$T/$h/.nix-profile/bin/systemd-inhibit"
  ln -s "$(command -v node)" "$T/$h/.nix-profile/bin/node"
  command -v flock >/dev/null && ln -s "$(command -v flock)" "$T/$h/.nix-profile/bin/flock"
done
chmod +x "$T/bin/ssh" "$T"/[ab]/.nix-profile/bin/{pnpm,systemd-inhibit}
cd "$T/w" || exit 1
printf 'node_modules\n.notrecode/\n.tmp/\n' >.gitignore; echo '{}' >package.json; : >pnpm-lock.yaml
for f in one two three; do echo "// $f" >"t/$f.test.ts"; done; echo '// HOLD' >t/hold.test.ts; echo '// SILENT' >t/silent.test.ts; ln -s t/one.test.ts link
mkdir -p tooling/typecheck; echo "import fs from 'node:fs'; console.log('error TS1'); process.exit(fs.existsSync('type-error') ? 1 : 0)" >tooling/typecheck/main.ts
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
echo '// HOLD cap' >t/hold.test.ts; out=$(NOTRECODE_TEST_DETACHED_CAP_SECONDS=1 remote run unit t/hold.test.ts); rc=$?
touch "$T/go"; again=$(remote run unit t/hold.test.ts); after=$?; rm "$T/go"
check "a run cut at its time limit is replaced, not joined" '[ $rc = 1 ] && [ $after = 0 ] && echo "$again" | grep -q "^Green"'
fi

if want held; then
hosts a=a
NOTRECODE_TEST_DETACHED_WAIT_SECONDS=0 client unit t/hold.test.ts >"$T/held" & held=$!
for _ in $(seq 1 200); do [ "$(grep -c "Still running" "$T/err")" -ge 2 ] && break; sleep 0.05; done
kill -0 $held; alive=$?; touch "$T/go"; wait $held; rc=$?; rm "$T/go"
check "it holds through every wait that ends first, and answers once" '[ $alive = 0 ] && [ $rc = 0 ] && grep -q "^Green: 1 files" "$T/held"'
fi

# The stand-in gate lives until a line reaches its pipe.
gate_starts() { mkfifo "$T/gate-ends"; (read -r _ <>"$T/gate-ends") & gate=$!; mkdir -p "$T/gate" "$T/a/d"; echo $gate >"$T/gate/pid"; echo 100 >"$T/a/d/idle"; }
gate_ends() { echo >"$T/gate-ends"; wait $gate; gate=; rm -r "$T/gate" "$T/gate-ends"; }
if want gate; then
hosts a=a; gate_starts
id=$(remote submit unit t/one.test.ts); remote wait "$id" 1 >/dev/null; rc=$?; cp "$T/err" "$T/said-wait"
check "beside a landing gate that is not in its slice nothing starts, and the wait says why it stays" '[ $rc = 75 ] && [ ! -e "$T/a/d/runs/$id/pid" ] && grep -q "waits for a landing gate there.*the only host it may use" "$T/said-wait"'
other=$(remote submit unit t/two.test.ts)
# The gate ends while two runs wait, and the next one is there before the queue looks again: one run starts, not both.
echo '// HOLD owed' >t/hold.test.ts; mkfifo "$T/gate-ends-2"; (read -r _ <>"$T/gate-ends-2") & next=$!
echo $next >"$T/gate/pid"; echo >"$T/gate-ends"; wait $gate; gate=$next; mv "$T/gate-ends-2" "$T/gate-ends"
remote wait "$id" 20 >/dev/null; rc=$?; remote wait "$other" 1 >/dev/null; held=$?
echo "the first wait ended $rc, the second $held; runs with a process: $(cd "$T/a/d/runs" && ls -d */pid | tr '\n' ' ')"
check "after a gate one waiting run starts, also when the next gate is already there, and only one" '[ $rc = 0 ] && [ $held = 75 ] && [ ! -e "$T/a/d/runs/$other/pid" ]'
check "and the run says that a gate was there" 'grep -q "free-mb [0-9]* gate$" "$T/a/d/runs/$id/measured" && [ -e "$T/a/d/runs/$id/gate" ]'
mv "$T/gate" "$T/was-gate"; remote wait "$other" 20 >/dev/null; rc=$?
check "and the other one when no gate is left" '[ $rc = 0 ]'
drained a; free=$(remote ls); mkdir "$T/shards"; : >"$T/shards/$gate"; busy=$(remote ls); mv "$T/was-gate" "$T/gate"; gate_ends
check "a shard of a gate on another host counts as a gate, and a dead one's file does not" '! echo "$free" | grep -q "gate runs here" && echo "$busy" | grep -q "gate runs here" && ! remote ls | grep -q "gate runs here"'
fi

if want fenced; then
# A stand-in systemd: it notes each move in a /proc of the test's own, where the host script looks.
hosts a=a; mkdir -p "$T/proc/self"
cat >"$T/bin/busctl" <<'E'
#!/usr/bin/env bash
all="$*"; set -- ${all#*PIDs au 1 }
mkdir -p "$STUB/proc/$1"; echo "0::/none/$4/x.scope" >"$STUB/proc/$1/cgroup"; echo "$all" >>"$STUB/moves"
E
printf '#!/usr/bin/env bash\necho "$*" >>"$STUB/weights"\n' >"$T/bin/systemctl"; chmod +x "$T/bin/busctl" "$T/bin/systemctl"
# The host script puts the system's folders before the test's.
for tool in busctl systemctl; do ln -s "$T/bin/$tool" "$T/a/.nix-profile/bin/$tool"; done
export NOTRECODE_TEST_DETACHED_SLICE=fj.slice NOTRECODE_TEST_DETACHED_PROC=$T/proc NOTRECODE_TEST_DETACHED_BESIDE_MB=7 NOTRECODE_TEST_DETACHED_GATE_GROWS_MB=1
gate_starts; mkdir -p "$T/proc/$gate"; echo '0::/none/gate.slice/x.scope' >"$T/proc/$gate/cgroup"; echo '// HOLD fenced' >t/hold.test.ts
id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"; other=$(remote submit unit t/three.test.ts); remote wait "$other" 1 >/dev/null; rc=$?
check "beside a gate in its slice one run starts, and a second one waits" '[ $rc = 75 ] && [ "$(state "$id")" = running ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 1 ] && [ ! -e "$T/a/d/runs/$other/pid" ]'
touch "$T/go"; remote wait "$id" 20 >/dev/null; rc=$?; remote wait "$other" 20 >/dev/null; rm "$T/go"
check "it runs in the slice of the idle weight, its tests under the memory limit without swap" '[ $rc = 0 ] && grep -q "Slice s fj.slice" "$T/moves" && grep -q "MemoryMax t 7340032 MemorySwapMax t 0" "$T/moves" && grep -q "fj.slice CPUWeight=idle" "$T/weights"'
drained a; echo '// low' >t/three.test.ts; id=$(NOTRECODE_TEST_DETACHED_BESIDE_MB=99999999 remote submit unit t/three.test.ts); remote wait "$id" 1 >/dev/null; rc=$?
check "and none when its limit and room for the gate are not free" '[ $rc = 75 ] && [ ! -e "$T/a/d/runs/$id/pid" ]'
remote stop "$id" >/dev/null; drained a; gate_ends; : >"$T/moves"
id=$(remote submit unit t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "without a gate a run has the idle weight and no memory limit" '[ $rc = 0 ] && grep -q "Slice s fj.slice" "$T/moves" && ! grep -q MemoryMax "$T/moves"'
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
echo $(( ($(date +%s) - 700) * 1000 )) >"$T/a/d/runs/$id/order"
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
if want modules; then
# Each run is told where Vitest keeps what it compiled; the fake one writes a file there. The other parts have an empty lockfile.
hosts a=a; lane=$T/a/d/lanes/1; kept=$lane/node_modules/.notrecode-module-cache; lock=$lane/node_modules/.pnpm/lock.yaml
with() { echo "$1" >pnpm-lock.yaml; remote run unit --fresh t/one.test.ts >/dev/null; rc=$?; drained a; compiled=$(tail -1 "$T/compiled"); }
# Which folder a lane gets, asked of host.sh itself up to its verbs: a run for each lockfile would say the same 2 s later.
here=$(dirname "$0")/..; { cat "$here/disk.sh"; sed '/^verb=/,$d' "$here/host.sh"; } >"$T/functions.sh"
folder() { echo "$1" >"$lock"; HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d NOTRECODE_TEST_DETACHED_SPARE_DISK_MB=${SPARE:-1} bash -c '. "$1"; other=$3; [ -z "$other" ] || node() { echo "$other"; }; module_cache "$2"' _ "$T/functions.sh" "$lane" "${NODE:-}"; }
remote unit t/one.test.ts >/dev/null; rc=$?; drained a
check "no installed lockfile to go by: Vitest gets the arguments it always got" '[ $rc = 0 ] && [ "$(cat "$T/compiled")" = - ] && [ ! -e "$kept" ]'
with first; first=$compiled; second=$(folder second)
check "a lockfile finds its folder again after another one ran in the lane" '[ $rc = 0 ] && [ "$(folder first)" = "$first" ] && [ "$second" != "$first" ] && [ "$(dirname "$first")" = "$kept" ] && [ "$(dirname "$second")" = "$kept" ] && [ -e "$first/module" ]'
other=$(NODE='v0.0.0 other' folder first)
check "another Node has a folder of its own" '[ -d "$other" ] && [ "$other" != "$first" ]'
mkdir "$T/outside" "$kept/mine"; : >"$T/outside/file"; link=$kept/lock-$(printf '0%.0s' $(seq 40)); ln -s "$T/outside" "$link"; touch -h -t 200001010000 "$link"; touch -t 200001010000 "$kept/mine"
third=$(folder third); touch -t 200101010000 "$first"; touch -t 200201010000 "$second"; touch -t 200301010000 "$other"; touch -t 200401010000 "$third"
folder first >/dev/null; fourth=$(folder fourth)
check "the four used last stay: the oldest one, used again, outlives a newer one" '[ -e "$first/module" ] && [ -d "$other" ] && [ -d "$third" ] && [ -d "$fourth" ] && [ ! -e "$second" ]'
short=$(SPARE=99999999 folder first)
check "on a disk short of room only the folder in use stays, and what the queue did not make is left alone" '[ "$short" = "$first" ] && [ "$(ls "$kept" | sort | tr "\n" " ")" = "$(printf "%s\n" "${link##*/}" "${first##*/}" mine | sort | tr "\n" " ")" ] && [ -e "$T/outside/file" ]'
rm -rf "$kept"; ln -s "$T/outside" "$kept"; linked=$(folder first); rm "$kept"; : >"$kept"; with first
check "a folder that is a link or cannot be made: the run goes on as if there were none" '[ -z "$linked" ] && [ "$compiled$rc" = -0 ] && [ "$(ls "$T/outside")" = file ]'
fi
if want order; then
# Each run is submitted with no process to serve it, so all three wait when the order is asked for.
hosts a=a; mkdir -p "$T/a/d"
# Said again before each case: a run writes the few milliseconds it really took.
times() { printf 't/one.test.ts\t500000\nt/two.test.ts\t2000\nt/three.test.ts\t700000\n' >>"$T/a/d/durations.tsv"; }
times; long=$(queue unit t/one.test.ts); short=$(queue unit t/two.test.ts); serve
check "a run of few recorded seconds overtakes a longer one that came first" '[ "$(at "$short" picked)" -lt "$(at "$long" picked)" ]'
times; echo '// again' >t/two.test.ts; long=$(queue unit t/one.test.ts --fresh); short=$(queue unit t/two.test.ts); serve NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS=0
check "but not one that waited past the bound" '[ "$(at "$long" picked)" -lt "$(at "$short" picked)" ]'
times; echo '// third' >t/two.test.ts; first=$(queue unit t/three.test.ts); second=$(queue unit t/one.test.ts --fresh); serve
check "two long ones keep their order" '[ "$(at "$first" picked)" -lt "$(at "$second" picked)" ]'
times; echo '// fourth' >t/two.test.ts; long=$(queue unit t/one.test.ts --fresh); echo nightly-main >"$T/a/d/runs/$long/owner"; short=$(queue unit t/two.test.ts); serve NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS=0
check "and the nightly run gives way however long it waited" '[ "$(at "$short" picked)" -lt "$(at "$long" picked)" ]'
times; first=$(queue unit t/three.test.ts --fresh); second=$(NOTRECODE_TEST_DETACHED_OWNER=never-seen queue unit t/one.test.ts --fresh); serve
check "a name the host never served does not go before a run that was there first" '[ "$(at "$first" picked)" -lt "$(at "$second" picked)" ]'
# A host keeps thousands of ended runs for days, and every command asks each host for its status before it sends anything.
for v in "$T"/a/d/host-*.sh; do :; done
looks=$(env HOME="$T/a" NOTRECODE_TEST_DETACHED_ROOT="$T/a/d" bash -x "$v" status '' '' me none unit </dev/null 2>&1 >/dev/null | grep -c "$first/state")
check "one question about the host looks at an ended run once, not once per answer ($looks)" '[ "$looks" = 1 ]'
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
# 25 system files are three runs of one command. The queue is served once all three wait, so the command ends by itself.
hosts a=a; names=$(for n in $(seq 10 34); do echo "t/s$n.system.test.ts"; done); for f in $names; do echo '// batch' >"$f"; done
(NOTRECODE_TEST_DETACHED_OWNER=batch NOTRECODE_TEST_DETACHED_LAUNCHER=: client system $names >"$T/batch") & batch=$!
of_batch() { cat "$T"/a/d/runs/*/owner 2>/dev/null | grep -c '^batch$'; }
for _ in $(seq 1 200); do [ "$(of_batch)" = 3 ] && break; kill -0 $batch 2>/dev/null || break; sleep 0.05; done
sent=$(of_batch); serve; wait $batch; rc=$?
check "one command that is sent as three runs counts once" '[ "$sent" = 3 ] && [ $rc = 0 ] && [ "$(grep -c "^Green" "$T/batch")" = 3 ]'
fi

if want newer; then
hosts a=a; printf '#!/usr/bin/env bash
cat "$STUB/change"
' >"$T/bin/jj"; chmod +x "$T/bin/jj"; echo aaaa >"$T/change"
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
serve; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"; echo '// HOLD v2' >t/hold.test.ts; next=$(remote submit unit t/hold.test.ts)
running=$(state "$id"); touch "$T/go"; remote wait "$id" 20 >/dev/null; rc=$?; remote wait "$next" 20 >/dev/null
check "a run that has started is never replaced" '[ "$running" = running ] && [ $rc = 0 ]'
rm "$T/go" "$T/bin/jj"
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

if want moves; then
# Host b is off when the run is sent, and host a has no memory to start it: it waits there until b answers again.
hosts a=a,b=b; echo 'export NOTRECODE_TEST_DETACHED_RESERVE_MB=99999999' >"$T/env-a"; touch "$T/off-b"
sent() { for run in "$T"/a/d/runs/*/state; do [ -e "$run" ] && return 0; done; return 1; }
(remote run unit t/one.test.ts >"$T/moved"; echo $? >"$T/moved.rc") & moving=$!
for _ in $(seq 1 400); do sent && break; sleep 0.05; done; sent; waited=$?
rm "$T/off-b"; wait $moving
check "a run that waits goes to a host that would start it sooner, once" '[ $waited = 0 ] && [ "$(cat "$T/moved.rc")" = 0 ] && grep -q "^Green: 1 files" "$T/moved" && [ "$(ran one.test)" = 1 ] && grep -q "a is still busy: this run goes to b" "$T/err"'
check "and the host it left keeps nothing of it" '! sent && [ "$(ls "$T/b/d/runs" | wc -l | tr -d " ")" = 1 ]'
rm "$T/env-a"; hosts a=a; drained a
on_a() { local v; for v in "$T"/a/d/host-*.sh; do :; done; HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$v" "$@"; }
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
rm "$T/go"; drained a; export NOTRECODE_TEST_DETACHED_WORKER_MB=1; echo 1 >"$T/a/d/heavy-limit"; echo '// HOLD' >t/page.system.test.ts
idle; id=$(remote submit system t/page.system.test.ts); until_file "$T/a/d/runs/$id/pid"; heavy=$(remote submit typecheck); other=$(remote submit unit t/three.test.ts); remote wait "$other" 20 >/dev/null; rc=$?
check "a host with a heavy-limit of 1 starts no typecheck beside a browser test, and unit files still run" '[ $rc = 0 ] && [ "$(state "$id")" = running ] && [ "$(state "$heavy")" = waiting ]'
touch "$T/go"; remote wait "$heavy" 20 >/dev/null; rc=$?
check "and starts it when that one has ended" '[ $rc = 0 ] && [ "$(at "$heavy" picked)" -ge "$(at "$id" ended)" ]'
fi

if want heavy; then
hosts a=a; mkdir -p "$T/a/d"; export NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS=600 NOTRECODE_TEST_DETACHED_WORKER_MB=1; idle() { printf '100\n100\n100\n100\n100\n' >"$T/a/d/idle"; }
echo 2 >"$T/a/d/heavy-limit"; echo '// HOLD page' >t/page.system.test.ts; echo '// HOLD other' >t/other.system.test.ts
idle; id=$(remote submit system t/page.system.test.ts); until_file "$T/a/d/runs/$id/pid"
idle; second=$(remote submit system --keep-older t/other.system.test.ts); until_file "$T/a/d/runs/$second/pid"
idle; heavy=$(remote submit typecheck); other=$(remote submit unit t/one.test.ts); remote wait "$other" 20 >/dev/null; rc=$?
check "with a heavy-limit of 2 a second one starts beside the first, a third waits, and unit files still run" '[ $rc = 0 ] && [ "$(state "$id")" = running ] && [ "$(state "$second")" = running ] && [ "$(state "$heavy")" = waiting ]'
echo none >"$T/a/d/heavy-limit"; idle; other=$(remote submit unit t/two.test.ts); remote wait "$other" 20 >/dev/null
check "a heavy-limit that is no number lets no further one start" '[ "$(state "$heavy")" = waiting ]'
touch "$T/go"; remote wait "$heavy" 20 >/dev/null; rc=$?
check "and the third starts once they have ended" '[ $rc = 0 ] && [ "$(at "$heavy" picked)" -ge "$(at "$id" ended)" ] && [ "$(at "$heavy" picked)" -ge "$(at "$second" ended)" ]'
fi

if want live; then
hosts a=a; echo '// TALKS HOLD live' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"
on_a() { local v; for v in "$T"/a/d/host-*.sh; do :; done; HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$v" "$@"; }
on_a wait "$id" 20 live 0 >"$T/live" & reading=$!
for _ in $(seq 1 200); do grep -q '^@@live and more$' "$T/live" && break; sleep 0.05; done
check "the output arrives while the run still runs" 'grep -q "^@@live first words$" "$T/live" && [ "$(cat "$T/a/d/runs/$id/state")" = running ] && ! grep -q "^state " "$T/live"'
rest=$(on_a wait "$id" 1 live "$(grep -n "first words" "$T/live" | cut -d: -f1)")
check "a second wait goes on after the lines the first one printed" 'echo "$rest" | grep -q "^@@live and more$" && ! echo "$rest" | grep -q "first words"'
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
held=$(queue unit t/hold.test.ts); this=$(cat "$T/a/d/runs/$held/script")
check "a version that is not on main names itself on no host" '[ ! -e "$T/a/d/newest" ]'
{ cat "$HERE/tooling/test-remote/disk.sh" "$HERE/tooling/test-remote/host.sh"; echo '# older'; } >"$T/a/d/host-older.sh"
older started "$held" 10 >/dev/null; until_file "$T/a/d/runs/$held/pid"; first=$(cat "$T/a/d/runs/$held/pid"); before=$(served_by)
cp "$HERE/tooling/test-remote/disk.sh" "$HERE/tooling/test-remote/host.sh" tooling/test-remote/; git add -A; git commit -qm landed; git update-ref refs/remotes/origin/main HEAD
next=$(remote submit unit t/one.test.ts)
check "main's version takes a queue over from an older one, and no run is lost or started twice" '[ "$before" = "$T/a/d/host-older.sh" ] && [ "$(served_by)" = "$T/a/d/$this" ] && [ "$(state "$held")" = running ] && [ "$(cat "$T/a/d/runs/$held/pid")" = "$first" ] && kill -0 "$first" && [ "$(state "$next")" = waiting ]'
touch "$T/go"; remote wait "$held" 20 >/dev/null; one=$?; remote wait "$next" 20 >/dev/null; two=$?; rm "$T/go"; drained a
check "both runs end green" '[ $one = 0 ] && [ $two = 0 ]'
echo '// HOLD again' >t/hold.test.ts; held=$(queue unit t/hold.test.ts); older started "$held" 10 >/dev/null; until_file "$T/a/d/runs/$held/pid"
check "an older workspace that submits to an empty queue starts main's version, not its own" '[ "$(served_by)" = "$T/a/d/$this" ]'
older started "$held" 0 >/dev/null
check "and it does not end the one that serves" '[ "$(served_by)" = "$T/a/d/$this" ] && [ "$(state "$held")" = running ]'
touch "$T/go"; remote wait "$held" 20 >/dev/null; unset NOTRECODE_TEST_DETACHED_LANES
fi

if want workers; then
# The host's own CPU stays out of these: the queue under test takes no reading of its own while they run.
hosts a=a; export NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS=600; mkdir -p "$T/a/d"
# Nor its CPU count: this test itself may run beside a landing gate, on four CPUs, and `nproc` counts only those.
printf '#!/bin/sh\necho 12\n' >"$T/a/.nix-profile/bin/nproc"; chmod +x "$T/a/.nix-profile/bin/nproc"
long_files() { printf 't/one.test.ts\t20000\nt/two.test.ts\t20000\n' >>"$T/a/d/durations.tsv"; }
long_files; printf '100\n100\n100\n100\n0\n' >"$T/a/d/idle"
id=$(remote submit unit t/one.test.ts t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "one busy second among idle ones does not leave a run with one worker" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 2 ]'
check "and the run keeps what was measured when it started" 'grep -q "^idle 100 100 100 100 0 free-mb [0-9]* no-gate$" "$T/a/d/runs/$id/measured"'
drained a; long_files; echo 0 >"$T/a/d/idle"; touch -t 202001010000 "$T/a/d/idle"; echo '// old reading' >t/one.test.ts
id=$(NOTRECODE_TEST_DETACHED_STARVE_SECONDS=600 remote submit unit t/one.test.ts t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "a reading from the queue's last time awake decides nothing" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 2 ]'
drained a; long_files; echo 0 >"$T/a/d/idle"; echo '// one reading' >t/one.test.ts
id=$(NOTRECODE_TEST_DETACHED_STARVE_SECONDS=600 remote submit unit t/one.test.ts t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "the first second after the queue woke does not decide alone" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 2 ]'
unset NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS; drained a
echo '// HOLD killed' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"
end_queue -9
check "a killed queue leaves nothing that measures on" '[ -n "$queue" ] && ! serving'
touch "$T/go"; until_file "$T/a/d/runs/$id/rc"; rm "$T/go" "$T/a/.nix-profile/bin/nproc"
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
printf '#!/usr/bin/env bash\ncase "$*" in *root) echo "%s";; *diff*) printf "A t/new.test.ts\\nA mod.ts\\n";; esac\n' "$T/w" >"$T/bin/jj"; chmod +x "$T/bin/jj"
out=$(remote unit --changed); rc=$?; id=$(echo "$out" | head -1); later=$(remote wait "$id" 20)
check "a change no record can answer for runs the new test alone, and the last line counts the rest, also for a later wait" '[ $rc = 0 ] && echo "$out" | grep -q "^Green (narrowed): 1 files" && echo "$out" | tail -1 | grep -q "^Narrowed: 1 unit files in this run, 5 left" && [ "$(echo "$later" | tail -1)" = "$(echo "$out" | tail -1)" ] && [ "$(ran new.test)" = 1 ]'
fi
if want preflight || want preflight-red; then
hosts a=a; mkdir -p node_modules/vitest && cp "$T/vitest.mjs" node_modules/vitest/; mkdir -p .jj plugins/integration-queue/src tooling/preflight; echo .jj >>.git/info/exclude; : >.node-version
printf '#!/usr/bin/env bash\ncase "$*" in *root) echo "%s";; *diff*) printf "A t/new.test.ts\\nA mod.ts\\n";; *main@origin*) git rev-parse refs/remotes/origin/main;; *) git rev-parse HEAD;; esac\n' "$T/w" >"$T/bin/jj"; chmod +x "$T/bin/jj"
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
out=$(remote preflight); rc=$?
check "green: tests and static checks ran, each step is named, and the stamp names the line's tree" '[ $rc = 0 ] && [ "$(ran new.test)" = 1 ] && grep -q "^--at-once [1-9]" "$T/static" && echo "$out" | grep -q "^fix fmt" && [ "$(cat "$T/stamp-$(git rev-parse "HEAD^{tree}")")" = unit,preflight ] && [ "$(readlink "$T/a/d/lanes/1/link")" = t/one.test.ts ]'
tested=$(git rev-parse --short=12 refs/remotes/origin/main); touch "$T/move-main"; remote preflight >/dev/null; rc=$?; once=$(statics); before=$(stamps); remote preflight --fresh >/dev/null; again=$?; rm "$T/move-main"
check "the same command again takes the answers, and --fresh runs both again" '[ $rc = 0 ] && [ $once = 1 ] && [ "$(statics)" = 2 ] && [ "$(ran new.test)" = 2 ]'
check "green, but main moved while it ran: exit 0, no stamp, and the last line says green, on which main, and not to run it again" '[ $again = 0 ] && tail -1 "$T/err" | grep -q "green: every check passed on line .* merged onto main@origin $tested.*No stamp.*moved to $(git rev-parse --short=12 refs/remotes/origin/main).*No need to run it again" && [ "$(stamps)" = "$before" ]'
line=$(git rev-parse HEAD); git checkout -q --detach HEAD~1 && echo '// theirs' >t/new.test.ts && git add -A && git commit -qm theirs && git update-ref refs/remotes/origin/main HEAD && git checkout -q "$line"
count=$(statics); remote preflight >/dev/null; rc=$?
check "a line that conflicts with main stops before anything is sent, with the files and the next command" '[ $rc != 0 ] && grep -q "conflicts with main@origin .* in: t/new.test.ts$" "$T/err" && grep -q "jj rebase" "$T/err" && [ "$(statics)" = "$count" ]'
fi
if want preflight-red; then
git checkout -q --detach refs/remotes/origin/main && : >main-only && git add -A && git commit -qm main && git update-ref refs/remotes/origin/main HEAD && git checkout -q "$line"
before=$(stamps); out=$(remote preflight); rc=$?
check "green alone but red on today's main: red, the step's errors and both commits shown, no stamp" 'grep -q "no stamp for line $(git rev-parse --short=12 HEAD) merged onto main@origin $(git rev-parse --short=12 refs/remotes/origin/main)" "$T/err" && [ $rc = 1 ] && [ ! -e main-only ] && echo "$out" | grep -q "error TS2" && echo "$out" | grep -q "test:remote -- preflight --fresh" && grep -q "no stamp" "$T/err" && [ "$(stamps)" = "$before" ]'
git update-ref refs/remotes/origin/main HEAD~1; echo '// RED' >t/new.test.ts; git add -A && git commit -qm red
out=$(remote preflight); rc=$?
check "a red test beside green static checks leaves no stamp" '[ $rc = 1 ] && echo "$out" | grep -q "✗ t/new.test.ts > is red" && echo "$out" | grep -q "^Green: 1 files, 0 tests" && [ "$(stamps)" = "$before" ]'
touch "$T/off-a"; count=$(statics); echo '// off' >t/new.test.ts; git add -A && git commit -qm off; remote preflight --fresh >/dev/null; rc=$?; rm "$T/off-a"
check "no host answers: refused, and it never runs here" '[ $rc != 0 ] && grep -q "never runs on this machine" "$T/err" && [ "$(statics)" = "$count" ] && [ "$(stamps)" = "$before" ]'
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
check "a recording run is another run, on one host, and its files come back byte for byte" '[ $rc = 0 ] && [ "$(ran look.system)" = 2 ] && [ "$(grep -c "KB sent" "$T/err")" = 1 ] && grep -q "3 recorded files brought back" "$T/err" && printf "new\0image\377" | cmp -s - shots/one.png && [ "$(cat shots/added.txt)" = added ]'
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
echo "pass=$pass fail=$fail"; [ "$fail" = 0 ]
