#!/usr/bin/env bash
# Prepare a home for the v1 ZAO Fractal bot, using the code in your backup.
# It never starts or enables it. No root needed. Safe to run again. It never
# overwrites live data and never writes into the backup.
#
# usage: setup.sh BACKUP_FOLDER
set -euo pipefail
umask 077

PIP_URL=https://files.pythonhosted.org/packages/81/58/267b69da183283de67d6f1567dca30b7725f556a5a96451a096e426097e4/pip-26.3.1-py3-none-any.whl
PIP_SHA256=5a08f47025d7d2502ca1434017098ba9ad26ab253cbfde8065aa4accc0d22afb

SRC=$(cd "$(dirname "$0")" && pwd)
HOME_DIR=$HOME/zao-fractal-v1
UNIT=zao-fractal-v1.service
UNIT_DIR=$HOME/.config/systemd/user

refuse() {
  printf 'zao-fractal-v1: REFUSED: %s\n' "$1" >&2
  exit 1
}

[ "$(id -u)" != 0 ] || refuse "run this as the normal user, not root."
[ $# = 1 ] || refuse "give the unpacked backup folder: bash setup.sh ~/panel-backup"
BACKUP=$1
command -v python3 >/dev/null || refuse "python3 is not installed."
python3 -c 'import sys, venv; sys.exit(sys.version_info[:2] != (3, 12))' ||
  refuse "python3 must be version 3.12 with the venv module."
if systemctl --user is-active --quiet "$UNIT" 2>/dev/null; then
  refuse "the bot is running. Stop it first: systemctl --user stop zao-fractal-v1"
fi

mkdir -p "$HOME_DIR/data" "$HOME_DIR/lib" "$HOME_DIR/logs" "$HOME_DIR/backups"
chmod 700 "$HOME_DIR" "$HOME_DIR/data" "$HOME_DIR/lib" "$HOME_DIR/logs" "$HOME_DIR/backups"

# Own Python environment. Ubuntu ships venv without ensurepip, so create it
# without pip and run one checksum-verified pip wheel to install the rest.
VENV=$HOME_DIR/venv
STAMP=$VENV/.installed
WANT=$(python3 -c 'import hashlib, sys; print(hashlib.sha256(open(sys.argv[1], "rb").read()).hexdigest())' "$SRC/requirements.lock")
if [ ! -x "$VENV/bin/python" ] || [ "$(cat "$STAMP" 2>/dev/null || true)" != "$WANT" ]; then
  python3 -m venv --clear --without-pip "$VENV"
  WHEEL=$VENV/${PIP_URL##*/}
  python3 "$SRC/fetch_pip.py" "$PIP_URL" "$PIP_SHA256" "$WHEEL"
  "$VENV/bin/python" "$WHEEL/pip" install --quiet --no-cache-dir \
    --disable-pip-version-check --require-hashes --only-binary=:all: \
    -r "$SRC/requirements.lock" || refuse "installing the Python packages failed."
  rm "$WHEEL"
  printf '%s\n' "$WANT" >"$STAMP"
fi

# v1 loads the Opus audio library at start and crashes without it.
opus_ok() {
  LD_LIBRARY_PATH=$HOME_DIR/lib python3 -c 'import ctypes; ctypes.CDLL("libopus.so.0")' 2>/dev/null
}
if ! opus_ok && command -v apt-get >/dev/null; then
  # Unpack Ubuntu's own package into our folder. No root needed.
  TMP=$(mktemp -d "$HOME_DIR/tmp.XXXXXX")
  if (cd "$TMP" && apt-get download libopus0 >/dev/null 2>&1) &&
    dpkg-deb -x "$TMP"/libopus0_*.deb "$TMP/root"; then
    cp -P "$TMP"/root/usr/lib/*/libopus.so.0* "$HOME_DIR/lib/"
  fi
  rm -r "$TMP"
fi
opus_ok || refuse "the Opus library is missing. An admin must run: sudo apt install libopus0"
command -v ffmpeg >/dev/null ||
  echo "zao-fractal-v1: note: ffmpeg is not installed, so the voice chime will not play."

# The code that really runs is in the backup. Copy it aside, check it, and only
# then put it in place. A refusal leaves any earlier code as it was.
"$VENV/bin/python" "$SRC/stage_code.py" copy "$BACKUP" "$HOME_DIR"
"$VENV/bin/python" "$SRC/stage_code.py" requirements "$HOME_DIR/code.new" "$SRC/requirements.lock"
# Try loading it from a throwaway copy that has no key file, with an empty
# environment and a temporary HOME.
CHECK=$(mktemp -d "${TMPDIR:-/tmp}/zao-check.XXXXXX")
trap 'rm -rf "$CHECK"' EXIT
mkdir "$CHECK/home"
cp -R "$HOME_DIR/code.new" "$CHECK/code"
env -i HOME="$CHECK/home" PATH=/usr/bin:/bin LD_LIBRARY_PATH="$HOME_DIR/lib" \
  "$VENV/bin/python" -I "$SRC/check_load.py" "$CHECK/code" "$HOME_DIR/bot.env" ||
  refuse "do not stop the old bot. Ask for help with the message above."
"$VENV/bin/python" "$SRC/stage_code.py" swap "$HOME_DIR"
"$VENV/bin/python" "$SRC/stage_code.py" data "$BACKUP" "$HOME_DIR"

cp "$SRC/guard.py" "$SRC/launch.py" "$HOME_DIR/"

# Settings and live data must be in place before the service is installed.
"$VENV/bin/python" "$HOME_DIR/guard.py" "$HOME_DIR"

mkdir -p "$UNIT_DIR"
cp "$SRC/$UNIT" "$UNIT_DIR/$UNIT"
systemctl --user daemon-reload ||
  refuse "systemd did not reload, so the bot cannot be started yet. Log in to the server directly as this user and run setup again."

cat <<DONE

Ready. The bot is NOT running and was not set to start.

1. Only after the old bot is stopped, create the marker:
   touch $HOME_DIR/OLD-BOT-STOPPED
2. Start it (this also makes it start after a reboot):
   systemctl --user enable --now zao-fractal-v1
DONE
