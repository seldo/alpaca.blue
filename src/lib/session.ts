import { sealData, unsealData } from "iron-session";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import type { Context } from "hono";

export const SESSION_COOKIE_NAME = "alpaca_session";
// iron-session default TTL is 14 days (in seconds).
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 14;

export interface SessionData {
  userId?: number;
  blueskyDid?: string;
}

function getSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret || secret.length < 32) {
    throw new Error("SESSION_SECRET must be set and at least 32 characters");
  }
  return secret;
}

export async function readSession(c: Context): Promise<SessionData> {
  const raw = getCookie(c, SESSION_COOKIE_NAME);
  if (!raw) return {};
  try {
    const data = await unsealData<SessionData>(raw, {
      password: getSecret(),
      ttl: SESSION_TTL_SECONDS,
    });
    return data && typeof data === "object" ? data : {};
  } catch {
    return {};
  }
}

export async function requireSession(
  c: Context,
): Promise<(SessionData & { userId: number }) | null> {
  const session = await readSession(c);
  if (typeof session.userId !== "number" || session.userId <= 0) return null;
  return session as SessionData & { userId: number };
}

export async function saveSession(c: Context, data: SessionData): Promise<void> {
  const sealed = await sealData(data, {
    password: getSecret(),
    ttl: SESSION_TTL_SECONDS,
  });
  setCookie(c, SESSION_COOKIE_NAME, sealed, {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_SECONDS,
  });
}

export function destroySession(c: Context): void {
  deleteCookie(c, SESSION_COOKIE_NAME, { path: "/" });
}

export function unauthorizedResponse(c: Context) {
  return c.json({ error: "Not authenticated" }, 401);
}
