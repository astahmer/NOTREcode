#!/bin/sh
# The installer's proof: FOR THROWAWAY MACHINES ONLY.
#
#   sh plugins/approved-command/install/test/container-proof.sh
#
# It builds a throwaway image, boots systemd as PID 1 in a privileged container named `approved-command-test-*` with no
# host path mounted, prints the install command from the plugin's own module on the host, and proves, in this order:
#
#   1. unsafe parent folders and a dangling target link are refused before writing anything;
#   2. a file changed after the command was printed fails its sum, and nothing is installed;
#   3. the printed command installs the helper, its two units and the approver key, starts the socket, and removes the
#      private folder;
#   4. one approved restart through the stand-in signer restarts the demo service and nothing else;
#   5. a second run of the same command is refused, because everything it would write is there;
#   6. removal leaves nothing, takes away `/usr/local/libexec` when the installer made it, and a second removal says there
#      is nothing to remove;
#   7. TERM during an install undoes everything and exits non-zero;
#   8. the files under /etc and /usr/local are exactly what they were before the first install;
#   9. with `/usr/local/libexec` present before the install, removal leaves it in place.
#
# The container, the image and the temp folder are removed at the end, whatever happens.
set -eu

FOLDER=/home/demo/notrecode-approved-command-install.PROOF01
TAMPERED=/home/demo/notrecode-approved-command-install.PROOF02
UNITS="--unit demo.service"

# What `approvedCommand.prepare` copies into that private folder on the machine.
copy_files() {
    target=$1
    mkdir -m 0700 "$target"
    cp /src/out/notrecode-approved-command "$target/notrecode-approved-command"
    cp /src/native/systemd/notrecode-approved-command.service "$target/notrecode-approved-command.service"
    sed 's/@USER@/demo/' /src/native/systemd/notrecode-approved-command.socket > "$target/notrecode-approved-command.socket"
    cp /tmp/approver.pub "$target/approver.pub"
    cp /src/install/install.sh "$target/install.sh"
    cp /src/install/remove.sh "$target/remove.sh"
    chown -R demo:demo "$target"
}

if [ "${1:-}" = "--prepare" ]; then
    set -eu
    # The approver key the stand-in signer uses, and its public key as `create-key` would have written it.
    /usr/bin/openssl ecparam -name prime256v1 -genkey -noout -out /home/demo/approver.key
    chown demo:demo /home/demo/approver.key
    chmod 0600 /home/demo/approver.key
    /usr/bin/openssl ec -in /home/demo/approver.key -pubout -outform DER 2>/dev/null | /usr/bin/base64 -w0 > /tmp/approver.pub
    printf '\n' >> /tmp/approver.pub
    copy_files "$FOLDER"
    copy_files "$TAMPERED"
    # The fields print-command needs: machine, user, uid, services, then name=sum for every file in copy order.
    python3 - <<'PY'
import hashlib
folder = "/home/demo/notrecode-approved-command-install.PROOF01"
names = [
    "notrecode-approved-command",
    "notrecode-approved-command.service",
    "notrecode-approved-command.socket",
    "approver.pub",
    "install.sh",
    "remove.sh",
]
fields = ["proof-machine", "demo", "4242", "demo.service"]
for name in names:
    with open(folder + "/" + name, "rb") as handle:
        fields.append(name + "=" + hashlib.sha256(handle.read()).hexdigest())
print(" ".join(fields))
PY
    exit 0
fi

if [ "${1:-}" = "--inside" ]; then
    set -eu
    echo "inside: $(systemd --version | head -1)"
    echo "inside: kernel $(uname -r)"

    listing() {
        find /etc /usr/local -xdev 2>/dev/null | LC_ALL=C sort
    }
    listing > /tmp/before.txt

    echo '--- 1. unsafe folders and a dangling target link are refused before writing'
    original_mode=$(stat -c '%a' /etc/systemd/system)
    chmod 0777 /etc/systemd/system
    if sh "$FOLDER/install.sh" --machine proof-machine --user demo --uid 4242 $UNITS > /tmp/unsafe-mode.log 2>&1; then
        echo 'FAIL: a group-writable /etc/systemd/system was accepted'
        cat /tmp/unsafe-mode.log
        exit 1
    fi
    sed 's/^/unsafe mode: /' /tmp/unsafe-mode.log
    grep -q '/etc/systemd/system is writable by group or others' /tmp/unsafe-mode.log || {
        echo 'FAIL: the folder refusal did not name /etc/systemd/system'
        exit 1
    }
    chmod "$original_mode" /etc/systemd/system
    ln -s /tmp/not-there /usr/local/libexec
    if sh "$FOLDER/install.sh" --machine proof-machine --user demo --uid 4242 $UNITS > /tmp/unsafe-link.log 2>&1; then
        echo 'FAIL: a symlink at /usr/local/libexec was accepted'
        cat /tmp/unsafe-link.log
        exit 1
    fi
    sed 's/^/unsafe link: /' /tmp/unsafe-link.log
    grep -q '/usr/local/libexec is a symbolic link' /tmp/unsafe-link.log || {
        echo 'FAIL: the link refusal did not name /usr/local/libexec'
        exit 1
    }
    rm -f /usr/local/libexec
    ln -s /nonexistent /etc/systemd/system/notrecode-approved-command.service
    if sh "$FOLDER/install.sh" --machine proof-machine --user demo --uid 4242 $UNITS > /tmp/dangling-target.log 2>&1; then
        echo 'FAIL: a dangling link at a target was accepted'
        cat /tmp/dangling-target.log
        exit 1
    fi
    grep -q 'already exists' /tmp/dangling-target.log || {
        echo 'FAIL: the dangling target was not reported as already there'
        exit 1
    }
    rm -f /etc/systemd/system/notrecode-approved-command.service
    test ! -e /etc/notrecode-approved-command || {
        echo 'FAIL: a refused install created the helper folder'
        exit 1
    }
    test ! -e /usr/local/libexec || {
        echo 'FAIL: a refused install created /usr/local/libexec'
        exit 1
    }
    echo 'ok: unsafe folders and dangling targets were refused before writing'

    echo '--- 2. a changed file: the sum no longer matches, and nothing is installed'
    # The command first, then the change: the sums inside it are the ones the folder had when it was printed.
    printf '\n# changed after the command was printed\n' >> "$TAMPERED/install.sh"
    if sh /tmp/printed-tampered.sh > /tmp/tampered.log 2>&1; then
        echo 'FAIL: the tampered command exited 0'
        cat /tmp/tampered.log
        exit 1
    fi
    sed 's/^/tampered: /' /tmp/tampered.log
    grep -q 'FAILED$' /tmp/tampered.log || {
        echo 'FAIL: no sum failed'
        exit 1
    }
    test ! -e /etc/notrecode-approved-command || {
        echo 'FAIL: the helper folder was created by a command whose sums failed'
        exit 1
    }
    test ! -e /usr/local/libexec/notrecode-approved-command || {
        echo 'FAIL: the helper was installed by a command whose sums failed'
        exit 1
    }
    echo 'ok: nothing installed from a file that changed'

    echo '--- 3. the printed command installs the helper'
    sh /tmp/printed-folder.sh > /tmp/install.log 2>&1 || {
        echo 'FAIL: the printed command failed'
        cat /tmp/install.log
        exit 1
    }
    sed 's/^/install: /' /tmp/install.log
    grep -q '^machine-key: ' /tmp/install.log || {
        echo 'FAIL: no machine-key line'
        exit 1
    }
    grep -q '^approver-key: ' /tmp/install.log || {
        echo 'FAIL: no approver-key line'
        exit 1
    }
    grep -q '^machine-public-key: ' /tmp/install.log || {
        echo 'FAIL: no machine-public-key line'
        exit 1
    }
    test -x /usr/local/libexec/notrecode-approved-command || {
        echo 'FAIL: no helper'
        exit 1
    }
    test -x /usr/local/libexec/notrecode-approved-command-remove || {
        echo 'FAIL: no remove.sh beside the helper'
        exit 1
    }
    stat -c 'helper: %a %U %G %n' /usr/local/libexec/notrecode-approved-command
    stat -c 'helper folder: %a %U %G %n' /etc/notrecode-approved-command
    stat -c 'socket: %a %U %n' /run/notrecode-approved-command.sock
    stat -c 'libexec: %a %U %G %n' /usr/local/libexec
    test "$(stat -c '%a' /usr/local/libexec)" = '755'
    test "$(systemctl is-active notrecode-approved-command.socket)" = 'active'
    test "$(systemctl is-enabled notrecode-approved-command.socket)" = 'enabled'
    test ! -e "$FOLDER" || {
        echo 'FAIL: the printed command left the private folder'
        exit 1
    }
    stat -c 'public codes: %a %U %G %n' /usr/local/libexec/notrecode-approved-command.public
    test "$(stat -c '%a %U %G' /usr/local/libexec/notrecode-approved-command.public)" = '644 root root'
    { grep -E '^(machine-key|approver-key|machine-public-key): ' /tmp/install.log
      printf 'machine: proof-machine\nunit: demo.service\n'; } > /tmp/public-expected.txt
    /usr/sbin/runuser -u demo -- cat /usr/local/libexec/notrecode-approved-command.public > /tmp/public-read.txt
    diff -u /tmp/public-expected.txt /tmp/public-read.txt || {
        echo 'FAIL: the public codes are not the printed ones'
        exit 1
    }
    test ! -e /usr/local/libexec/notrecode-approved-command.public.new
    echo 'ok: helper, units, key and socket are installed, and the private folder is gone'

    echo '--- 4. one approved restart through the stand-in signer'
    cat > /tmp/approve-once.py <<'PY'
import base64, io, json, subprocess, sys

KEY = "/home/demo/approver.key"
CONNECT = "/usr/local/libexec/notrecode-approved-command"

def sign(data):
    p = subprocess.run(["/usr/bin/openssl", "dgst", "-sha256", "-sign", KEY], input=data, capture_output=True)
    if p.returncode != 0:
        raise SystemExit("openssl sign failed: " + p.stderr.decode(errors="replace"))
    return p.stdout

unit = sys.argv[1]
proc = subprocess.Popen([CONNECT, "connect"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
out = io.BufferedReader(proc.stdout)
req = {"v": 1, "op": "request", "kind": "systemctl-restart", "unit": unit, "reason": "the installer's proof needs it"}
proc.stdin.write((json.dumps(req) + "\n").encode())
line = out.readline()
if not line:
    print("RESULT refused=no-answer started=False exit=None")
    raise SystemExit(1)
msg = json.loads(line)
if msg.get("op") != "pending":
    print("RESULT refused=%s started=False exit=None" % msg.get("code"))
    raise SystemExit(1)
approve = {"op": "approve", "signature": base64.b64encode(sign(base64.b64decode(msg["request"]))).decode()}
proc.stdin.write((json.dumps(approve) + "\n").encode())
started = False
exit_code = None
refused = None
while True:
    line = out.readline()
    if not line:
        break
    m = json.loads(line)
    if m.get("op") == "started":
        started = True
    elif m.get("op") == "output":
        print("output:", m.get("text"))
    elif m.get("op") == "exit":
        exit_code = m.get("code")
        break
    elif m.get("op") == "refused":
        refused = m.get("code")
        break
print("RESULT refused=%s started=%s exit=%s" % (refused, started, exit_code))
PY
    chmod 0644 /tmp/approve-once.py

    systemctl start demo.service
    PID_BEFORE=$(systemctl show -p MainPID --value demo.service)
    echo "demo pid before: $PID_BEFORE"
    test "$PID_BEFORE" -gt 0
    APPROVED=$(/usr/sbin/runuser -u demo -- /usr/bin/python3 /tmp/approve-once.py demo.service)
    printf '%s\n' "$APPROVED" | sed 's/^/approve: /'
    printf '%s\n' "$APPROVED" | grep -q 'RESULT refused=None started=True exit=0' || {
        echo 'FAIL: the approved restart did not run'
        exit 1
    }
    PID_AFTER=$(systemctl show -p MainPID --value demo.service)
    echo "demo pid after: $PID_AFTER"
    test "$PID_BEFORE" != "$PID_AFTER" || {
        echo 'FAIL: demo.service was not restarted'
        exit 1
    }
    echo 'ok: one fingerprint restarted the demo service'

    echo '--- 5. a second install is refused'
    copy_files "$FOLDER"
    if sh /tmp/printed-folder.sh > /tmp/second.log 2>&1; then
        echo 'FAIL: the second install exited 0'
        cat /tmp/second.log
        exit 1
    fi
    sed 's/^/second: /' /tmp/second.log
    grep -q 'already exists' /tmp/second.log || {
        echo 'FAIL: the second install did not say a target exists'
        exit 1
    }
    test "$PID_AFTER" = "$(systemctl show -p MainPID --value demo.service)" || {
        echo 'FAIL: the refused install touched the demo service'
        exit 1
    }
    echo 'ok: the second install was refused and changed nothing'

    echo '--- 6. a stop that fails exits non-zero and removes nothing'
    mkdir -p /tmp/refuse-systemctl
    cat > /tmp/refuse-systemctl/systemctl <<'SH'
#!/bin/sh
case "$*" in
  *"is-active notrecode-approved-command.socket"*) echo active; exit 0 ;;
  *"is-active notrecode-approved-command.service"*) echo active; exit 0 ;;
  *"is-active"*) echo inactive; exit 3 ;;
  *"is-enabled notrecode-approved-command.socket"*) echo enabled; exit 0 ;;
  *"is-enabled"*) echo disabled; exit 1 ;;
  *) exit 0 ;;
esac
SH
    chmod 0755 /tmp/refuse-systemctl/systemctl
    set +e
    PATH=/tmp/refuse-systemctl:$PATH /usr/local/libexec/notrecode-approved-command-remove > /tmp/refuse-remove.log 2>&1
    refuse_status=$?
    set -e
    sed 's/^/failed stop removal: /' /tmp/refuse-remove.log
    test "$refuse_status" -ne 0 || {
        echo 'FAIL: removal exited 0 when systemd did not stop the units'
        exit 1
    }
    grep -q 'still active; look at it with: systemctl status notrecode-approved-command.socket' /tmp/refuse-remove.log || {
        echo 'FAIL: no failed socket stop message with systemctl status'
        exit 1
    }
    grep -q 'still active; look at it with: systemctl status notrecode-approved-command.service' /tmp/refuse-remove.log || {
        echo 'FAIL: no failed service stop message with systemctl status'
        exit 1
    }
    grep -q 'still enabled; look at it with: systemctl status notrecode-approved-command.socket' /tmp/refuse-remove.log || {
        echo 'FAIL: no still-enabled socket message with systemctl status'
        exit 1
    }
    test -d /etc/notrecode-approved-command || { echo 'FAIL: failed removal deleted the folder'; exit 1; }
    test -x /usr/local/libexec/notrecode-approved-command || { echo 'FAIL: failed removal deleted the helper'; exit 1; }
    test -x /usr/local/libexec/notrecode-approved-command-remove || { echo 'FAIL: failed removal deleted the removal program'; exit 1; }
    test -e /etc/systemd/system/notrecode-approved-command.service || { echo 'FAIL: failed removal deleted the service unit'; exit 1; }
    test -e /etc/systemd/system/notrecode-approved-command.socket || { echo 'FAIL: failed removal deleted the socket unit'; exit 1; }
    test -S /run/notrecode-approved-command.sock || { echo 'FAIL: failed removal deleted the socket'; exit 1; }
    rm -rf /tmp/refuse-systemctl
    echo 'ok: a failed stop exited non-zero and left every file in place'

    echo '--- 6b. activating and a silent answer are not stopped'
    mkdir -p /tmp/busy-systemctl
    cat > /tmp/busy-systemctl/systemctl <<'SH'
#!/bin/sh
case "$*" in
  *"is-active notrecode-approved-command.socket"*) echo activating; exit 0 ;;
  *"is-active notrecode-approved-command.service"*) exit 0 ;;
  *"is-active"*) echo inactive; exit 3 ;;
  *"is-enabled notrecode-approved-command.socket"*) echo disabled; exit 1 ;;
  *"is-enabled"*) echo disabled; exit 1 ;;
  *) exit 0 ;;
esac
SH
    chmod 0755 /tmp/busy-systemctl/systemctl
    set +e
    PATH=/tmp/busy-systemctl:$PATH /usr/local/libexec/notrecode-approved-command-remove > /tmp/busy-remove.log 2>&1
    busy_status=$?
    set -e
    sed 's/^/busy stop removal: /' /tmp/busy-remove.log
    test "$busy_status" -ne 0 || {
        echo 'FAIL: removal exited 0 for activating or no systemctl answer'
        exit 1
    }
    grep -q 'still active; look at it with: systemctl status notrecode-approved-command.socket' /tmp/busy-remove.log || {
        echo 'FAIL: activating did not stop removal'
        exit 1
    }
    grep -q 'still active; look at it with: systemctl status notrecode-approved-command.service' /tmp/busy-remove.log || {
        echo 'FAIL: no answer did not stop removal'
        exit 1
    }
    test -d /etc/notrecode-approved-command || { echo 'FAIL: busy stop removal deleted the folder'; exit 1; }
    test -x /usr/local/libexec/notrecode-approved-command || { echo 'FAIL: busy stop removal deleted the helper'; exit 1; }
    test -x /usr/local/libexec/notrecode-approved-command-remove || { echo 'FAIL: busy stop removal deleted the removal program'; exit 1; }
    test -e /etc/systemd/system/notrecode-approved-command.service || { echo 'FAIL: busy stop removal deleted the service unit'; exit 1; }
    rm -rf /tmp/busy-systemctl
    echo 'ok: activating and a silent systemctl answer stopped removal without deleting anything'

    echo '--- 7. removal keeps unknown files, never follows links, and a second removal says so'
    systemctl stop demo.service >/dev/null 2>&1 || true
    printf 'keep this extra file\n' > /etc/notrecode-approved-command/extra.txt
    printf 'link target\n' > /tmp/removal-link-target
    rm -f /etc/notrecode-approved-command/approver.pub
    ln -s /tmp/removal-link-target /etc/notrecode-approved-command/approver.pub
    mkdir -p /tmp/remove-elsewhere
    cp /src/install/remove.sh /tmp/remove-elsewhere/remove-from-checkout.sh
    chmod 0755 /tmp/remove-elsewhere/remove-from-checkout.sh
    sh /tmp/remove-elsewhere/remove-from-checkout.sh > /tmp/remove.log 2>&1 || {
        echo 'FAIL: removal with an extra file failed'
        cat /tmp/remove.log
        exit 1
    }
    sed 's/^/remove: /' /tmp/remove.log
    grep -q 'kept folder /etc/notrecode-approved-command' /tmp/remove.log || {
        echo 'FAIL: removal did not say which folder stayed'
        exit 1
    }
    grep -q 'extra.txt' /tmp/remove.log || {
        echo 'FAIL: removal did not say why the folder stayed'
        exit 1
    }
    test -e /tmp/remove-elsewhere/remove-from-checkout.sh || {
        echo 'FAIL: the script run from another folder deleted itself'
        exit 1
    }
    test -f /etc/notrecode-approved-command/extra.txt || {
        echo 'FAIL: the extra file did not survive removal'
        exit 1
    }
    test -d /etc/notrecode-approved-command || {
        echo 'FAIL: the folder holding the extra file was removed'
        exit 1
    }
    test -f /tmp/removal-link-target || {
        echo 'FAIL: removal followed a link and deleted its target'
        exit 1
    }
    test ! -L /etc/notrecode-approved-command/approver.pub || {
        echo 'FAIL: the link was left behind'
        exit 1
    }
    test ! -e /usr/local/libexec/notrecode-approved-command
    test ! -e /usr/local/libexec/notrecode-approved-command-remove
    test ! -e /usr/local/libexec/notrecode-approved-command.public
    test ! -e /etc/systemd/system/notrecode-approved-command.socket
    test ! -e /etc/systemd/system/notrecode-approved-command.service
    test ! -e /run/notrecode-approved-command.sock
    test ! -e /usr/local/libexec || {
        echo 'FAIL: removal left /usr/local/libexec that the installer made'
        exit 1
    }
    rm -f /etc/notrecode-approved-command/extra.txt /tmp/removal-link-target
    rmdir /etc/notrecode-approved-command
    systemctl daemon-reload
    systemctl reset-failed >/dev/null 2>&1 || true
    if systemctl list-units --all --no-legend --no-pager | grep -q '^notrecode-approved-command'; then
        echo 'FAIL: a unit is still loaded'
        exit 1
    fi
    missing_active=$(systemctl is-active notrecode-approved-command.socket 2>/dev/null || true)
    missing_enabled=$(systemctl is-enabled notrecode-approved-command.socket 2>/dev/null || true)
    echo "missing unit: is-active=$missing_active is-enabled=$missing_enabled"
    case "$missing_active" in
    inactive | failed | unknown) ;;
    *)
        echo "FAIL: is-active for a missing unit printed $missing_active"
        exit 1
        ;;
    esac
    # A second removal, from a copy under its own name: it says there is nothing to remove.
    cp /src/install/remove.sh /tmp/remove-again.sh
    chmod 0755 /tmp/remove-again.sh
    sh /tmp/remove-again.sh > /tmp/remove-again.log 2>&1 || true
    sed 's/^/remove again: /' /tmp/remove-again.log
    grep -q 'nothing to remove' /tmp/remove-again.log || {
        echo 'FAIL: the second removal did not say there is nothing to remove'
        exit 1
    }
    # A dangling link counts as a target remove.sh has to take away, not as nothing to remove.
    ln -s /nonexistent /etc/systemd/system/notrecode-approved-command.service
    cp /src/install/remove.sh /tmp/remove-dangling.sh
    chmod 0755 /tmp/remove-dangling.sh
    sh /tmp/remove-dangling.sh > /tmp/remove-dangling.log 2>&1 || {
        echo 'FAIL: removing a dangling target failed'
        cat /tmp/remove-dangling.log
        exit 1
    }
    sed 's/^/remove dangling: /' /tmp/remove-dangling.log
    grep -q 'removed the approved-command helper' /tmp/remove-dangling.log || {
        echo 'FAIL: removal did not count a dangling link as present'
        exit 1
    }
    test ! -L /etc/systemd/system/notrecode-approved-command.service || {
        echo 'FAIL: the dangling link was left behind'
        exit 1
    }
    echo 'ok: removal kept unknown files, removed links as links, and a second removal said so'

    echo '--- 7. TERM during an install undoes everything and exits non-zero'
    SLOW_FOLDER=/home/demo/notrecode-approved-command-install.SLOW01
    rm -rf "$SLOW_FOLDER"
    copy_files "$SLOW_FOLDER"
    mkdir -p /tmp/slowbin
    cat > /tmp/slowbin/systemctl <<'SH'
#!/bin/sh
case "$*" in
*"enable --now notrecode-approved-command.socket"*)
    touch /tmp/systemctl-holding
    while [ ! -e /tmp/systemctl-release ]; do sleep 0.1; done
    ;;
esac
exit 0
SH
    chmod 0755 /tmp/slowbin/systemctl
    rm -f /tmp/systemctl-holding /tmp/systemctl-release
    PATH=/tmp/slowbin:$PATH sh "$SLOW_FOLDER/install.sh" --machine proof-machine --user demo --uid 4242 $UNITS > /tmp/slow-install.log 2>&1 &
    slow_pid=$!
    tries=0
    while [ ! -e /tmp/systemctl-holding ]; do
        tries=$((tries + 1))
        if [ "$tries" -gt 200 ]; then
            echo 'FAIL: the slow install never reached systemctl'
            cat /tmp/slow-install.log
            exit 1
        fi
        sleep 0.1
    done
    kill -TERM "$slow_pid"
    touch /tmp/systemctl-release
    set +e
    wait "$slow_pid"
    slow_status=$?
    set -e
    echo "TERM install status: $slow_status"
    test "$slow_status" -ne 0 || {
        echo 'FAIL: the interrupted install exited 0'
        exit 1
    }
    test "$slow_status" -eq 143 || {
        echo "FAIL: TERM gave status $slow_status, not 143"
        exit 1
    }
    test ! -e /etc/notrecode-approved-command || {
        echo 'FAIL: undo after TERM left the helper folder'
        exit 1
    }
    test ! -e /usr/local/libexec/notrecode-approved-command || {
        echo 'FAIL: undo after TERM left the helper'
        exit 1
    }
    test ! -e /etc/systemd/system/notrecode-approved-command.service || {
        echo 'FAIL: undo after TERM left the service unit'
        exit 1
    }
    test ! -e /usr/local/libexec/notrecode-approved-command-remove || {
        echo 'FAIL: undo after TERM left the removal program'
        exit 1
    }
    test ! -e /usr/local/libexec || {
        echo 'FAIL: undo after TERM left /usr/local/libexec that the installer made'
        exit 1
    }
    rm -rf "$SLOW_FOLDER"
    echo 'ok: TERM during install undid everything and exited 143'

    echo '--- 8. the files under /etc and /usr/local are what they were'
    listing > /tmp/after.txt
    if ! diff -u /tmp/before.txt /tmp/after.txt; then
        echo 'FAIL: the file lists differ'
        exit 1
    fi
    echo "ok: $(wc -l < /tmp/before.txt) paths, identical before the install and after the removal"

    echo '--- 9. /usr/local/libexec present before the install stays after removal'
    mkdir -p /usr/local/libexec
    chown root:root /usr/local/libexec
    chmod 0755 /usr/local/libexec
    listing > /tmp/present-before.txt
    rm -rf "$FOLDER"
    copy_files "$FOLDER"
    if ! sh /tmp/printed-folder.sh > /tmp/present-install.log 2>&1; then
        echo 'FAIL: the printed command failed with /usr/local/libexec present'
        cat /tmp/present-install.log
        exit 1
    fi
    test -x /usr/local/libexec/notrecode-approved-command || {
        echo 'FAIL: the helper was not installed with /usr/local/libexec present'
        exit 1
    }
    test ! -e "$FOLDER" || {
        echo 'FAIL: the printed command left the private folder'
        exit 1
    }
    /usr/local/libexec/notrecode-approved-command-remove > /tmp/present-remove.log 2>&1 || {
        echo 'FAIL: removal failed with /usr/local/libexec present'
        cat /tmp/present-remove.log
        exit 1
    }
    test -d /usr/local/libexec || {
        echo 'FAIL: removal took away /usr/local/libexec that was there before'
        exit 1
    }
    test ! -e /etc/notrecode-approved-command
    test ! -e /usr/local/libexec/notrecode-approved-command
    listing > /tmp/present-after.txt
    if ! diff -u /tmp/present-before.txt /tmp/present-after.txt; then
        echo 'FAIL: the file lists differ with /usr/local/libexec present before'
        exit 1
    fi
    echo 'ok: /usr/local/libexec present before the install stayed in place'

    echo '--- 10. a leftover with only the helper is removable'
    LEFTOVER=/home/demo/notrecode-approved-command-install.LEFTOVER
    rm -rf "$LEFTOVER"
    copy_files "$LEFTOVER"
    cp /src/out/notrecode-approved-command /usr/local/libexec/notrecode-approved-command
    chown root:root /usr/local/libexec/notrecode-approved-command
    chmod 0755 /usr/local/libexec/notrecode-approved-command
    test ! -e /usr/local/libexec/notrecode-approved-command-remove
    if sh "$LEFTOVER/install.sh" --machine proof-machine --user demo --uid 4242 $UNITS > /tmp/leftover-install.log 2>&1; then
        echo 'FAIL: install accepted a leftover helper'
        exit 1
    fi
    sed 's/^/leftover install: /' /tmp/leftover-install.log
    grep -q 'already exists' /tmp/leftover-install.log || {
        echo 'FAIL: the refusal did not name an existing target'
        exit 1
    }
    grep -q '/usr/local/libexec/notrecode-approved-command-remove' /tmp/leftover-install.log || {
        echo 'FAIL: the refusal did not name the removal program'
        exit 1
    }
    test -x /usr/local/libexec/notrecode-approved-command-remove || {
        echo 'FAIL: the refusal named a removal program that was never put in place'
        exit 1
    }
    /usr/local/libexec/notrecode-approved-command-remove > /tmp/leftover-remove.log 2>&1 || {
        echo 'FAIL: removing the leftover helper failed'
        cat /tmp/leftover-remove.log
        exit 1
    }
    sed 's/^/leftover remove: /' /tmp/leftover-remove.log
    grep -q 'removed the approved-command helper' /tmp/leftover-remove.log || {
        echo 'FAIL: removing the leftover did not report removal'
        exit 1
    }
    test ! -e /usr/local/libexec/notrecode-approved-command || {
        echo 'FAIL: the leftover helper survived removal'
        exit 1
    }
    test ! -e /usr/local/libexec/notrecode-approved-command-remove || {
        echo 'FAIL: the removal program survived its own removal'
        exit 1
    }
    test ! -e /etc/notrecode-approved-command || {
        echo 'FAIL: the leftover removal left the helper folder'
        exit 1
    }
    rm -rf "$LEFTOVER"
    echo 'ok: a leftover with only the helper was refused, got the removal program, and was removed'
    echo 'PROOF: every step held'
    exit 0
fi

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
PLUGIN=$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)
SUFFIX=$$
IMAGE="approved-command-test-image-$SUFFIX"
CONTAINER="approved-command-test-proof-$SUFFIX"
WORK=$(mktemp -d "${TMPDIR:-/tmp}/approved-command-test-proof.XXXXXX")

cleanup() {
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
    docker rmi -f "$IMAGE" >/dev/null 2>&1 || true
    rm -rf "$WORK"
}
trap cleanup EXIT INT TERM

cat > "$WORK/Dockerfile" <<'DOCKERFILE'
FROM golang:1.24-bookworm AS build
WORKDIR /src/native
COPY native /src/native
RUN CGO_ENABLED=0 GOOS=linux go build -trimpath -ldflags='-s -w' -o /out/notrecode-approved-command .

FROM golang:1.24-bookworm
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends systemd systemd-sysv dbus python3 openssl sudo ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/notrecode-approved-command /src/out/notrecode-approved-command
COPY install /src/install
COPY native/systemd /src/native/systemd
RUN chmod 0755 /src/out/notrecode-approved-command \
 && useradd --create-home --uid 4242 --shell /bin/sh demo \
 && printf '[Unit]\nDescription=Demo service\n[Service]\nExecStart=/bin/sleep 300\n' > /etc/systemd/system/demo.service
DOCKERFILE

echo "Proof: building throwaway image $IMAGE"
if ! docker build -t "$IMAGE" -f "$WORK/Dockerfile" "$PLUGIN" > "$WORK/build.log" 2>&1; then
    echo 'Image build failed:'
    cat "$WORK/build.log"
    exit 1
fi
echo "Proof: starting systemd container $CONTAINER (no host path mounted)"
docker run -d --privileged --name "$CONTAINER" "$IMAGE" /sbin/init > /dev/null

i=0
while :; do
    state=$(docker exec "$CONTAINER" systemctl is-system-running 2>/dev/null || true)
    case $state in
    running | degraded) break ;;
    esac
    i=$((i + 1))
    if [ "$i" -gt 150 ]; then
        echo "systemd did not become ready (state: $state)"
        exit 1
    fi
    sleep 0.2
done

# The container has no Node: print the exact command from the plugin's module outside and copy it in.
NODE=${NODE:-node}
if ! command -v "$NODE" >/dev/null 2>&1; then
    echo "Proof: node is needed on this host (outside the container) to print the command from the plugin's module; put it in PATH or set NODE"
    exit 1
fi
manifest=$(docker exec "$CONTAINER" sh /src/install/test/container-proof.sh --prepare)
set -f
set -- $manifest
if [ $# -lt 5 ]; then
    echo "Proof: the container printed no command fields: $manifest"
    exit 1
fi
machine=$1
user=$2
uid=$3
services=$4
shift 4
if ! "$NODE" "$PLUGIN/install/test/printed-command.ts" "$FOLDER" "$machine" "$user" "$uid" "$services" "$@" > "$WORK/printed-folder.sh"; then
    echo 'Proof: could not print the install command'
    exit 1
fi
if ! "$NODE" "$PLUGIN/install/test/printed-command.ts" "$TAMPERED" "$machine" "$user" "$uid" "$services" "$@" > "$WORK/printed-tampered.sh"; then
    echo 'Proof: could not print the tampered install command'
    exit 1
fi
set +f
docker cp "$WORK/printed-folder.sh" "$CONTAINER:/tmp/printed-folder.sh" > /dev/null
docker cp "$WORK/printed-tampered.sh" "$CONTAINER:/tmp/printed-tampered.sh" > /dev/null

docker exec "$CONTAINER" sh /src/install/test/container-proof.sh --inside
