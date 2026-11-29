#!/usr/bin/env python3
"""Build a credential-free, reporting-only Claude plugin. Never install it."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import sys
import zipfile


FILES = (
    ".claude-plugin/plugin.json",
    ".mcp.json",
    "LICENSE",
    "README.md",
    "skills/engram-memory/SKILL.md",
)
DIRECTORIES = {".claude-plugin", "skills", "skills/engram-memory"}
CONNECTOR = {"mcpServers": {"engram": {"type": "http", "url": "https://engram.ani.computer/mcp"}}}


class PackageError(Exception):
    pass


def read_package(source):
    if source.is_symlink() or not source.is_dir():
        raise PackageError("The plugin root must be a real directory.")
    source = source.resolve()
    found = set()
    for folder, directories, filenames in os.walk(source, followlinks=False):
        for name in directories + filenames:
            path = Path(folder) / name
            relative = path.relative_to(source).as_posix()
            info = path.lstat()
            if stat.S_ISLNK(info.st_mode):
                raise PackageError("Symlinks are not allowed in the plugin package.")
            if stat.S_ISDIR(info.st_mode):
                if relative not in DIRECTORIES:
                    raise PackageError("Unexpected directory in the plugin package.")
            elif stat.S_ISREG(info.st_mode):
                if relative not in FILES or info.st_size > 512 * 1024:
                    raise PackageError("Unexpected or oversized file in the plugin package.")
                found.add(relative)
            else:
                raise PackageError("Only regular text files are allowed in the plugin package.")
    if found != set(FILES):
        raise PackageError("The plugin package is incomplete.")
    content = {name: (source / name).read_bytes() for name in FILES}
    try:
        manifest = json.loads(content[".claude-plugin/plugin.json"])
        connector = json.loads(content[".mcp.json"])
        for value in content.values():
            value.decode("utf-8")
    except (ValueError, UnicodeError):
        raise PackageError("Plugin files must be UTF-8 text and valid JSON.") from None
    allowed = {"name", "displayName", "version", "description", "author", "license", "homepage", "repository", "privacyPolicyUrl", "supportUrl"}
    if not isinstance(manifest, dict) or set(manifest) - allowed:
        raise PackageError("This reporting package does not accept runtime configuration fields.")
    if manifest.get("name") != "engram-desktop" or not re.fullmatch(r"\d+\.\d+\.\d+", str(manifest.get("version", ""))):
        raise PackageError("The plugin identity or version is invalid.")
    if connector != CONNECTOR:
        raise PackageError("Use the fixed OAuth connector without headers, helpers, or secret defaults.")
    skill = content["skills/engram-memory/SKILL.md"].decode("utf-8")
    if "{{RUNTIME_LABEL}}" in skill or "name: engram-memory" not in skill:
        raise PackageError("The portable workflow has not been prepared for this plugin.")
    return manifest, content


def build(source, output):
    manifest, content = read_package(source)
    output = Path(output).absolute()
    if output.exists() or output.is_symlink():
        raise PackageError("Preserve the existing archive; choose a new output path.")
    output = output.resolve()
    if output.is_relative_to(Path(source).resolve()):
        raise PackageError("Write the archive outside the plugin directory.")
    output.parent.mkdir(parents=True, exist_ok=True)
    try:
        descriptor = os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        raise PackageError("Preserve the existing archive; choose a new output path.") from None
    try:
        with os.fdopen(descriptor, "wb") as stream:
            with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as archive:
                for name in sorted(content):
                    entry = zipfile.ZipInfo(name, date_time=(2020, 1, 1, 0, 0, 0))
                    entry.create_system = 3
                    entry.external_attr = (stat.S_IFREG | 0o644) << 16
                    entry.compress_type = zipfile.ZIP_DEFLATED
                    archive.writestr(entry, content[name])
    except BaseException:
        output.unlink(missing_ok=True)
        raise
    return {"artifact": str(output), "version": manifest["version"], "files": len(content),
            "sha256": hashlib.sha256(output.read_bytes()).hexdigest(), "installed": False,
            "nativeApprovalsIncluded": False}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, default=Path(__file__).parent / "plugin")
    parser.add_argument("--output", type=Path, required=True)
    arguments = parser.parse_args()
    try:
        print(json.dumps(build(arguments.source, arguments.output)))
    except PackageError as error:
        print(str(error), file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
