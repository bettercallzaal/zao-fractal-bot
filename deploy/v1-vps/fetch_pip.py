"""Download one file and keep it only if its sha256 matches.

usage: fetch_pip.py URL SHA256 DEST
"""

import hashlib
import sys
import urllib.request


def main(url, expected, dest):
    with urllib.request.urlopen(url, timeout=60) as response:
        body = response.read()
    if hashlib.sha256(body).hexdigest() != expected:
        print("zao-fractal-v1: REFUSED: the pip download failed its checksum.",
              file=sys.stderr)
        return 1
    with open(dest, "wb") as handle:
        handle.write(body)
    return 0


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:4]))
