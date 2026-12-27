#!/usr/bin/env bash
# Zero-Tailscale SSH host bootstrap helper for Edith (`engramd host-serve`).
# Connects outbound through `edith-relay` with zero open inbound ports.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage:
  edith-host-add.sh <user@host> [--label <name>] [--relay <url>] [--dry-run]

Options:
  --label <name>   Friendly host label (ASCII alnum, space, ., -, _; <= 64 chars)
  --relay <url>    Relay URL (wss:// or https:// only; no credentials/whitespace)
  --dry-run        Validate inputs and print the bootstrap plan without running ssh
  -h, --help       Show this help text

Examples:
  edith-host-add.sh --dry-run ani@example-box.internal --label box-1
  edith-host-add.sh ani@devbox.example.com --label devbox --relay wss://relay.edith.dev
EOF
}

validate_ssh_target() {
  local target="$1"
  if [[ -z "$target" || "$target" == -* ]]; then
    echo "error: invalid user@host target (empty or leading '-')" >&2
    return 1
  fi
  if [[ "$target" =~ [[:space:][:cntrl:]] ]]; then
    echo "error: invalid user@host target (contains whitespace or control characters)" >&2
    return 1
  fi
  local user="${target%@*}"
  local host="${target#*@}"
  if [[ "$user" == "$target" || "$user" == *"@"* || "$host" == *"@"* ]]; then
    echo "error: target must be in exact user@host format" >&2
    return 1
  fi
  if [[ ! "$user" =~ ^[A-Za-z0-9._-]{1,64}$ || "$user" == -* ]]; then
    echo "error: invalid SSH username" >&2
    return 1
  fi
  if [[ ! "$host" =~ ^[A-Za-z0-9.-]{1,253}$ || "$host" == -* || "$host" == .* || "$host" == *. || "$host" == *..* ]]; then
    echo "error: invalid SSH hostname or IP" >&2
    return 1
  fi
}

validate_label() {
  local label="$1"
  if [[ -z "$label" || ${#label} -gt 64 || "$label" == -* ]]; then
    echo "error: --label must be 1..64 safe ASCII characters without a leading '-'" >&2
    return 1
  fi
  if [[ ! "$label" =~ ^[A-Za-z0-9._\ -]+$ ]]; then
    echo "error: --label may only contain ASCII letters, digits, spaces, '.', '-', and '_'" >&2
    return 1
  fi
}

validate_relay() {
  local relay="$1"
  if [[ -z "$relay" ]]; then
    echo "error: --relay must not be empty" >&2
    return 1
  fi
  if [[ "$relay" =~ [[:space:][:cntrl:]] ]]; then
    echo "error: --relay must not contain whitespace or control characters" >&2
    return 1
  fi
  if [[ ! "$relay" =~ ^(wss|https)://([^/?#]+)([/?#].*)?$ ]]; then
    echo "error: --relay must use wss:// or https:// with a valid host" >&2
    return 1
  fi
  local authority="${BASH_REMATCH[2]}"
  if [[ "$authority" == *"@"* ]]; then
    echo "error: --relay must not contain embedded credentials" >&2
    return 1
  fi
}

TARGET=""
LABEL=""
RELAY=""
DRY_RUN=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    -h|--help)
      usage
      exit 0
      ;;
    --dry-run)
      DRY_RUN=1
      shift
      ;;
    --label)
      [[ $# -ge 2 ]] || { echo "error: missing value for --label" >&2; exit 2; }
      LABEL="$2"
      shift 2
      ;;
    --label=*)
      LABEL="${1#--label=}"
      shift
      ;;
    --relay)
      [[ $# -ge 2 ]] || { echo "error: missing value for --relay" >&2; exit 2; }
      RELAY="$2"
      shift 2
      ;;
    --relay=*)
      RELAY="${1#--relay=}"
      shift
      ;;
    --)
      shift
      if [[ $# -ge 1 && -z "$TARGET" ]]; then
        TARGET="$1"
        shift
      fi
      if [[ $# -gt 0 ]]; then
        echo "error: unexpected trailing arguments" >&2
        exit 2
      fi
      ;;
    -*)
      echo "error: unknown flag: $1" >&2
      exit 2
      ;;
    *)
      if [[ -z "$TARGET" ]]; then
        TARGET="$1"
        shift
      else
        echo "error: unexpected positional argument: $1" >&2
        exit 2
      fi
      ;;
  esac
done

if [[ -z "$TARGET" ]]; then
  echo "error: missing required <user@host> argument" >&2
  usage >&2
  exit 2
fi

validate_ssh_target "$TARGET"
HOST_PART="${TARGET#*@}"
if [[ -z "$LABEL" ]]; then
  LABEL="${HOST_PART%%.*}"
  validate_label "$LABEL"
else
  validate_label "$LABEL"
fi
if [[ -n "$RELAY" ]]; then
  validate_relay "$RELAY"
fi

REMOTE_PROBE_CMD='uname -s && uname -m && (command -v engramd || echo __ENGRAMD_MISSING__)'
SSH_ARGS=(-o BatchMode=yes -o ConnectTimeout=15 -- "$TARGET" "$REMOTE_PROBE_CMD")

print_setup_steps() {
  local remote_os="${1:-Linux}"
  local remote_arch="${2:-x86_64}"
  local relay_display="${RELAY:-<wss://your-edith-relay>}"

  echo ""
  echo "Edith Zero-Tailscale Host Setup Plan"
  echo "  Target:        $TARGET"
  echo "  Label:         $LABEL"
  echo "  Relay:         $relay_display"
  echo "  Detected:      $remote_os / $remote_arch"
  echo "  Tailscale:     not required"
  echo "  Inbound ports: 0 (outbound WebSocket to edith-relay only)"
  echo ""
  echo "1. Install engramd on the remote host (if not already installed):"
  case "$remote_os/$remote_arch" in
    Linux/x86_64|Linux/amd64)
      echo "   cargo build --release -p engramd   # or copy prebuilt linux-x86_64 engramd to ~/.local/bin/engramd"
      ;;
    Linux/aarch64|Linux/arm64)
      echo "   cargo build --release -p engramd   # or copy prebuilt linux-arm64 engramd to ~/.local/bin/engramd"
      ;;
    Darwin/arm64|Darwin/aarch64)
      echo "   cargo build --release -p engramd   # or copy prebuilt darwin-arm64 engramd to ~/.local/bin/engramd"
      ;;
    *)
      echo "   cargo build --release -p engramd   # copy target/release/engramd to ~/.local/bin/engramd"
      ;;
  esac
  echo ""
  echo "2. Run headless engramd host-serve on the remote host (outbound only, no Keychain):"
  echo "   engramd host-serve --no-http --health-port 41938"
  echo ""
  echo "3. Generate a 5-minute pairing invitation on the remote host:"
  if [[ -n "$RELAY" ]]; then
    echo "   ENGRAMD_RELAY_URL='$RELAY' engramd pair --label '$LABEL' --qr-ascii"
  else
    echo "   engramd pair --label '$LABEL' --qr-ascii"
  fi
  echo ""
  echo "4. Scan the QR code from Edith iOS or confirm enrollment locally:"
  echo "   engramd enroll --code <code> --device-json '<json>' --confirm"
  echo ""
  echo "5. Connect an active session outbound through edith-relay:"
  echo "   engramd remote-bridge --relay '$relay_display' --token <token> --routing-id <hex> --session <id>"
}

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "DRY RUN — ssh will not be executed."
  echo "SSH argv: ssh ${SSH_ARGS[*]}"
  print_setup_steps "unknown" "unknown"
  exit 0
fi

PROBE_OUT="$(ssh "${SSH_ARGS[@]}")"
REMOTE_OS="$(printf '%s\n' "$PROBE_OUT" | sed -n '1p')"
REMOTE_ARCH="$(printf '%s\n' "$PROBE_OUT" | sed -n '2p')"
ENGRAMD_PATH="$(printf '%s\n' "$PROBE_OUT" | sed -n '3p')"

print_setup_steps "${REMOTE_OS:-unknown}" "${REMOTE_ARCH:-unknown}"
echo ""
if [[ "$ENGRAMD_PATH" == "__ENGRAMD_MISSING__" || -z "$ENGRAMD_PATH" ]]; then
  echo "Remote status: engramd is NOT yet installed on $TARGET."
else
  echo "Remote status: engramd detected at $ENGRAMD_PATH"
fi
