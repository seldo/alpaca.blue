import { NextRequest, NextResponse } from "next/server";
import { db } from "@/db";
import { persons, platformIdentities } from "@/db/schema";
import { and, eq, sql } from "drizzle-orm";
import { requireSession, unauthorizedResponse } from "@/lib/session";

// Extracts banner/header URL directly in MariaDB so we never transfer megabytes
// of rawProfile LONGTEXT JSON over the wire from RDS to Netlify.
const bannerUrlExpr = sql<string | null>`CASE
  WHEN ${platformIdentities.platform} = 'bluesky'
    THEN JSON_UNQUOTE(JSON_EXTRACT(${platformIdentities.rawProfile}, '$.banner'))
  WHEN ${platformIdentities.platform} = 'mastodon'
    THEN JSON_UNQUOTE(JSON_EXTRACT(${platformIdentities.rawProfile}, '$.header'))
  ELSE NULL
END`;

function cleanBanner(url: string | null): string | null {
  if (!url || url === "null" || url.endsWith("/headers/original/missing.png")) return null;
  return url;
}

const fullIdentityColumns = {
  id: platformIdentities.id,
  personId: platformIdentities.personId,
  platform: platformIdentities.platform,
  handle: platformIdentities.handle,
  did: platformIdentities.did,
  displayName: platformIdentities.displayName,
  avatarUrl: platformIdentities.avatarUrl,
  bio: platformIdentities.bio,
  profileUrl: platformIdentities.profileUrl,
  verifiedDomain: platformIdentities.verifiedDomain,
  isFollowed: platformIdentities.isFollowed,
  rawBanner: bannerUrlExpr,
};

function formatIdentity(row: {
  id: number;
  personId: number | null;
  platform: string;
  handle: string;
  did: string | null;
  displayName: string | null;
  avatarUrl: string | null;
  bio: string | null;
  profileUrl: string | null;
  verifiedDomain: string | null;
  isFollowed: boolean;
  rawBanner: string | null;
}) {
  return {
    id: row.id,
    personId: row.personId,
    platform: row.platform,
    handle: row.handle,
    did: row.did,
    displayName: row.displayName,
    avatarUrl: row.avatarUrl,
    bio: row.bio,
    profileUrl: row.profileUrl,
    verifiedDomain: row.verifiedDomain,
    isFollowed: row.isFollowed,
    bannerUrl: cleanBanner(row.rawBanner),
  };
}

export async function GET(request: NextRequest) {
  try {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const userId = session.userId!;

    const sp = request.nextUrl.searchParams;

    // Targeted single-person lookup (used by /persons/[id] — avoids loading
    // every identity in the DB just to view one person).
    const personIdParam = sp.get("personId");
    if (personIdParam && /^\d+$/.test(personIdParam)) {
      const pid = Number(personIdParam);
      const [[person], idents] = await Promise.all([
        db
          .select()
          .from(persons)
          .where(and(eq(persons.userId, userId), eq(persons.id, pid)))
          .limit(1),
        db
          .select(fullIdentityColumns)
          .from(platformIdentities)
          .where(and(eq(platformIdentities.userId, userId), eq(platformIdentities.personId, pid))),
      ]);
      return NextResponse.json({
        person: person ? { ...person, identities: idents.map(formatIdentity) } : null,
      });
    }

    // Targeted single-identity lookup (used by /identities/[id]).
    const identityIdParam = sp.get("identityId");
    if (identityIdParam && /^\d+$/.test(identityIdParam)) {
      const iid = Number(identityIdParam);
      const [ident] = await db
        .select(fullIdentityColumns)
        .from(platformIdentities)
        .where(and(eq(platformIdentities.userId, userId), eq(platformIdentities.id, iid)))
        .limit(1);
      return NextResponse.json({
        identity: ident ? formatIdentity(ident) : null,
      });
    }

    // Slim projection for client feed enrichment (id, personId, handle + person
    // displayName only — ~95% smaller payload and zero JSON extraction).
    if (sp.get("slim") === "1") {
      const [allPersons, allIdentities] = await Promise.all([
        db
          .select({ id: persons.id, displayName: persons.displayName })
          .from(persons)
          .where(eq(persons.userId, userId)),
        db
          .select({
            id: platformIdentities.id,
            personId: platformIdentities.personId,
            handle: platformIdentities.handle,
          })
          .from(platformIdentities)
          .where(eq(platformIdentities.userId, userId)),
      ]);
      return NextResponse.json({
        persons: allPersons.map((p) => [p.id, p.displayName ?? null] as const),
        identities: allIdentities.map((i) => [i.handle, i.id, i.personId ?? null] as const),
      });
    }

    // Full response for the /identities management page — queries run in
    // parallel, rawProfile is never transferred, and grouping is O(I).
    const [allPersons, allIdentities] = await Promise.all([
      db.select().from(persons).where(eq(persons.userId, userId)),
      db.select(fullIdentityColumns).from(platformIdentities).where(eq(platformIdentities.userId, userId)),
    ]);

    const byPerson = new Map<number, ReturnType<typeof formatIdentity>[]>();
    const unlinked: ReturnType<typeof formatIdentity>[] = [];
    for (const row of allIdentities) {
      const item = formatIdentity(row);
      if (item.personId !== null) {
        let list = byPerson.get(item.personId);
        if (!list) {
          list = [];
          byPerson.set(item.personId, list);
        }
        list.push(item);
      } else {
        unlinked.push(item);
      }
    }

    const personsWithIdentities = allPersons.map((person) => ({
      ...person,
      identities: byPerson.get(person.id) ?? [],
    }));

    return NextResponse.json({
      persons: personsWithIdentities,
      unlinked,
    });
  } catch (err) {
    console.error("Error fetching identities:", err);
    return NextResponse.json(
      { error: "Failed to fetch identities" },
      { status: 500 },
    );
  }
}
