#!/usr/bin/env bash
# Prepare a home for the v1 ZAO Fractal bot. It never starts or enables it.
# No root needed. Safe to run again. It never writes into the data folder.
set -euo pipefail
umask 077

V1_REPO=https://github.com/bettercallzaal/fractalbotapril2026.git
V1_COMMIT=2b6ef75de61a7aadcc38a0aa234ccdf9b46c4997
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
command -v git >/dev/null || refuse "git is not installed."
command -v python3 >/dev/null || refuse "python3 is not installed."
python3 -c 'import sys, venv; sys.exit(sys.version_info[:2] != (3, 12))' ||
  refuse "python3 must be version 3.12 with the venv module."
if systemctl --user is-active --quiet "$UNIT" 2>/dev/null; then
  refuse "the bot is running. Stop it first: systemctl --user stop zao-fractal-v1"
fi

mkdir -p "$HOME_DIR/data" "$HOME_DIR/lib" "$HOME_DIR/logs"
chmod 700 "$HOME_DIR" "$HOME_DIR/data" "$HOME_DIR/lib" "$HOME_DIR/logs"

# Code at the pinned commit, without the repo's out-of-date data/ folder.
CODE=$HOME_DIR/code
# Remove our link first so git can never write through it into live data.
if [ -L "$CODE/data" ]; then
  rm "$CODE/data"
fi
if [ -e "$CODE/data" ]; then
  refuse "$CODE/data is a real folder. Move its files to $HOME_DIR/data first."
fi
[ -d "$CODE/.git" ] || git init --quiet "$CODE"
git -C "$CODE" sparse-checkout set --no-cone '/*' '!/data/'
if ! git -C "$CODE" cat-file -e "$V1_COMMIT^{commit}" 2>/dev/null; then
  git -C "$CODE" fetch --quiet --depth 1 "$V1_REPO" "$V1_COMMIT" ||
    refuse "could not download the v1 code from GitHub."
fi
git -C "$CODE" checkout --quiet --force --detach "$V1_COMMIT"
[ ! -e "$CODE/data" ] || refuse "the repo data folder was checked out. Stopping."
ln -s ../data "$CODE/data"
if [ -e "$CODE/.env" ] && [ ! -L "$CODE/.env" ]; then
  refuse "$CODE/.env is a real file. Move it to $HOME_DIR/bot.env first."
fi
ln -sfn ../bot.env "$CODE/.env"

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

# Code that cannot load must be found now, not after the old bot is stopped.
LD_LIBRARY_PATH=$HOME_DIR/lib "$VENV/bin/python" "$SRC/check_load.py" "$CODE" >/dev/null 2>"$HOME_DIR/logs/load-check.log" || {
  grep '^zao-fractal-v1:' "$HOME_DIR/logs/load-check.log" >&2 ||
    refuse "the v1 code cannot start. See $HOME_DIR/logs/load-check.log"
  refuse "do not stop the old bot. Ask for help with the message above."
}

cp "$SRC/guard.py" "$SRC/launch.py" "$HOME_DIR/"

# Settings and live data must be in place before the service is installed.
"$VENV/bin/python" "$HOME_DIR/guard.py" "$HOME_DIR"

mkdir -p "$UNIT_DIR"
cp "$SRC/$UNIT" "$UNIT_DIR/$UNIT"
systemctl --user daemon-reload 2>/dev/null ||
  echo "zao-fractal-v1: note: run 'systemctl --user daemon-reload' from a normal login."

cat <<DONE

Ready. The bot is NOT running and was not set to start.

1. Only after the old bot is stopped, create the marker:
   touch $HOME_DIR/OLD-BOT-STOPPED
2. Start it (this also makes it start after a reboot):
   systemctl --user enable --now zao-fractal-v1
DONE
