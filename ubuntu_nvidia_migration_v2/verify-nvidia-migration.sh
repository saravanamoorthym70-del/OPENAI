#!/usr/bin/env bash
# Verification Script for ULTRON NVIDIA Provider Migration Package (v2)
set -euo pipefail

PKG_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
TARGET_REPO=""
LIVE_FLAG=""
SECRETS_FILE="${ULTRON_SECRETS_FILE:-$HOME/.config/ultron/secrets.env}"

for arg in "$@"; do
  case "$arg" in
    --live) LIVE_FLAG="--live" ;;
    --help|-h)
      echo "Usage: $0 [target-repo] [--live]"
      exit 0
      ;;
    -*)
      echo "[FAIL] Unknown flag: $arg" >&2
      exit 2
      ;;
    *)
      TARGET_REPO="$arg"
      ;;
  esac
done

ERRORS=0
echo "================================================================"
echo "ULTRON NVIDIA Provider Migration Verification (v2)"
echo "Package dir          : $PKG_DIR"
echo "Target repo          : ${TARGET_REPO:-<package-only>}"
echo "Secrets path check   : $SECRETS_FILE"
echo "================================================================"

# 1. Checksum integrity
if [[ -f "$PKG_DIR/SHA256SUMS.txt" ]]; then
  if (cd "$PKG_DIR" && sha256sum -c SHA256SUMS.txt >/dev/null); then
    echo "[PASS] Package SHA-256 checksums verified."
  else
    echo "[FAIL] Package SHA-256 checksum mismatch!" >&2
    ERRORS=$((ERRORS + 1))
  fi
else
  echo "[FAIL] Missing SHA256SUMS.txt" >&2
  ERRORS=$((ERRORS + 1))
fi

# 2. Syntax check scripts if tools available
if [[ -f "$PKG_DIR/integrate-nvidia-provider.mjs" ]] && command -v node >/dev/null 2>&1; then
  if node --check "$PKG_DIR/integrate-nvidia-provider.mjs"; then
    echo "[PASS] integrate-nvidia-provider.mjs syntax OK."
  else
    echo "[FAIL] integrate-nvidia-provider.mjs syntax error!" >&2
    ERRORS=$((ERRORS + 1))
  fi
fi

# 3. Secret leakage scan inside package (exclude test files that hold clearly labeled mock strings)
SECRET_REGEX='nvapi-[0-9A-Za-z_-]{20,}|AIza[0-9A-Za-z_-]{35}|-----BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----|ghp_[0-9A-Za-z]{20,}|AKIA[0-9A-Z]{16}'
SCAN_HITS="$(grep -rnIE "$SECRET_REGEX" "$PKG_DIR" --exclude='*.test.ts' --exclude='SHA256SUMS.txt' --exclude='verify-nvidia-migration.sh' || true)"
if [[ -n "$SCAN_HITS" ]]; then
  echo "[FAIL] Potential credential material detected in package!" >&2
  echo "$SCAN_HITS" | sed 's/nvapi-[0-9A-Za-z_-]*/[REDACTED_NVIDIA_KEY]/g; s/AIza[0-9A-Za-z_-]*/[REDACTED_GOOGLE_KEY]/g' >&2
  ERRORS=$((ERRORS + 1))
else
  echo "[PASS] Zero real API key patterns found in migration package."
fi

# 4. Canonical POSIX/systemd env var check on secrets.env.example
TMPL="$PKG_DIR/new_files/configs/ultron/secrets.env.example"
if [[ -f "$TMPL" ]]; then
  POPULATED="$(grep -E '^(GEMINI_API_KEY|NVIDIABuild-Autogen-11|NVIDIABuild-Autogen-42|NVIDIA_API_KEY_1|NVIDIA_API_KEY_2|NVIDIA_API_KEY)=.+' "$TMPL" || true)"
  HYPHEN_ASSIGN="$(grep -E '^NVIDIABuild-Autogen-(11|42)=' "$TMPL" || true)"
  if [[ -n "$POPULATED" ]]; then
    echo "[FAIL] secrets.env.example must contain empty placeholders only!" >&2
    ERRORS=$((ERRORS + 1))
  elif [[ -n "$HYPHEN_ASSIGN" ]]; then
    echo "[FAIL] secrets.env.example must use canonical NVIDIA_API_KEY_1/2, not hyphenated variable assignments!" >&2
    ERRORS=$((ERRORS + 1))
  else
    echo "[PASS] secrets.env.example uses canonical POSIX/systemd variable names with empty values."
  fi
fi

# 5. Verify no real secrets.env or .env file was bundled inside new_files/
BUNDLED_ENV="$(find "$PKG_DIR/new_files" -type f \( -name '.env' -o -name '.env.local' -o -name 'secrets.env' -o -name '*.secrets.env' \) || true)"
if [[ -n "$BUNDLED_ENV" ]]; then
  echo "[FAIL] Forbidden real env/secrets file bundled in package: $BUNDLED_ENV" >&2
  ERRORS=$((ERRORS + 1))
else
  echo "[PASS] No real .env or secrets.env files bundled in package."
fi

# 6. Target repository checks (when target provided)
if [[ -n "$TARGET_REPO" ]]; then
  if [[ ! -d "$TARGET_REPO" ]]; then
    echo "[FAIL] Target repo does not exist: $TARGET_REPO" >&2
    exit 1
  fi

  for rel in \
    server/secretsLoader.ts \
    server/nvidia.ts \
    server/nvidiaHealthCheck.ts \
    server/providerRouting.test.ts \
    configs/ultron/secrets.env.example \
    scripts/check-ai-providers.sh; do
    if [[ -f "$TARGET_REPO/$rel" ]]; then
      echo "[PASS] Installed: $rel"
    else
      echo "[FAIL] Missing installed file: $rel" >&2
      ERRORS=$((ERRORS + 1))
    fi
  done

  # Dependency check: server/safety.ts exports redactSecrets
  if [[ -f "$TARGET_REPO/server/safety.ts" ]] && grep -qE 'export[[:space:]]+function[[:space:]]+redactSecrets\b' "$TARGET_REPO/server/safety.ts"; then
    echo "[PASS] Dependency verified: server/safety.ts exports redactSecrets()."
  else
    echo "[FAIL] Missing server/safety.ts or redactSecrets() export required by server/nvidia.ts." >&2
    ERRORS=$((ERRORS + 1))
  fi

  # Verify .gitignore coverage
  if [[ -f "$TARGET_REPO/.gitignore" ]]; then
    if grep -Fxq "secrets.env" "$TARGET_REPO/.gitignore" && grep -Fxq ".env" "$TARGET_REPO/.gitignore"; then
      echo "[PASS] Target .gitignore excludes .env and secrets.env."
    else
      echo "[FAIL] Target .gitignore is missing .env or secrets.env exclusions." >&2
      ERRORS=$((ERRORS + 1))
    fi
  else
    echo "[FAIL] Target .gitignore missing." >&2
    ERRORS=$((ERRORS + 1))
  fi

  # Verify private secrets file security (if present)
  if [[ -L "$SECRETS_FILE" ]]; then
    echo "[FAIL] Secrets file path is a symbolic link (unsafe): $SECRETS_FILE" >&2
    ERRORS=$((ERRORS + 1))
  elif [[ -f "$SECRETS_FILE" ]]; then
    PERM="$(stat -c '%a' "$SECRETS_FILE" 2>/dev/null || stat -f '%Lp' "$SECRETS_FILE")"
    OWNER_UID="$(stat -c '%u' "$SECRETS_FILE" 2>/dev/null || stat -f '%u' "$SECRETS_FILE")"
    if [[ "$PERM" == "600" || "$PERM" == "400" ]]; then
      echo "[PASS] Secrets file permissions restrictive: $PERM"
    else
      echo "[FAIL] Insecure secrets file permissions ($PERM). Run: chmod 600 \"$SECRETS_FILE\"" >&2
      ERRORS=$((ERRORS + 1))
    fi
    if [[ "$OWNER_UID" == "$(id -u)" ]]; then
      echo "[PASS] Secrets file owned by current user (uid $OWNER_UID)."
    else
      echo "[FAIL] Secrets file owned by uid $OWNER_UID (expected $(id -u))." >&2
      ERRORS=$((ERRORS + 1))
    fi
  else
    echo "[INFO] Private secrets file not created yet: $SECRETS_FILE"
  fi

  # Run mocked Node unit tests & zero-leakage health check when Node is available
  if command -v node >/dev/null 2>&1; then
    echo "[CHECK] Running mocked unit tests in $TARGET_REPO..."
    for tfile in server/secretsLoader.test.ts server/nvidia.test.ts server/providerRouting.test.ts; do
      if [[ -f "$TARGET_REPO/$tfile" && -f "$TARGET_REPO/server/safety.ts" ]]; then
        (cd "$TARGET_REPO" && node --experimental-strip-types --test "$tfile") || ERRORS=$((ERRORS + 1))
      else
        echo "[INFO] Skipping $tfile (missing test or server/safety.ts)."
      fi
    done

    if [[ -f "$TARGET_REPO/server/nvidiaHealthCheck.ts" && -f "$TARGET_REPO/server/safety.ts" ]]; then
      echo "[CHECK] Running AI provider health check (zero credentials exposed)..."
      if [[ -n "$LIVE_FLAG" ]]; then
        (cd "$TARGET_REPO" && node --experimental-strip-types server/nvidiaHealthCheck.ts --repo-dir "$TARGET_REPO" --secrets-file "$SECRETS_FILE" --skip-ollama --live) || ERRORS=$((ERRORS + 1))
      else
        (cd "$TARGET_REPO" && node --experimental-strip-types server/nvidiaHealthCheck.ts --repo-dir "$TARGET_REPO" --secrets-file "$SECRETS_FILE" --skip-ollama) || ERRORS=$((ERRORS + 1))
      fi
    fi
  fi
fi

echo "================================================================"
if [[ "$ERRORS" -eq 0 ]]; then
  echo "[PASS] v2 verification succeeded with 0 error(s)."
  if [[ -z "$LIVE_FLAG" ]]; then
    echo "[NOTE] Live NVIDIA API connectivity was NOT tested (run with --live after adding keys on Ubuntu)."
  fi
  exit 0
else
  echo "[FAIL] Verification finished with $ERRORS error(s)." >&2
  exit 1
fi
