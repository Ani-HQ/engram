# Running Edith Cloud Host (`engramd host-serve`)

`engramd host-serve` runs the Edith companion hub headless on Linux servers,
VMs, and containers without requiring macOS Keychain.

## Build & Run with Docker

```bash
docker build -f Dockerfile.host -t edith-host .

docker volume create edith-host-data
docker run -d \
  --name edith-host \
  --restart unless-stopped \
  -v edith-host-data:/home/edith/.local/share/engram \
  -e EDITH_HOST_KIND=cloud \
  -e ENGRAMD_RELAY_URL=wss://relay.example/ws \
  edith-host
```

The container runs as the non-root `edith` user (UID `10001`) with
`ENGRAMD_DATA_DIR=/home/edith/.local/share/engram` (`0700`), and exposes an
optional anonymous health endpoint on port `41938` (`GET /healthz`).

### Running Directly on a Linux VM

```bash
export EDITH_HOST_KIND=cloud
export ENGRAMD_DATA_DIR=/var/lib/edith
export ENGRAMD_USE_FILE_VAULT=1
engramd host-serve --port 41937 --health-port 41938
```

Pass `--port 0` to disable the loopback HTTP listener and serve only over the
Unix socket (`$ENGRAMD_DATA_DIR/engramd.sock`).

## Pairing a Device (`engramd pair --qr-ascii`)

Generate a five-minute one-time pairing invitation and compact terminal QR code
directly from the running container or VM:

```bash
docker exec -it edith-host engramd pair --label "Cloud Host" --qr-ascii
```

The output includes the pairing JSON, `edith://pair?...` URL, one-time pairing
code, and a zero-dependency UTF-8 half-block QR code. Confirm enrollment on the
host with:

```bash
engramd enroll --code <code> --device-json '<json>' --confirm
```

Once a device is enrolled and relay credentials are configured, `host-serve`
automatically maintains the outbound relay bridge and shuts down cleanly on
`SIGTERM` or `SIGINT`.

## Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `EDITH_HOST_KIND` | `mac` (macOS) / `linux` (other) | Strict allowlist: `mac`, `linux`, or `cloud`. Invalid values fall back to the OS default. |
| `ENGRAMD_DATA_DIR` | `~/.local/share/engram` | Private `0700` directory holding the `0600` encrypted local key, SQLite cache/WAL, `remote-devices.json`, and `hub.token`. |
| `ENGRAMD_SOCKET` | `$ENGRAMD_DATA_DIR/engramd.sock` | Unix domain socket path (`0600`). |
| `ENGRAMD_USE_FILE_VAULT` | `1` on Linux | Uses AES-256-GCM encrypted file vault with a `0600` local key instead of macOS Keychain. |
| `ENGRAMD_RELAY_URL` | unset | Optional `wss://` relay URL embedded as a discovery hint in `engramd pair`. |
| `ENGRAMD_LAN_URL` | unset | Optional LAN URL embedded as a discovery hint in `engramd pair`. |
| `EDITH_HEALTH_BIND` | `127.0.0.1:<health-port>` | Override bind address for the anonymous `GET /healthz` probe (e.g. `0.0.0.0:41938` inside a container network). |

## Host Catalog Fields

`HostCatalog` (`v: 1`) reports host identity metadata alongside `agents` and
`repos`:

- `hostKind`: `"mac" | "linux" | "cloud"`
- `hostOs`: `std::env::consts::OS`
- `hostArch`: `std::env::consts::ARCH`
- `uptimeSec`: monotonic daemon uptime in seconds

Binary locations are never included in `HostCatalog`.

## Security Boundaries

- **No Keychain dependency:** On Linux/Docker, secrets and the local SQLite key
  are stored strictly under `ENGRAMD_DATA_DIR` with `0600` permissions inside a
  `0700` directory.
- **Loopback-only control API:** The HTTP hub (`--port`) binds strictly to
  `127.0.0.1`. `/remote/surface` and `/ide/sessions/*` require the constant-time
  local hub token and reject requests carrying a browser `Origin` header (`403`).
- **Anonymous `/healthz`:** Returns only `{ ok, hostKind, hostOs, hostArch, uptimeSec }`
  — no paths, tokens, device IDs, or active sessions.
- **End-to-end encryption:** Remote controller traffic is Noise-IK encrypted
  between paired devices and `engramd`; the relay sees only opaque routing
  headers.
- **Least privilege:** The container runs as unprivileged user `edith` and has no
  access to host Docker sockets unless explicitly mounted.
- **Graceful shutdown:** `SIGTERM` and `SIGINT` stop background loops, relay
  bridges, HTTP listeners, and remove the Unix socket cleanly.
