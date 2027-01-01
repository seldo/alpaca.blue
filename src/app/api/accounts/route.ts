import { NextResponse } from "next/server";
import { db } from "@/db";
import { connectedAccounts, platformIdentities } from "@/db/schema";
import { eq, and, sql } from "drizzle-orm";
import { requireSession, unauthorizedResponse } from "@/lib/session";

const bannerUrlExpr = sql<string | null>`CASE
  WHEN ${connectedAccounts.platform} = 'bluesky'
    THEN JSON_UNQUOTE(JSON_EXTRACT(${platformIdentities.rawProfile}, '$.banner'))
  WHEN ${connectedAccounts.platform} = 'mastodon'
    THEN JSON_UNQUOTE(JSON_EXTRACT(${platformIdentities.rawProfile}, '$.header'))
  ELSE NULL
END`;

function cleanBanner(url: string | null): string | null {
  if (!url || url === "null" || url.endsWith("/headers/original/missing.png")) return null;
  return url;
}

export async function GET() {
  try {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const userId = session.userId!;

    // Pull the connected accounts and join only the needed identity columns
    // (extracting bannerUrl in SQL so rawProfile LONGTEXT never crosses the wire).
    const rows = await db
      .select({
        id: connectedAccounts.id,
        platform: connectedAccounts.platform,
        handle: connectedAccounts.handle,
        lastSyncAt: connectedAccounts.lastSyncAt,
        createdAt: connectedAccounts.createdAt,
        displayName: platformIdentities.displayName,
        avatarUrl: platformIdentities.avatarUrl,
        bio: platformIdentities.bio,
        profileUrl: platformIdentities.profileUrl,
        rawBanner: bannerUrlExpr,
      })
      .from(connectedAccounts)
      .leftJoin(
        platformIdentities,
        and(
          eq(platformIdentities.userId, connectedAccounts.userId),
          eq(platformIdentities.platform, connectedAccounts.platform),
          eq(platformIdentities.handle, connectedAccounts.handle),
        ),
      )
      .where(eq(connectedAccounts.userId, userId));

    const accounts = rows.map((r) => ({
      id: r.id,
      platform: r.platform,
      handle: r.handle,
      lastSyncAt: r.lastSyncAt,
      createdAt: r.createdAt,
      displayName: r.displayName ?? null,
      avatarUrl: r.avatarUrl ?? null,
      bio: r.bio ?? null,
      bannerUrl: cleanBanner(r.rawBanner),
      profileUrl: r.profileUrl ?? null,
    }));

    return NextResponse.json(accounts);
  } catch (error) {
    console.error("[api/accounts] error:", error);
    return NextResponse.json(
      { error: "Failed to fetch accounts" },
      { status: 500 },
    );
  }
}
