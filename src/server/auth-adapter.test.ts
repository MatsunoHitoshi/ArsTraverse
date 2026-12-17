import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { PrismaAdapter } from "@auth/prisma-adapter";
import type { PrismaClient } from "@prisma/client";
import { describe, expect, it } from "vitest";

const require = createRequire(import.meta.url);

function readAuthCoreVersion(): string {
  const entry = require.resolve("@auth/core");
  const pkg = JSON.parse(
    readFileSync(join(dirname(entry), "package.json"), "utf8"),
  ) as { version: string };
  return pkg.version;
}

function versionAtLeast(version: string, minimum: string): boolean {
  const left = version.split(".").map((part) => Number(part));
  const right = minimum.split(".").map((part) => Number(part));
  for (let index = 0; index < 3; index += 1) {
    const current = left[index] ?? 0;
    const required = right[index] ?? 0;
    if (current !== required) return current > required;
  }
  return true;
}

type UserRecord = {
  id: string;
  name: string | null;
  email: string | null;
  emailVerified: Date | null;
  image: string | null;
};

type AccountRecord = {
  userId: string;
  type: string;
  provider: string;
  providerAccountId: string;
  access_token?: string | null;
};

type SessionRecord = {
  sessionToken: string;
  userId: string;
  expires: Date;
};

/**
 * next-auth v4 はアダプタがあるとき database セッションを使う。
 * Google ログインが呼ぶ Prisma 操作だけをメモリ上で再現する。
 */
function createAuthDb(): PrismaClient {
  const users = new Map<string, UserRecord>();
  const accounts: AccountRecord[] = [];
  const sessions = new Map<string, SessionRecord>();
  let nextId = 1;

  const prisma = {
    user: {
      create: async ({ data }: { data: Omit<UserRecord, "id"> }) => {
        const user: UserRecord = { id: `user-${nextId}`, ...data };
        nextId += 1;
        users.set(user.id, user);
        if (user.email) users.set(`email:${user.email}`, user);
        return user;
      },
      findUnique: async ({
        where,
      }: {
        where: { id?: string; email?: string };
      }) => {
        if (where.id) return users.get(where.id) ?? null;
        if (where.email) return users.get(`email:${where.email}`) ?? null;
        return null;
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: string };
        data: Partial<UserRecord>;
      }) => {
        const current = users.get(where.id);
        if (!current) throw new Error("missing user");
        const updated = { ...current, ...data };
        users.set(updated.id, updated);
        if (updated.email) users.set(`email:${updated.email}`, updated);
        return updated;
      },
    },
    account: {
      create: async ({ data }: { data: AccountRecord }) => {
        accounts.push(data);
        return data;
      },
      findUnique: async ({
        where,
        select,
      }: {
        where: {
          provider_providerAccountId: {
            provider: string;
            providerAccountId: string;
          };
        };
        select?: { user?: boolean };
      }) => {
        const key = where.provider_providerAccountId;
        const account = accounts.find(
          (item) =>
            item.provider === key.provider &&
            item.providerAccountId === key.providerAccountId,
        );
        if (!account) return null;
        if (select?.user) return { user: users.get(account.userId) ?? null };
        return account;
      },
    },
    session: {
      create: async ({ data }: { data: SessionRecord }) => {
        sessions.set(data.sessionToken, data);
        return data;
      },
      findUnique: async ({
        where,
        include,
      }: {
        where: { sessionToken: string };
        include?: { user?: boolean };
      }) => {
        const session = sessions.get(where.sessionToken);
        if (!session) return null;
        if (include?.user) {
          return { ...session, user: users.get(session.userId) ?? null };
        }
        return session;
      },
      update: async ({
        where,
        data,
      }: {
        where: { sessionToken: string };
        data: Partial<SessionRecord>;
      }) => {
        const current = sessions.get(where.sessionToken);
        if (!current) throw new Error("missing session");
        const updated = {
          ...current,
          ...data,
          sessionToken: where.sessionToken,
        };
        sessions.set(updated.sessionToken, updated);
        return updated;
      },
    },
  };

  return prisma as unknown as PrismaClient;
}

function requireMethod<T>(method: T | undefined, name: string): T {
  if (!method) throw new Error(`${name} is missing`);
  return method;
}

describe("PrismaAdapter と next-auth v4 の Google ログイン", () => {
  it("@auth/core は修正版に解決されている", () => {
    expect(versionAtLeast(readAuthCoreVersion(), "0.41.3")).toBe(true);
  });

  it("ユーザー作成では呼び出し側の id を捨て、Google アカウントとセッションを結ぶ", async () => {
    const adapter = PrismaAdapter(createAuthDb());
    const createUser = requireMethod(adapter.createUser, "createUser");
    const getUserByEmail = requireMethod(
      adapter.getUserByEmail,
      "getUserByEmail",
    );
    const getUserByAccount = requireMethod(
      adapter.getUserByAccount,
      "getUserByAccount",
    );
    const linkAccount = requireMethod(adapter.linkAccount, "linkAccount");
    const createSession = requireMethod(adapter.createSession, "createSession");
    const getSessionAndUser = requireMethod(
      adapter.getSessionAndUser,
      "getSessionAndUser",
    );
    const updateSession = requireMethod(adapter.updateSession, "updateSession");
    const updateUser = requireMethod(adapter.updateUser, "updateUser");

    const created = await createUser({
      id: "caller-supplied",
      name: "Ada",
      email: "ada@example.com",
      emailVerified: null,
      image: null,
    });
    expect(created.id).toBe("user-1");
    expect(created.id).not.toBe("caller-supplied");

    await expect(getUserByEmail("ada@example.com")).resolves.toMatchObject({
      id: created.id,
      email: "ada@example.com",
    });
    await expect(
      getUserByAccount({
        provider: "google",
        providerAccountId: "google-subject",
      }),
    ).resolves.toBeNull();

    await linkAccount({
      userId: created.id,
      type: "oauth",
      provider: "google",
      providerAccountId: "google-subject",
      access_token: "access-token",
    });
    await expect(
      getUserByAccount({
        provider: "google",
        providerAccountId: "google-subject",
      }),
    ).resolves.toMatchObject({ id: created.id, email: "ada@example.com" });

    const expires = new Date("2030-01-01T00:00:00.000Z");
    await createSession({
      sessionToken: "session-token",
      userId: created.id,
      expires,
    });
    await expect(getSessionAndUser("session-token")).resolves.toMatchObject({
      user: { id: created.id },
      session: { sessionToken: "session-token", userId: created.id, expires },
    });

    const nextExpires = new Date("2030-02-01T00:00:00.000Z");
    await expect(
      updateSession({
        sessionToken: "session-token",
        expires: nextExpires,
      }),
    ).resolves.toMatchObject({
      sessionToken: "session-token",
      expires: nextExpires,
    });
    await expect(
      updateUser({ id: created.id, name: "Ada Lovelace" }),
    ).resolves.toMatchObject({
      id: created.id,
      name: "Ada Lovelace",
    });
  });
});
