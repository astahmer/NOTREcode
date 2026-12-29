#!/bin/sh
# Installs the NOTREcode approved-command helper on this machine.
#
# Run it as root, from the private folder it came in, the way `notre approved-command prepare` printed the command:
#
#   sudo sh install.sh --machine box --user alex --uid 1000 --unit nginx.service
#
# It refuses when anything it would write is already there, and undoes everything it did when any step fails. It touches
# no other file: no sudo, no PAM, no password, no group.
set -eu
umask 022

HERE=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

HELPER_SOURCE=$HERE/notrecode-approved-command
UNIT_SOURCE=$HERE/notrecode-approved-command.service
SOCKET_SOURCE=$HERE/notrecode-approved-command.socket
APPROVER_SOURCE=$HERE/approver.pub
REMOVE_SOURCE=$HERE/remove.sh

LIBEXEC=/usr/local/libexec
HELPER=/usr/local/libexec/notrecode-approved-command
REMOVE=/usr/local/libexec/notrecode-approved-command-remove
ROOT=/etc/notrecode-approved-command
PUBLIC=/usr/local/libexec/notrecode-approved-command.public
PUBLIC_NEW=/usr/local/libexec/notrecode-approved-command.public.new
SOCKET=/run/notrecode-approved-command.sock
UNIT=/etc/systemd/system/notrecode-approved-command.service
SOCKET_UNIT=/etc/systemd/system/notrecode-approved-command.socket

usage() {
    printf '%s\n' \
        "usage: sudo sh install.sh --machine <name> --user <name> --uid <n> --unit <x.service>..." \
        '' \
        'Installs the NOTREcode approved-command helper, its two systemd units and its approver key, then starts the socket.' \
        'It refuses when any of them is already there: run /usr/local/libexec/notrecode-approved-command-remove first.' >&2
    exit 2
}

die() {
    printf 'install.sh: %s\n' "$1" >&2
    exit 1
}

check_folder() {
    folder=$1
    if [ -L "$folder" ]; then
        die "$folder is a symbolic link; it must be a real folder owned by root and not writable by group or others. Remove the link and make a real folder there (sudo rm '$folder' && sudo mkdir -m 0755 '$folder'), then run this again"
    fi
    if [ ! -d "$folder" ]; then
        die "$folder is not a folder; it must be a real folder owned by root and not writable by group or others"
    fi
    owner=$(stat -c '%u' -- "$folder") || die "could not inspect $folder"
    mode=$(stat -c '%a' -- "$folder") || die "could not inspect $folder"
    if [ "$owner" != 0 ]; then
        die "$folder is owned by uid $owner, not root; change it with sudo chown root:root '$folder', then run this again"
    fi
    if [ $((0$mode & 022)) -ne 0 ]; then
        die "$folder is writable by group or others (mode $mode); remove that with sudo chmod go-w '$folder', then run this again"
    fi
}

machine=
user=
uid=
units=

while [ $# -gt 0 ]; do
    case $1 in
    --machine)
        [ $# -ge 2 ] || die '--machine needs a value'
        machine=$2
        shift 2
        ;;
    --user)
        [ $# -ge 2 ] || die '--user needs a value'
        user=$2
        shift 2
        ;;
    --uid)
        [ $# -ge 2 ] || die '--uid needs a value'
        uid=$2
        shift 2
        ;;
    --unit)
        [ $# -ge 2 ] || die '--unit needs a value'
        units="$units $2"
        shift 2
        ;;
    -h | --help)
        usage
        ;;
    *)
        die "unknown argument $1; run with --help"
        ;;
    esac
done

[ -n "$machine" ] || usage
[ -n "$user" ] || usage
[ -n "$uid" ] || usage
[ -n "$units" ] || usage

[ "$(id -u)" -eq 0 ] || die 'run it as root: sudo sh install.sh --machine <name> --user <name> --uid <n> --unit <x.service>...'
[ -d /run/systemd/system ] || die 'this machine does not run systemd, and the helper is started by a systemd socket'

for source in "$HELPER_SOURCE" "$UNIT_SOURCE" "$SOCKET_SOURCE" "$APPROVER_SOURCE" "$REMOVE_SOURCE"; do
    [ -f "$source" ] || die "$source is missing: run the whole command that approvedCommand.prepare printed, from its folder"
done

check_folder /
check_folder /usr
check_folder /usr/local
if [ -e "$LIBEXEC" ] || [ -L "$LIBEXEC" ]; then
    check_folder "$LIBEXEC"
fi
check_folder /etc
check_folder /etc/systemd
check_folder /etc/systemd/system

case $machine in
'' | [!a-z0-9]* | *[!a-z0-9-]*)
    die "--machine $machine is not a machine name: lower-case letters, digits and -, starting with a letter or digit"
    ;;
esac
[ "${#machine}" -le 63 ] || die "--machine $machine is longer than 63 characters"

case $user in
'' | [!A-Za-z_]* | *[!A-Za-z0-9_.-]*)
    die "--user $user is not a plain user name: the account that asks this helper"
    ;;
esac

case $uid in
'' | *[!0-9]*) die "--uid $uid is not a number" ;;
esac
[ "$uid" -ne 0 ] || die '--uid 0 is root: the helper takes the ordinary account that asks, never root'

account_uid=$(id -u "$user" 2>/dev/null || true)
[ -n "$account_uid" ] || die "--user $user does not exist on this machine"
[ "$account_uid" = "$uid" ] || die "--uid $uid is not $user's uid ($account_uid) on this machine"

existing=
for target in "$ROOT" "$HELPER" "$REMOVE" "$UNIT" "$SOCKET_UNIT" "$SOCKET" "$PUBLIC" "$PUBLIC_NEW"; do
    if [ -e "$target" ] || [ -L "$target" ]; then
        existing=$target
        break
    fi
done
if [ -n "$existing" ]; then
    # A leftover from an earlier cut may hold only $HELPER, with $REMOVE never copied; put the removal program
    # in place so the refusal's next step exists.
    if [ ! -e "$REMOVE" ] && [ ! -L "$REMOVE" ] && [ -d "$LIBEXEC" ] && [ ! -L "$LIBEXEC" ]; then
        cp "$REMOVE_SOURCE" "$REMOVE"
        chown root:root "$REMOVE"
        chmod 0755 "$REMOVE"
    fi
    die "$existing already exists: run $REMOVE first, then this again"
fi

init_args=
for unit in $units; do
    case $unit in
    *.service) base=${unit%.service} ;;
    *) die "--unit $unit is not a systemd service name (it must end in .service)" ;;
    esac
    case $base in
    '' | [!A-Za-z0-9]* | *[!A-Za-z0-9@._-]*)
        die "--unit $unit is not a plain service name: letters, digits, @, ., _ and -"
        ;;
    esac
    [ "${#base}" -le 121 ] || die "--unit $unit is too long"
    init_args="$init_args --unit $unit"
done

finished=0
created_libexec=0

undo() {
    status=$?
    signal=${1:-}
    trap - EXIT HUP INT TERM
    if [ -n "$signal" ]; then status=$signal; fi
    if [ "$finished" -eq 0 ]; then
        if [ "$status" -eq 0 ]; then status=1; fi
        printf 'install.sh: undoing everything it did\n' >&2
        systemctl disable --now notrecode-approved-command.socket >/dev/null 2>&1 || true
        systemctl stop notrecode-approved-command.service >/dev/null 2>&1 || true
        rm -f "$UNIT" "$SOCKET_UNIT" "$HELPER" "$REMOVE" "$SOCKET" "$PUBLIC" "$PUBLIC_NEW"
        if [ -L "$ROOT" ]; then
            rm -f -- "$ROOT"
        elif [ -d "$ROOT" ]; then
            for name in config.json approver.pub helper.key libexec-created; do
                path=$ROOT/$name
                if [ -L "$path" ] || [ -f "$path" ]; then
                    rm -f -- "$path"
                fi
            done
            if ! rmdir -- "$ROOT" 2>/dev/null && [ -d "$ROOT" ]; then
                leftovers=$(ls -A -- "$ROOT" 2>/dev/null | tr '\n' ' ')
                printf 'install.sh: kept folder %s: it still holds files the installer did not create (%s)\n' "$ROOT" "$leftovers" >&2
            fi
        elif [ -e "$ROOT" ]; then
            rm -f -- "$ROOT"
        fi
        if [ "$created_libexec" -eq 1 ]; then
            rmdir "$LIBEXEC" 2>/dev/null || true
        fi
        systemctl daemon-reload >/dev/null 2>&1 || true
    fi
    exit "$status"
}
trap undo EXIT
trap 'undo 129' HUP
trap 'undo 130' INT
trap 'undo 143' TERM

if [ ! -d "$LIBEXEC" ]; then
    created_libexec=1
    mkdir -p "$LIBEXEC"
fi
cp "$REMOVE_SOURCE" "$REMOVE"
chown root:root "$REMOVE"
chmod 0755 "$REMOVE"

cp "$HELPER_SOURCE" "$HELPER"
chown root:root "$HELPER"
chmod 0755 "$HELPER"

codes=$("$HELPER" init --machine "$machine" --uid "$uid" --approver "$APPROVER_SOURCE" $init_args)

if [ "$created_libexec" -eq 1 ]; then
    : > "$ROOT/libexec-created"
    chown root:root "$ROOT/libexec-created"
    chmod 0600 "$ROOT/libexec-created"
fi

cp "$UNIT_SOURCE" "$UNIT"
chown root:root "$UNIT"
chmod 0644 "$UNIT"
cp "$SOCKET_SOURCE" "$SOCKET_UNIT"
chown root:root "$SOCKET_UNIT"
chmod 0644 "$SOCKET_UNIT"

systemctl daemon-reload
systemctl enable --now notrecode-approved-command.socket

# What everyone may read: the three codes, the machine's name and the services. It holds no secret. It comes last and
# in one step, so the file being there means the install was completed; whether the socket
# runs now is a question for systemctl.
{
    printf '%s\n' "$codes"
    printf 'machine: %s\n' "$machine"
    for unit in $units; do printf 'unit: %s\n' "$unit"; done
} > "$PUBLIC_NEW"
chown root:root "$PUBLIC_NEW"
chmod 0644 "$PUBLIC_NEW"
sync "$PUBLIC_NEW"
mv "$PUBLIC_NEW" "$PUBLIC"

finished=1
printf '%s\n' "$codes"
printf '%s\n' '' \
    'The helper is installed and its socket runs.' \
    "Compare 'approver-key' above with the code the Mac printed, and add the machine there with 'machine-public-key'." \
    "To remove it again: sudo $REMOVE"
