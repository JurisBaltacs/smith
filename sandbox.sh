#!/usr/bin/env bash
# Run smith inside a Docker container that can only touch one directory.
#
#   ./sandbox.sh [workspace-dir]     (default: the smith repo itself)
#
# What the container can see:
#   /work   the workspace, read-write: the ONLY host path it can change
#   /smith  the smith source, read-only (the code that runs cannot be edited
#           while it runs)
# Everything else is the image's own files, discarded on exit. The root
# filesystem is read-only, the user is you (not root) and all capabilities are
# dropped. The network is open, because the model API needs it.
set -euo pipefail

smith_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
workspace="$(cd "${1:-$smith_dir}" && pwd)"
image=smith-sandbox

docker build -q -t "$image" "$smith_dir" >/dev/null

args=(
  run --rm -i
  --user "$(id -u):$(id -g)"
  --cap-drop ALL --security-opt no-new-privileges
  --read-only
  --tmpfs /tmp
  --tmpfs /home/sandbox:rw,mode=1777
  -v "$workspace":/work
  -v "$smith_dir":/smith:ro
)

# The model could run `node` or `git` to rewrite hooks that later run on the
# host (e.g. at your next `git commit`), so hooks are read-only.
[ -t 0 ] && args+=(-t)
[ -d "$workspace/.git/hooks" ] && args+=(-v "$workspace/.git/hooks":/work/.git/hooks:ro)

# Settings come in as environment variables. The .env file itself is hidden,
# so code in the container cannot read it from disk.
[ -f "$workspace/.env" ] && args+=(-v /dev/null:/work/.env:ro)
for env_file in "$smith_dir/.env" "$workspace/.env"; do
  [ -f "$env_file" ] && args+=(--env-file "$env_file")
done
[ -f "$smith_dir/.env" ] && [ "$smith_dir" != "$workspace" ] && args+=(-v /dev/null:/smith/.env:ro)

# Pass through variables set in your shell, and a git identity for commits.
for name in API_KEY OPENAI_API_KEY BASE_URL MODEL APPROVAL_MODE MAX_STEPS CONTEXT_WINDOW \
            GIT_AUTHOR_NAME GIT_AUTHOR_EMAIL GIT_COMMITTER_NAME GIT_COMMITTER_EMAIL; do
  [ -n "${!name:-}" ] && args+=(-e "$name")
done

# SMITH_SANDBOX_CMD runs a shell command in the container instead of smith
# (used to test the isolation).
if [ -n "${SMITH_SANDBOX_CMD:-}" ]; then
  exec docker "${args[@]}" "$image" bash -c "$SMITH_SANDBOX_CMD"
fi
exec docker "${args[@]}" "$image" node /smith/src/index.js
