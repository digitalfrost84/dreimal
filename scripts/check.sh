#!/usr/bin/env bash
# Unified fast verification gate for Dreimal (Single Source of Truth for pre-push & CI).
# Usage:
#   ./scripts/check.sh          # Fast gate: shell/JS syntax, TypeScript, core/security/plugin tests, secret scan
#   ./scripts/check.sh --all    # Full sweep: includes all Playwright/Chromium E2E tests
set -euo pipefail

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "${ROOT_DIR}"

RUN_ALL=0
for arg in "$@"; do
  case "${arg}" in
    --all) RUN_ALL=1 ;;
    *) echo "Unknown option: ${arg}" >&2; exit 2 ;;
  esac
done

echo "[1/4] Shell syntax check"
mapfile -t SH_FILES < <(git ls-files '*.sh' .githooks/pre-push 2>/dev/null || true)
if [[ ${#SH_FILES[@]} -eq 0 ]]; then
  SH_FILES=(scripts/check.sh .githooks/pre-push)
fi
bash -n "${SH_FILES[@]}"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -S warning "${SH_FILES[@]}"
fi

echo "[2/4] TypeScript strict check"
npx --no-install tsc --noEmit

echo "[3/4] Automated tests"
if [[ "${RUN_ALL}" -eq 1 ]]; then
  node --test test/*.test.ts packages/openclaw-dreimal/test/plugin.test.ts
else
  node --test \
    test/meta-auth.test.ts \
    test/init-profile.test.ts \
    test/server.test.ts \
    test/tls-pinning.test.ts \
    test/dictation.test.ts \
    test/link-preview.test.ts \
    test/clean-links.test.ts \
    test/themes.test.ts \
    test/text-format.test.ts \
    test/emoji.test.ts \
    test/word-predict.test.ts \
    test/remote-message-mutations.test.ts \
    packages/openclaw-dreimal/test/plugin.test.ts
fi

echo "[4/4] Tracked secret scan"
SECRET_PATTERN='(AKIA[0-9A-Z]{16}|ghp_[A-Za-z0-9]{36}|github_pat_[A-Za-z0-9_]{22,}|sk-(proj-|ant-)[A-Za-z0-9_-]{20,}|-----BEGIN (RSA|EC|OPENSSH|PRIVATE) KEY-----)'
if git grep -I -n -E "${SECRET_PATTERN}" -- . ':!scripts/check.sh' ':!.githooks/pre-push' ':!test/' ':!packages/*/test/'; then
  echo "FAIL: potential secret literal found in tracked files" >&2
  exit 1
fi

echo "ALL CHECKS PASSED"
