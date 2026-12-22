#!/usr/bin/env python3
"""Print an offline domain cutover plan. No commands or network requests are executed."""
import argparse
import json
import re
import sys


def hostname(value):
    if not value.isascii() or len(value) > 253 or not re.fullmatch(
            r"(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,61}[a-z0-9]", value.lower()):
        raise argparse.ArgumentTypeError("expected a bare DNS hostname, e.g. edith.example.com")
    return value.lower()


def plan(args):
    url = f"https://{args.domain}"
    origin = f"wss://{args.relay_domain}" if args.relay_domain else None
    location = f"--project {args.project} --region {args.region}"
    common = f'--public-url {url} {location} --image "$IMAGE"'
    release = common + ' --state-file "$STATE"'
    mappings = [("engram", args.domain)]
    if origin:
        mappings.append(("edith-relay", args.relay_domain))
        release += f" --edith-relay-ws-origin {origin}"

    steps = [
        "Verify domain ownership and record current traffic, DNS, worker settings and relay origin for rollback.",
    ]
    for service, host in mappings:
        steps.append(f"Check the Cloud Run domain mapping for {host}. If absent, "
                     f"gcloud beta run domain-mappings create --service {service} --domain {host} {location}")
    steps.extend([
        "Publish the returned records in Cloudflare DNS. Keep existing records, wait for TLS and verify each mapping.",
        "Review the two Cloudflare Configuration Rules before applying them in the target zone. "
        f"Preview with python3 deploy/configure-edge.py --host {args.domain}",
        "Check OAuth callback URLs in each connector and review any ENGRAM_OAUTH_ISSUER override. "
        "Keep registered client redirects intact. "
        f"Expect issuer {url}, audience {url}/mcp and email continuation {url}/oauth/continue.",
        (f"Verify edith-relay WSS origin EDITH_RELAY_WS_ORIGIN={origin} and client endpoint {origin}/ws."
         if origin else "Keep the existing edith-relay WSS origin (EDITH_RELAY_WS_ORIGIN) and verify its /ws endpoint."),
        f"Before building the release image, refresh the social card with ENGRAM_PUBLIC_URL={url} bun deploy/render-social-card.ts",
        "Set BACKUP_ID to a verified backup, IMAGE to the reviewed immutable image and STATE to a fresh state path. "
        "Keep --jev-enable-customer-billing (and jev-billing.py prepare) if customer billing is enabled on the current deployment; omit it only if billing is intentionally disabled.",
        f"Prepare the paused mail worker with python3 deploy/mail-series.py prepare {common}",
        f"Prepare the Jev billing worker with python3 deploy/jev-billing.py prepare --allow-customer-billing {common}",
        f'Stage with python3 deploy/release.py stage {release} --backup-id "$BACKUP_ID" --jev-enable-customer-billing',
        f"Run public and private smoke checks with python3 deploy/release.py smoke {release} --smoke-token-stdin",
        f"After approval, switch traffic and enable prepared mail with python3 deploy/release.py activate {release}",
        f"Check {url}/health, /hosted, OAuth discovery, MCP, email links and relay connectivity. "
        "Keep the previous domain available for rollback.",
    ])
    return {
        "dryRun": True, "project": args.project, "region": args.region,
        "domain": args.domain, "publicUrl": url,
        "relayDomain": args.relay_domain, "relayWsOrigin": origin,
        "checklist": steps,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("--domain", type=hostname, required=True)
    parser.add_argument("--relay-domain", type=hostname, help="Omit to keep the current relay origin")
    parser.add_argument("--project", default="ani-hq")
    parser.add_argument("--region", default="us-central1")
    parser.add_argument("--dry-run", action="store_true", help="Explicitly request the default offline plan")
    args = parser.parse_args()
    if args.domain == args.relay_domain:
        parser.error("the gateway and relay need separate hostnames")
    if not re.fullmatch(r"[a-z][a-z0-9-]{4,28}[a-z0-9]", args.project):
        parser.error("expected a Google Cloud project ID")
    if not re.fullmatch(r"[a-z]+(?:-[a-z]+)+[0-9]+", args.region):
        parser.error("expected a region such as us-central1")

    result = plan(args)
    print(json.dumps(result, indent=2))
    print("Offline cutover checklist (no changes made)", file=sys.stderr)
    for number, step in enumerate(result["checklist"], start=1):
        print(f"{number}. {step}", file=sys.stderr)


if __name__ == "__main__":
    main()
