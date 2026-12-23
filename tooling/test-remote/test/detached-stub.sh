#!/usr/bin/env bash
# detached-stub.sh [<part>]: the real client and the real host.sh over a fake `ssh` that runs the command on this machine
# with a home per host, and a fake `pnpm` whose install writes a small vitest. That vitest reads the test files it is given:
# RED fails, HOLD waits for a file, SILENT ends green without a word about the file. Every wait is for a signal with a
# bound; the bound is only reached when a case fails. The parts share nothing and each is a few
# seconds long; without one all run. `remote` asks the
# client in detached-driver.ts, one process for a whole part; `client` is a process of its own (main.ts), for a claim about
# that process. The parts `stop` and `held` are such claims and belong to detached.system.test.ts.
set -u
PART=${1:-}
want() { [ -z "$PART" ] || [ "$PART" = "$1" ]; }
HERE=$(cd "$(dirname "$0")/../../.." && pwd)
T=$(cd "$(mktemp -d)" && pwd -P) || exit 1
pass=0 fail=0
check() { if eval "$2"; then echo "ok   $1"; pass=$((pass + 1)); else echo "FAIL $1"; fail=$((fail + 1)); fi; }
until_file() { for _ in $(seq 1 200); do [ -e "$1" ] && return 0; sleep 0.05; done; return 1; }
# The process that serves a host's queue has ended: the next submit starts one with its own switches.
drained() { for _ in $(seq 1 100); do [ -d "$T/$1/d" ] || break; (exec 9>"$T/$1/d/drain.lock"; flock -n 9) && break; sleep 0.1; done; }
finish() {
  touch "$T/go"; [ -z "${gate:-}" ] || kill "$gate"; [ -z "${driver:-}" ] || kill "$driver"
  drained a; drained b
  rm -rf "$T"
}
trap finish EXIT
# This test may itself run inside a detached run, whose switches would reach the queue under test.
unset ${!NOTRECODE_TEST_DETACHED_@}
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t STUB=$T NOTRECODE_HOME=$T/none XDG_CACHE_HOME=$T/cache
mkdir -p "$T/bin" "$T/w/t" "$T/w/tooling/test-remote"
cat >"$T/bin/ssh" <<'E'
#!/usr/bin/env bash
while [ "$1" != -- ]; do case $1 in ConnectTimeout=*) limit=$1;; esac; shift; done
[ -e "$STUB/off-$2" ] && { echo "$2 $limit" >>"$STUB/refused"; echo "ssh: connect to host $2 port 22: Operation timed out" >&2; exit 255; }
# Every system folder of a Linux host has a flock, so the host without one is told so by the shell itself.
if [ -e "$STUB/no-flock-$2" ]; then command() { [ "$*" = "-v flock" ] && return 1; builtin command "$@"; }; export -f command; fi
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
for (const file of process.argv.slice(2).filter(arg => arg.endsWith('.test.ts'))) {
  const text = fs.readFileSync(file, 'utf8'), at = Date.now(), red = text.includes('RED')
  fs.appendFileSync(`${process.env.STUB}/ran`, `${file}\n`)
  if (text.includes('HOLD')) while (!fs.existsSync(`${process.env.STUB}/go`)) await new Promise(done => setTimeout(done, 20))
  if (text.includes('SILENT') && !fs.existsSync(`${process.env.STUB}/speak`)) continue
  if (text.includes('RECORD') && process.env.NOTRECODE_SCREENSHOTS === '1') {
    fs.writeFileSync('shots/one.png', Buffer.from([...Buffer.from('new\0image'), 255]))
    fs.writeFileSync('shots/added.txt', 'added\n')
    fs.writeFileSync('shots/budget.txt', 'budget 2\n')
  }
  if (red) rc = 1
  console.log(`\n@@notre-file ${JSON.stringify({ file, state: red ? 'failed' : 'passed', at, ms: 5, passed: red ? 0 : 1, failed: red ? 1 : 0, skipped: 0, reds: red ? ['is red'] : [] })}`)
}
process.exit(rc)
E
for h in a b; do
  mkdir -p "$T/$h/.nix-profile/bin"
  printf '#!/usr/bin/env bash\necho "$*" >>"%s/installs"\nmkdir -p node_modules/vitest && cp "%s/vitest.mjs" node_modules/vitest/\n' "$T" "$T" >"$T/$h/.nix-profile/bin/pnpm"
  printf '#!/usr/bin/env bash\necho "$*" >>"%s/awake"\nwhile case $1 in -*) [ "$1" != -- ];; *) false;; esac; do shift; done\n[ "$1" = -- ] && shift\nexec "$@"\n' "$T" >"$T/$h/.nix-profile/bin/systemd-inhibit"
  ln -s "$(command -v node)" "$T/$h/.nix-profile/bin/node"
  command -v flock >/dev/null && ln -s "$(command -v flock)" "$T/$h/.nix-profile/bin/flock"
done
chmod +x "$T/bin/ssh" "$T"/[ab]/.nix-profile/bin/{pnpm,systemd-inhibit}
cd "$T/w" || exit 1
printf 'node_modules\n.notrecode/\n' >.gitignore; echo '{}' >package.json; : >pnpm-lock.yaml
for f in one two three; do echo "// $f" >"t/$f.test.ts"; done; echo '// HOLD' >t/hold.test.ts; echo '// SILENT' >t/silent.test.ts; ln -s t/one.test.ts link
mkdir -p tooling/typecheck; echo "import fs from 'node:fs'; console.log('error TS1'); process.exit(fs.existsSync('type-error') ? 1 : 0)" >tooling/typecheck/main.ts
git init -q -b main . && git add -A && git commit -qm base && git update-ref refs/remotes/origin/main HEAD
export PATH=$T/bin:$PATH NOTRECODE_TEST_DETACHED_ROOT='$HOME/d' NOTRECODE_TEST_DETACHED_STARVE_SECONDS=0
export NOTRECODE_TEST_DETACHED_RESERVE_MB=0 NOTRECODE_TEST_DETACHED_WORKER_MB=1 NOTRECODE_TEST_DETACHED_MIN_DISK_MB=1 NOTRECODE_TEST_DETACHED_LANE_DISK_MB=1 NOTRECODE_TEST_DETACHED_GATE_LOCK=$T/gate NOTRECODE_TEST_DETACHED_GATE_SHARDS=$T/shards
hosts() { export NOTRECODE_TEST_REMOTE_WORKERS=$1; }
client() { node "$HERE/tooling/test-remote/main.ts" "$@" 2>"$T/err"; }
# Both pipes are held open here, so neither side waits for the other to open one.
mkfifo "$T/asks" "$T/answer"; exec 5<>"$T/answer" 6<>"$T/asks"
node "$HERE/tooling/test-remote/test/detached-driver.ts" <&6 >/dev/null 2>"$T/driver" 5>&- 6>&- & driver=$!
remote() {
  { printf '%s\0' "$#" "$@"; env -0; } >"$T/ask"; echo >&6
  # The line only wakes this shell: a read whose second ends inside the line loses what it had, so the code is in a file.
  until read -r -t 1 _ <&5; do kill -0 "$driver" 2>/dev/null || { cat "$T/driver" >&2; return 99; }; done
  [ "$1" = submit ] && cp "$T/err" "$T/err.submit"
  cat "$T/out"; return "$(cat "$T/code")"
}
ran() { grep -c "$1" "$T/ran" 2>/dev/null || true; }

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
hosts a=a; gate_starts; echo '// HOLD gate' >t/hold.test.ts
id=$(remote submit unit t/hold.test.ts); other=$(remote submit unit t/three.test.ts); until_file "$T/a/d/runs/$id/pid"
touch "$T/go"; remote wait "$id" 20 >/dev/null; remote wait "$other" 20 >/dev/null; rc=$?; rm "$T/go"
at() { awk -v name="$2" '$1 == name {print $2}' "$T/a/d/runs/$1/events"; }
check "beside a landing gate one worker runs and the next waits for it" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 1 ] && [ "$(at "$other" picked)" -ge "$(at "$id" ended)" ]'
drained a; echo '// gate memory' >t/three.test.ts; id=$(NOTRECODE_TEST_DETACHED_RESERVE_MB=99999999 remote submit unit t/three.test.ts); remote wait "$id" 1 >/dev/null; rc=$?
check "and none while the memory is short" '[ $rc = 75 ] && [ ! -e "$T/a/d/runs/$id/pid" ]'
remote stop "$id" >/dev/null; drained a; mv "$T/gate" "$T/was-gate"
free=$(remote ls); mkdir "$T/shards"; : >"$T/shards/$gate"; busy=$(remote ls); mv "$T/was-gate" "$T/gate"; gate_ends
check "a shard of a gate on another host counts as a gate, and a dead one's file does not" '! echo "$free" | grep -q "gate runs here" && echo "$busy" | grep -q "gate runs here" && ! remote ls | grep -q "gate runs here"'
fi

if want seat; then
hosts a=a; gate_starts
# One long run holds the gate's one worker; a short one starts beside it, a second long one does not.
printf 't/hold.test.ts\t900000\nt/three.test.ts\t900000\n' >>"$T/a/d/durations.tsv"; echo '// HOLD seat' >t/hold.test.ts
long=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$long/pid"; other=$(remote submit unit t/three.test.ts)
none=$(remote submit unit t/two.test.ts); out=$(remote wait "$none" 10); rc=$?
check "a short run starts beside a long one while a gate runs, and a long one does not" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$long/state")" = running ] && [ "$(cat "$T/a/d/runs/$other/state")" = waiting ]'
echo '// HOLD short' >t/one.test.ts; short=$(remote submit unit t/one.test.ts); until_file "$T/a/d/runs/$short/pid"
echo '// second short' >t/two.test.ts; none=$(remote submit unit t/two.test.ts)
# Its recorded seconds are read when the queue first weighs it: before that, "not started" would say nothing.
until_file "$T/a/d/runs/$none/seconds"; remote wait "$none" 1 >/dev/null; rc=$?
check "and only one short run has that seat" '[ $rc = 75 ] && [ ! -e "$T/a/d/runs/$none/pid" ]'
touch "$T/go"; for id in "$long" "$short" "$other" "$none"; do remote wait "$id" 20 >/dev/null; done; rm "$T/go"; gate_ends
fi

if want order; then
# Each run is submitted with no process to serve it, so all three wait when the order is asked for.
hosts a=a; mkdir -p "$T/a/d"
# Said again before each case: a run writes the few milliseconds it really took.
times() { printf 't/one.test.ts\t500000\nt/two.test.ts\t2000\nt/three.test.ts\t700000\n' >>"$T/a/d/durations.tsv"; }
queue() { NOTRECODE_TEST_DETACHED_LAUNCHER=: remote submit "$@"; }
serve() { local v; for v in "$T"/a/d/host-*.sh; do :; done; env HOME="$T/a" NOTRECODE_TEST_DETACHED_ROOT="$T/a/d" NOTRECODE_TEST_DETACHED_LANES=1 "$@" bash "$v" drain; }
times; long=$(queue unit t/one.test.ts); short=$(queue unit t/two.test.ts); serve
at() { awk -v name="$2" '$1 == name {print $2}' "$T/a/d/runs/$1/events"; }
check "a run of few recorded seconds overtakes a longer one that came first" '[ "$(at "$short" picked)" -lt "$(at "$long" picked)" ]'
times; echo '// again' >t/two.test.ts; long=$(queue unit t/one.test.ts --fresh); short=$(queue unit t/two.test.ts); serve NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS=0
check "but not one that waited past the bound" '[ "$(at "$long" picked)" -lt "$(at "$short" picked)" ]'
times; echo '// third' >t/two.test.ts; first=$(queue unit t/three.test.ts); second=$(queue unit t/one.test.ts --fresh); serve
check "two long ones keep their order" '[ "$(at "$first" picked)" -lt "$(at "$second" picked)" ]'
times; echo '// fourth' >t/two.test.ts; long=$(queue unit t/one.test.ts --fresh); echo nightly-main >"$T/a/d/runs/$long/owner"; short=$(queue unit t/two.test.ts); serve NOTRECODE_TEST_DETACHED_OVERTAKE_SECONDS=0
check "and the nightly run gives way however long it waited" '[ "$(at "$short" picked)" -lt "$(at "$long" picked)" ]'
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
rm "$T/off-a" "$T/off-b"
hosts a=a; echo '// paused' >t/one.test.ts; id=$(NOTRECODE_TEST_DETACHED_RESERVE_MB=99999999 remote submit unit t/one.test.ts); remote stop "$id" >/dev/null
hosts a=a,b=b; mkdir -p "$T/none/data/fleet"
printf '{"version":1,"hosts":[{"id":"a","name":"","firstSeenAt":1,"lastSeenAt":1,"platform":"linux","arch":"x64","cpus":1,"slots":1,"weight":1,"pause":{"at":1,"until":null},"note":""}]}' >"$T/none/data/fleet/hosts.json"
out=$(remote run unit t/one.test.ts); rc=$?; rm "$T/none/data/fleet/hosts.json"
check "a paused host takes no run, and the stopped one it still holds does not speak for the new" '[ $rc = 0 ] && grep -q "a skipped: .*paused" "$T/err" && [ ! -e "$T/cache/notrecode/test-remote/off/b" ] && [ "$(cat "$T/a/d/runs/$id/rc")" = 143 ] && echo "$out" | grep -q "^Green: 1 files"'
fi

if want versions; then
# A checkout of another version serves the queue: its own `_run` knows nothing.
hosts a=a; id=$(NOTRECODE_TEST_DETACHED_LAUNCHER=: remote submit unit t/one.test.ts); first=$(cat "$T/a/d/runs/$id/state")
sed 's/^  _run) .*/  _run) exit 1;;/' "$HERE/tooling/test-remote/host.sh" >"$T/a/d/host-other.sh"
HOME=$T/a NOTRECODE_TEST_DETACHED_ROOT=$T/a/d bash "$T/a/d/host-other.sh" drain; out=$(remote wait "$id" 0); rc=$?
check "a run is run by the script it came with, whoever serves the queue" '[ $rc = 0 ] && echo "$out" | grep -q "^Green: 1 files"'
id=$(NOTRECODE_TEST_DETACHED_LAUNCHER=: remote submit unit t/two.test.ts); echo queued >"$T/a/d/runs/$id/state"; rm "$T/a/d/runs/$id/script"; out=$(remote wait "$id" 20); rc=$?
check "a run waits under a word an older process does not serve, and the run of an older checkout is served too" '[ "$first" = waiting ] && [ $rc = 0 ] && echo "$out" | grep -q "^Green: 1 files"'
fi

if want workers; then
# The host's own CPU stays out of these: the queue under test takes no reading of its own while they run.
hosts a=a; export NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS=600; mkdir -p "$T/a/d"
long_files() { printf 't/one.test.ts\t20000\nt/two.test.ts\t20000\n' >>"$T/a/d/durations.tsv"; }
long_files; printf '100\n100\n100\n100\n0\n' >"$T/a/d/idle"
id=$(remote submit unit t/one.test.ts t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "one busy second among idle ones does not leave a run with one worker" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 2 ]'
check "and the run keeps what was measured when it started" 'grep -q "^idle 100 100 100 100 0 free-mb [0-9]" "$T/a/d/runs/$id/measured"'
drained a; long_files; echo 0 >"$T/a/d/idle"; touch -t 202001010000 "$T/a/d/idle"; echo '// old reading' >t/one.test.ts
id=$(NOTRECODE_TEST_DETACHED_STARVE_SECONDS=600 remote submit unit t/one.test.ts t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "a reading from the queue's last time awake decides nothing" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 2 ]'
drained a; long_files; echo 0 >"$T/a/d/idle"; echo '// one reading' >t/one.test.ts
id=$(NOTRECODE_TEST_DETACHED_STARVE_SECONDS=600 remote submit unit t/one.test.ts t/two.test.ts); remote wait "$id" 20 >/dev/null; rc=$?
check "the first second after the queue woke does not decide alone" '[ $rc = 0 ] && [ "$(cat "$T/a/d/runs/$id/workers")" = 2 ]'
unset NOTRECODE_TEST_DETACHED_SAMPLE_SECONDS; drained a
echo '// HOLD killed' >t/hold.test.ts; id=$(remote submit unit t/hold.test.ts); until_file "$T/a/d/runs/$id/pid"
serving() { pgrep -f "^[^ ]*bash $T/a/d/host-[^ ]* drain$"; }
all=" $(serving | tr '\n' ' ')"
# The queue is the one whose parent is another program; a subshell that ended meanwhile has no parent to show.
queue=; for pid in $all; do parent=$(ps -o ppid= -p "$pid" | tr -d ' '); [[ -z $parent || $all = *" $parent "* ]] || queue=$pid; done
kill -9 "$queue"
for _ in $(seq 1 60); do serving >/dev/null || break; sleep 0.1; done
check "a killed queue leaves nothing that measures on" '[ -n "$queue" ] && ! serving'
touch "$T/go"; until_file "$T/a/d/runs/$id/rc"; rm "$T/go"
fi

if want limits; then
hosts a=a; export NOTRECODE_TEST_DETACHED_MIN_DISK_MB=999999999; echo '// disk' >t/one.test.ts; remote submit unit t/one.test.ts >/dev/null; rc=$?
check "no host with disk space left: refused with what to do" '[ $rc != 0 ] && grep -q "Make room there" "$T/err"'
export NOTRECODE_TEST_DETACHED_MIN_DISK_MB=1; touch "$T/no-flock-a"; remote submit unit t/one.test.ts >/dev/null; rc=$?; rm "$T/no-flock-a"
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
check "a file edited since is not overwritten: nothing is written, the patch is kept, and the exit code says so" '[ $rc = 1 ] && [ "$(cat shots/budget.txt)" = mine ] && [ ! -e shots/added.txt ] && ls .notrecode/recorded-"$id"-*.patch >/dev/null && grep -q "do not fit" "$T/err"'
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
