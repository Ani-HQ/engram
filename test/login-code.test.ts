import { describe, expect, test } from "bun:test";
import type postgres from "postgres";
import { acceptLoginCode, LOGIN_CODE_MAX_ATTEMPTS, normalizeLoginCode } from "../gateway/src/auth";
import { sha256 } from "../gateway/src/hash";

type InviteRow = {
  id: number;
  org_id: number;
  email: string;
  role: string;
  created_by: string;
  accepted_at: Date | null;
  expires_at: Date;
  login_code_hash: string | null;
  login_code_expires_at: Date | null;
  login_code_attempts: number;
};

function makeFakeDb(options: { invite: InviteRow | null; hasMember?: boolean }) {
  const state = { invite: options.invite ? { ...options.invite } : null };
  const hasMember = options.hasMember ?? true;
  const run = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?").replace(/\s+/g, " ").trim();
    if (text.startsWith("SELECT * FROM invites")) {
      const email = String(values[0]);
      const inv = state.invite;
      if (
        !inv ||
        inv.email !== email ||
        inv.created_by !== "login" ||
        inv.accepted_at !== null ||
        !inv.login_code_hash ||
        !inv.login_code_expires_at ||
        inv.login_code_expires_at.getTime() <= Date.now() ||
        inv.expires_at.getTime() <= Date.now()
      ) {
        return [];
      }
      return [{ ...inv }];
    }
    if (text.startsWith("UPDATE invites SET login_code_attempts = ?")) {
      if (!state.invite) return [];
      state.invite.login_code_attempts = Number(values[0]);
      if (text.includes("login_code_hash = NULL")) {
        state.invite.login_code_hash = null;
        state.invite.login_code_expires_at = null;
      }
      return [{ ...state.invite }];
    }
    if (text.startsWith("UPDATE invites SET accepted_at = now()")) {
      if (!state.invite || state.invite.accepted_at !== null) return [];
      state.invite.accepted_at = new Date();
      state.invite.login_code_hash = null;
      state.invite.login_code_expires_at = null;
      return [{ ...state.invite }];
    }
    if (text.startsWith("SELECT * FROM orgs WHERE id = ?")) {
      return [{
        id: Number(values[0]),
        name: "Personal",
        slug: "me-user",
        kind: "personal",
        brain_db: "brain_org_2",
        home_dir: "org-2",
        data_db: "brain_org_2",
        policies: {},
        created_at: new Date(),
        provisioning_status: "ready",
        provisioning_error_code: null,
      }];
    }
    if (text.startsWith("SELECT * FROM org_members WHERE org_id = ?")) {
      if (!hasMember) return [];
      return [{ id: 10, org_id: Number(values[0]), email: String(values[1]), role: "owner" }];
    }
    throw new Error(`Unexpected query: ${text}`);
  };
  const db = Object.assign(run, {
    begin: async <T>(fn: (tx: typeof run) => Promise<T>) => fn(run),
  }) as unknown as postgres.Sql;
  return { db, state };
}

function makeInvite(email: string, code: string, overrides: Partial<InviteRow> = {}): InviteRow {
  return {
    id: 1,
    org_id: 2,
    email,
    role: "owner",
    created_by: "login",
    accepted_at: null,
    expires_at: new Date(Date.now() + 86_400_000),
    login_code_hash: sha256(`login-code:v1:${email}:${code}`),
    login_code_expires_at: new Date(Date.now() + 600_000),
    login_code_attempts: 0,
    ...overrides,
  };
}

describe("login codes", () => {
  test("normalizes 6-digit codes and rejects malformed inputs", () => {
    expect(normalizeLoginCode("482910")).toBe("482910");
    expect(normalizeLoginCode("482 910")).toBe("482910");
    expect(normalizeLoginCode("482-910")).toBe("482910");
    expect(normalizeLoginCode("12345")).toBeNull();
    expect(normalizeLoginCode("1234567")).toBeNull();
    expect(normalizeLoginCode("12ab56")).toBeNull();
    expect(normalizeLoginCode("")).toBeNull();
  });

  test("accepts a valid code once and clears the hash", async () => {
    const email = "person@example.com";
    const { db, state } = makeFakeDb({ invite: makeInvite(email, "482910") });
    const accepted = await acceptLoginCode(email, "482 910", db);
    expect(accepted?.member.email).toBe(email);
    expect(accepted?.org.id).toBe(2);
    expect(state.invite?.accepted_at).not.toBeNull();
    expect(state.invite?.login_code_hash).toBeNull();
    expect(await acceptLoginCode(email, "482910", db)).toBeNull();
  });

  test("increments attempts on mismatch and burns the code after max attempts", async () => {
    const email = "person@example.com";
    const { db, state } = makeFakeDb({ invite: makeInvite(email, "482910") });
    for (let i = 1; i < LOGIN_CODE_MAX_ATTEMPTS; i++) {
      expect(await acceptLoginCode(email, "000000", db)).toBeNull();
      expect(state.invite?.login_code_attempts).toBe(i);
      expect(state.invite?.login_code_hash).not.toBeNull();
    }
    expect(await acceptLoginCode(email, "000000", db)).toBeNull();
    expect(state.invite?.login_code_attempts).toBe(LOGIN_CODE_MAX_ATTEMPTS);
    expect(state.invite?.login_code_hash).toBeNull();
    expect(await acceptLoginCode(email, "482910", db)).toBeNull();
  });

  test("rejects expired codes, unknown emails, and removed members", async () => {
    const email = "person@example.com";
    const expired = makeFakeDb({
      invite: makeInvite(email, "482910", { login_code_expires_at: new Date(Date.now() - 1_000) }),
    });
    expect(await acceptLoginCode(email, "482910", expired.db)).toBeNull();

    const missing = makeFakeDb({ invite: null });
    expect(await acceptLoginCode(email, "482910", missing.db)).toBeNull();

    const removed = makeFakeDb({ invite: makeInvite(email, "482910"), hasMember: false });
    expect(await acceptLoginCode(email, "482910", removed.db)).toBeNull();
  });
});
