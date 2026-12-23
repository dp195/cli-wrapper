#!/bin/sh
# Optionally installs the claude / codex CLIs into the container on start, then runs the
# server. Installs land in the persistent home volume, so each happens once; set
# INSTALL_CLAUDE / INSTALL_CODEX to true/1/yes. Pin a version with CLAUDE_PACKAGE /
# CODEX_PACKAGE (e.g. CODEX_PACKAGE=@openai/codex@0.167.0). Prefer to do it by hand instead?
#   docker exec -it <container> npm install -g @anthropic-ai/claude-code @openai/codex
# A CLI already baked into the image at build time counts as installed and is left alone.

# docker-compose passes optional vars through as empty strings when the host hasn't set
# them; an empty-but-set proxy or token can confuse the CLIs, so drop those.
for v in CLAUDE_CODE_OAUTH_TOKEN OPENAI_API_KEY HTTPS_PROXY https_proxy HTTP_PROXY http_proxy NO_PROXY no_proxy; do
  eval "val=\${$v-unset}"
  if [ -z "$val" ]; then unset "$v"; fi
done

install_if_wanted() {
  flag=$1; bin=$2; pkg=$3
  case "$flag" in true | 1 | yes) ;; *) return 0 ;; esac
  if command -v "$bin" >/dev/null 2>&1; then return 0; fi
  echo "[entrypoint] installing $pkg ..."
  npm install -g "$pkg" || echo "[entrypoint] WARNING: failed to install $pkg; continuing without it" >&2
}

install_if_wanted "${INSTALL_CLAUDE:-false}" claude "${CLAUDE_PACKAGE:-@anthropic-ai/claude-code}"
install_if_wanted "${INSTALL_CODEX:-false}" codex "${CODEX_PACKAGE:-@openai/codex}"

for bin in claude codex; do
  if command -v "$bin" >/dev/null 2>&1; then
    echo "[entrypoint] $bin: $("$bin" --version 2>/dev/null | head -1)"
  else
    echo "[entrypoint] $bin: not installed"
  fi
done

exec "$@"
