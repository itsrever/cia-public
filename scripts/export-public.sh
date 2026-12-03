#!/usr/bin/env bash
# Make a copy of this repository that is safe to publish: the files of one commit,
# with none of the git history. (Earlier commits may hold data you don't want
# public even after the files were cleaned; a plain "make the repo public" or a
# normal push would publish those commits too.)
#
#   scripts/export-public.sh ../cia-public            # snapshot of HEAD
#   scripts/export-public.sh ../cia-public my-branch  # snapshot of another ref
#
# Then create an EMPTY repository on your git host and push the new folder:
#   cd ../cia-public && git remote add origin <url> && git push -u origin main
set -euo pipefail

dest="${1:?usage: scripts/export-public.sh <new-directory> [ref]}"
ref="${2:-HEAD}"
root="$(git rev-parse --show-toplevel)"

if [ -e "$dest" ] && [ -n "$(ls -A "$dest" 2>/dev/null)" ]; then
  echo "error: $dest exists and is not empty" >&2
  exit 1
fi
if [ -n "$(git -C "$root" status --porcelain)" ] && [ "$ref" = "HEAD" ]; then
  echo "note: uncommitted changes are NOT included (the snapshot is of the last commit)." >&2
fi

mkdir -p "$dest"
git -C "$root" archive "$ref" | tar -x -C "$dest"

# Last line of defence: refuse to finish if anything that looks like a secret,
# a cloud hostname or a private address is in the snapshot.
pattern='sk-ant-[A-Za-z0-9_-]{8,}|AKIA[0-9A-Z]{16}|BEGIN [A-Z ]*PRIVATE KEY|[a-z0-9.-]+\.rds\.amazonaws\.com|postgres(ql)?://[^:@/ ]+:[^@/ ]+@[a-z0-9]'
allow='user:password@|user:pass@|readonly_user:pw@|@localhost[:/]'
if hits="$(grep -rnIE "$pattern" "$dest" --exclude=bun.lock --exclude=export-public.sh | grep -vE "$allow")"; then
  echo "error: possible secrets in the snapshot. Fix them, commit, and run again:" >&2
  echo "$hits" >&2
  rm -rf "$dest"
  exit 1
fi

git -C "$dest" init -q -b main
git -C "$dest" add -A
git -C "$dest" commit -q -m "CIA: Carrier Invoice Audit"
echo "Clean snapshot of $ref in $dest ($(git -C "$dest" ls-files | wc -l | tr -d ' ') files, 1 commit, no history)."
