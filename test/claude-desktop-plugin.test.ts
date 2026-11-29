import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const integration = join(root, "integrations/claude-desktop");
const plugin = join(integration, "plugin");
const temporary: string[] = [];
const decoder = new TextDecoder();

function workspace() {
  const directory = mkdtempSync(join(tmpdir(), "engram-claude-plugin-test-"));
  temporary.push(directory);
  const source = join(directory, "plugin");
  cpSync(plugin, source, { recursive: true });
  return { directory, source };
}

function build(source: string, output: string) {
  const result = Bun.spawnSync(["python3", join(integration, "build.py"), "--source", source, "--output", output]);
  return { code: result.exitCode, stdout: decoder.decode(result.stdout), stderr: decoder.decode(result.stderr) };
}

afterAll(() => { for (const directory of temporary) rmSync(directory, { recursive: true, force: true }); });

describe("Claude desktop reporting plugin", () => {
  test("builds a reproducible upload archive with only remote OAuth and the portable workflow", () => {
    const { directory, source } = workspace();
    const first = join(directory, "first.zip"), second = join(directory, "second.zip");
    const a = build(source, first), b = build(source, second);
    expect(a.code).toBe(0);
    expect(b.code).toBe(0);
    expect(readFileSync(first)).toEqual(readFileSync(second));
    expect(JSON.parse(a.stdout)).toMatchObject({ files: 5, installed: false, nativeApprovalsIncluded: false });
    const inspect = Bun.spawnSync(["python3", "-c", `import json,zipfile,sys
with zipfile.ZipFile(sys.argv[1]) as z:
 print(json.dumps({"files":z.namelist(),"connector":json.loads(z.read(".mcp.json")),"modes":[(i.external_attr>>16)&0o777 for i in z.infolist()]}))`, first]);
    expect(inspect.exitCode).toBe(0);
    const archive = JSON.parse(decoder.decode(inspect.stdout));
    expect(archive.files).toEqual([".claude-plugin/plugin.json", ".mcp.json", "LICENSE", "README.md", "skills/engram-memory/SKILL.md"]);
    expect(archive.connector).toEqual({ mcpServers: { engram: { type: "http", url: "https://engram.ani.computer/mcp" } } });
    expect(archive.modes).toEqual([0o644, 0o644, 0o644, 0o644, 0o644]);
  });

  test("refuses credential headers, local transports and unreviewed secret configuration", () => {
    const changes = [
      { mcpServers: { engram: { type: "http", url: "https://engram.ani.computer/mcp", headers: { Authorization: "Bearer test-value" } } } },
      { mcpServers: { engram: { command: "node", args: ["server.js"] } } },
      { mcpServers: { engram: { type: "http", url: "https://elsewhere.example/mcp" } } },
    ];
    for (const change of changes) {
      const { directory, source } = workspace();
      writeFileSync(join(source, ".mcp.json"), JSON.stringify(change));
      const result = build(source, join(directory, "plugin.zip"));
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("fixed OAuth connector");
    }
    const { directory, source } = workspace();
    const manifestPath = join(source, ".claude-plugin/plugin.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
    manifest.userConfig = { token: { type: "string", sensitive: true, default: "test-value" } };
    writeFileSync(manifestPath, JSON.stringify(manifest));
    expect(build(source, join(directory, "plugin.zip")).stderr).toContain("runtime configuration");
  });

  test("refuses extra files and symlinks before they can enter the archive", () => {
    const a = workspace();
    writeFileSync(join(a.source, "pairing.json"), '{"pairingCode":"test-only"}');
    expect(build(a.source, join(a.directory, "plugin.zip")).stderr).toContain("Unexpected");
    const b = workspace();
    const privateFile = join(b.directory, "private-source");
    writeFileSync(privateFile, "This text must never enter the archive.");
    rmSync(join(b.source, "README.md"));
    symlinkSync(privateFile, join(b.source, "README.md"));
    expect(build(b.source, join(b.directory, "plugin.zip")).stderr).toContain("Symlinks");
  });

  test("preserves an existing reviewed artifact and refuses output within the plugin", () => {
    const { directory, source } = workspace();
    const output = join(directory, "plugin.zip");
    writeFileSync(output, "preserve-me");
    expect(build(source, output).stderr).toContain("Preserve the existing archive");
    expect(readFileSync(output, "utf8")).toBe("preserve-me");
    expect(build(source, join(source, "plugin.zip")).stderr).toContain("outside the plugin");
  });

  test("keeps the runtime-specific skill synchronized with portable task and native-handoff rules", () => {
    const expected = readFileSync(join(root, "shim/skills/engram-portable/SKILL.md"), "utf8")
      .replaceAll("{{RUNTIME_LABEL}}", "Claude Chat or Cowork");
    const actual = readFileSync(join(plugin, "skills/engram-memory/SKILL.md"), "utf8");
    expect(actual).toBe(expected);
    expect(actual).toContain('trigger:"blocker"');
    expect(actual).toContain("not native permissions");
    expect(actual).toContain("Do not change app settings or ask for credentials in chat");
    expect(actual).toContain("approve native cards; leave them to the native UI or certified adapter");
    expect(Buffer.byteLength(actual)).toBeLessThanOrEqual(5000);
  });
});
