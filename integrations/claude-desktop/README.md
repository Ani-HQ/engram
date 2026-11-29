# Claude desktop package

`plugin/` is an account-installed Chat and Cowork reporting plugin. It bundles
the fixed remote Engram OAuth connector with the portable memory, Jobs and
Attention workflow. It includes no native approval hook or credential.

Build an uploadable archive without installing or publishing anything:

```sh
python3 integrations/claude-desktop/build.py --output /tmp/engram-desktop-0.1.0.zip
```

The builder includes an exact file allowlist, rejects symlinks and unreviewed
runtime configuration, writes a reproducible ZIP, and prints its hash. Existing
output is preserved. Review the archive before uploading it to Claude.

The packaged skill is copied from `shim/skills/engram-portable/SKILL.md`, with
only `{{RUNTIME_LABEL}}` replaced by `Claude Chat or Cowork`. Keep it synchronized
when the portable workflow changes. The packaging test detects drift.

Run the focused offline checks:

```sh
bun test test/claude-desktop-plugin.test.ts
```

See `docs/CLAUDE-DESKTOP.md` for the mode boundaries, existing local Code setup,
the Cowork native-approval blocker, and the user-controlled installation and
probe steps. No build or unit check proves an actual desktop session connected.
