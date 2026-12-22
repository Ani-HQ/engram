# Public domain cutover

The active default is `https://engram.ani.computer`. These commands are offline.
The planner prints JSON to stdout and a numbered checklist to stderr, even if
you omit `--dry-run`. Omit `--relay-domain` to keep the existing relay origin.

```sh
python3 deploy/cutover-domain.py --domain edith.example.com \
  --relay-domain relay.example.com --project ani-hq --region us-central1 --dry-run
python3 deploy/configure-edge.py --host edith.example.com --zone example.com
```

## Operator checklist

1. **Prepare rollback.** Record traffic, worker configuration, DNS, Cloudflare
   rules and relay settings. Keep the previous host and certificate active.
   Use the [release procedure](RELEASE.md) to verify a recent database backup.
   Before building the image, regenerate the social card with
   `ENGRAM_PUBLIC_URL=https://edith.example.com bun deploy/render-social-card.ts`.
   Set `BACKUP_ID`, `IMAGE` (reviewed immutable image) and `STATE` (fresh file).
2. **Map the hosts.** Verify domain ownership. Map the public hostname to
   Cloud Run service `engram` and any new relay hostname to `edith-relay`.
   Publish each mapping's returned DNS records in Cloudflare. Wait for ready
   mappings and valid TLS. Check existing rules against the [edge procedure](EDGE.md)
   before applying the two host-specific rules to the proxied gateway.
   Outside `ani.computer`, the edge helper requires an explicit `--zone` for
   `--run` and verifies the active zone against the configured zone ID.
3. **Review connections.** Check [OAuth](OAUTH.md) client callback URLs and
   retain the exact registered redirects. Review any `ENGRAM_OAUTH_ISSUER`
   override. The release sets `ENGRAM_PUBLIC_URL` to the new origin and
   `ENGRAM_OAUTH_AUDIENCE` to its `/mcp` endpoint.
   For a relay move, set `--edith-relay-ws-origin wss://relay.example.com`
   and prepare clients to use
   `wss://relay.example.com/ws`. Only the client endpoint includes `/ws`.
4. **Stage and activate.** Use the same image and `--public-url` for
   `mail-series.py prepare` and `release.py stage`, `smoke` and `activate`.
   Preserve reviewed billing flags and worker configuration. Revoke the
   temporary smoke credential after checking the candidate. Activate only
   after public and private checks pass. Activation enables prepared mail.
5. **Verify.** Check `/health`, the `/hosted` redirect to pricing, OAuth discovery
   and `/oauth/continue` email links. Switch clients to the new endpoints,
   reauthorize as needed and check workspace identity and relay connectivity.
   Verify both hosts before retiring any old configuration.

## Rollback

If checks fail, confirm schema compatibility and run `python3 deploy/release.py rollback`
with the candidate's project, region, image, public URL and state file. This
restores prior traffic and pauses workers. Restore previous DNS, edge and
client settings as needed. Verify the old origin and separately reconcile
workers before resuming delivery. Traffic rollback leaves the database intact.
