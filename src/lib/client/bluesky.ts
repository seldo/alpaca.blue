// Client-side Bluesky access. The browser calls the user's PDS directly (XRPC
// is CORS-enabled), authenticating with a brokered access token + DPoP key (see
// /api/bluesky/credentials), signing its own DPoP proofs.
//
// Bluesky's PDS issues *secp256k1* (ES256K) DPoP keys, which WebCrypto's
// `subtle` can't handle (it only supports the NIST P-curves). So secp256k1
// signing goes through @noble/curves; P-256 keys (if a server ever issues one)
// fall back to WebCrypto. Either way the JWS signature is a raw r‖s pair, the
// JOSE wire format — no JWT library needed.
//
// Token *refresh* is delegated back to the server (POST .../refresh) so the
// one-time-use Bluesky refresh token stays server-owned and serialized.

import { secp256k1 } from "@noble/curves/secp256k1.js";
import type { ClientPost } from "./types";
import type { RawReaction } from "@/lib/reactions";
import { mapBlueskyFeedItem } from "./transform-bluesky";
import { attachDedupeHashes } from "./dedup";

export interface BlueskyPostParams {
  text: string;
  replyTo?: { uri: string; cid: string };
  replyRoot?: { uri: string; cid: string };
  quote?: { uri: string; cid: string };
  images?: { image: unknown; alt: string }[]; // blob refs from uploadBlob
}

export interface BlueskyCredentials {
  did: string;
  pdsUrl: string;
  accessToken: string;
  dpopPrivateJwk: JsonWebKey;
  expiresAt: string | null;
}

const textEncoder = new TextEncoder();

// ── base64url + JWT helpers ────────────────────────────────

function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlText(s: string): string {
  return b64url(textEncoder.encode(s));
}
function b64urlToBytes(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/");
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function b64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

// First app.bsky.richtext.facet#link URI in a facet set, if any.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function firstLinkFacet(facets: any[] | undefined): string | undefined {
  for (const facet of facets ?? []) {
    for (const feature of facet.features ?? []) {
      if (feature?.$type === "app.bsky.richtext.facet#link" && typeof feature.uri === "string") {
        return feature.uri;
      }
    }
  }
  return undefined;
}
async function sha256b64url(s: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(s));
  return b64url(digest);
}

function readStoredNonce(pdsUrl: string): string | null {
  try {
    return sessionStorage.getItem(`alpaca:dpop-nonce:${pdsUrl}`);
  } catch {
    return null;
  }
}

function writeStoredNonce(pdsUrl: string, nonce: string): void {
  try {
    sessionStorage.setItem(`alpaca:dpop-nonce:${pdsUrl}`, nonce);
  } catch {
    // ignore storage quota / private-mode errors
  }
}

// Reads the RFC 6750 error code out of a WWW-Authenticate challenge.
function wwwAuthError(res: Response): string | null {
  const m = (res.headers.get("WWW-Authenticate") || "").match(/error="([^"]+)"/);
  return m ? m[1] : null;
}

// ── Client ─────────────────────────────────────────────────

export class BlueskyClient {
  private creds: BlueskyCredentials;
  private alg = ""; // "ES256K" (secp256k1) | "ES256" (P-256)
  private publicJwk: JsonWebKey | null = null;
  private secpPriv: Uint8Array | null = null; // secp256k1 private scalar
  private webcryptoKey: CryptoKey | null = null; // P-256 signing key
  // The PDS issues a rotating DPoP nonce; we echo the latest one back. Persisted
  // in sessionStorage per PDS so reloads skip the initial 401 handshake RTT.
  private nonce: string | null = null;
  // Cached SHA-256(accessToken) for the DPoP `ath` claim (access token stays
  // constant for ~1-2h, so hashing per request was wasted WebCrypto IPC).
  private athToken: string | null = null;
  private athValue: string | null = null;
  // In-flight token refresh, shared by every request that hits invalid_token.
  private refreshing: Promise<void> | null = null;

  // One client per page session. Separate instances each held their own token
  // and refreshed independently, so one expiry could fan out into several
  // serialized server-side refreshes, each rotating the token out from under
  // the others. Every caller (feed hooks, compose, post/person pages, mirror
  // resolution) now shares this instance.
  private static shared: Promise<BlueskyClient | null> | null = null;

  private constructor(creds: BlueskyCredentials) {
    this.creds = creds;
    this.nonce = readStoredNonce(creds.pdsUrl);
  }

  // Seeds the shared client directly from SSR/bootstrap credentials, skipping
  // the /api/bluesky/credentials round-trip on cold boot.
  static seed(creds: BlueskyCredentials | null): void {
    if (!creds || BlueskyClient.shared) return;
    const p = (async () => {
      const client = new BlueskyClient(creds);
      await client.importKey();
      return client;
    })();
    BlueskyClient.shared = p;
    p.catch(() => {
      if (BlueskyClient.shared === p) BlueskyClient.shared = null;
    });
  }

  // Returns the shared client, loading credentials and importing the DPoP key
  // on first use. Resolves null when the user has no Bluesky session. Null and
  // failures aren't cached, so a later call can retry.
  static create(): Promise<BlueskyClient | null> {
    if (!BlueskyClient.shared) {
      const p = BlueskyClient.load();
      BlueskyClient.shared = p;
      p.then(
        (c) => { if (!c && BlueskyClient.shared === p) BlueskyClient.shared = null; },
        () => { if (BlueskyClient.shared === p) BlueskyClient.shared = null; },
      );
    }
    return BlueskyClient.shared;
  }

  // Drops the shared client (logout / account change).
  static resetShared(): void {
    BlueskyClient.shared = null;
  }

  private static async load(): Promise<BlueskyClient | null> {
    const res = await fetch("/api/bluesky/credentials");
    if (!res.ok) return null;
    const data = await res.json();
    if (!data.bluesky) return null;
    const client = new BlueskyClient(data.bluesky);
    await client.importKey();
    return client;
  }

  private async importKey(): Promise<void> {
    const jwk = this.creds.dpopPrivateJwk;
    // The proof header embeds only the public EC params (kty/crv/x/y); the
    // server verifies the proof against them.
    this.publicJwk = { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };

    if (jwk.crv === "secp256k1") {
      this.alg = "ES256K";
      this.secpPriv = b64urlToBytes(jwk.d!); // 32-byte private scalar
    } else if (jwk.crv === "P-256") {
      this.alg = "ES256";
      this.webcryptoKey = await crypto.subtle.importKey(
        "jwk",
        { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d },
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
    } else {
      throw new Error(`Unsupported DPoP key curve: ${jwk.crv}`);
    }
  }

  // Signs `header.payload` (ES256K via noble, or ES256 via WebCrypto) and
  // returns the compact JWS. Both paths emit a raw r‖s signature.
  private async signJwt(header: Record<string, unknown>, payload: Record<string, unknown>): Promise<string> {
    const signingInput = `${b64urlText(JSON.stringify(header))}.${b64urlText(JSON.stringify(payload))}`;
    let sig: Uint8Array;
    if (this.alg === "ES256K") {
      // prehash:true → noble applies secp256k1's SHA-256; lowS:true canonicalizes.
      sig = secp256k1.sign(textEncoder.encode(signingInput), this.secpPriv!, { lowS: true, prehash: true });
    } else {
      const raw = await crypto.subtle.sign(
        { name: "ECDSA", hash: "SHA-256" },
        this.webcryptoKey!,
        textEncoder.encode(signingInput),
      );
      sig = new Uint8Array(raw);
    }
    return `${signingInput}.${b64url(sig)}`;
  }

  private async getAth(accessToken: string): Promise<string> {
    if (this.athToken === accessToken && this.athValue) return this.athValue;
    const val = await sha256b64url(accessToken);
    this.athToken = accessToken;
    this.athValue = val;
    return val;
  }

  private async makeProof(method: string, url: URL, accessToken: string): Promise<string> {
    const payload: Record<string, unknown> = {
      jti: crypto.randomUUID(),
      htm: method,
      htu: url.origin + url.pathname, // RFC 9449: no query/fragment
      iat: Math.floor(Date.now() / 1000),
      ath: await this.getAth(accessToken),
    };
    if (this.nonce) payload.nonce = this.nonce;
    return this.signJwt({ typ: "dpop+jwt", alg: this.alg, jwk: this.publicJwk! }, payload);
  }

  // Issues a DPoP-authenticated request to the PDS, transparently handling the
  // two recoverable 401s: `use_dpop_nonce` (retry with the nonce the server just
  // handed us) and `invalid_token` (refresh via the server, then retry). The
  // depth guard bounds retries — each recoverable error advances the token or
  // nonce, so it can't loop.
  private async request(
    method: string,
    pathname: string,
    opts: { json?: unknown; blob?: { data: Uint8Array; type: string } } = {},
    depth = 0,
  ): Promise<Response> {
    const url = new URL(pathname, this.creds.pdsUrl);
    const accessToken = this.creds.accessToken; // the token this attempt uses
    const headers: Record<string, string> = {
      Authorization: `DPoP ${accessToken}`,
      DPoP: await this.makeProof(method, url, accessToken),
    };
    let body: BodyInit | undefined;
    if (opts.json !== undefined) {
      headers["Content-Type"] = "application/json";
      body = JSON.stringify(opts.json);
    } else if (opts.blob) {
      headers["Content-Type"] = opts.blob.type;
      body = opts.blob.data as unknown as BodyInit;
    }

    // DPoP proofs don't cover the body, so retries can reuse `opts` unchanged.
    const res = await fetch(url.toString(), { method, headers, body });

    const nonce = res.headers.get("DPoP-Nonce");
    if (nonce && nonce !== this.nonce) {
      this.nonce = nonce;
      writeStoredNonce(this.creds.pdsUrl, nonce);
    }

    if (res.status === 401 && depth < 4) {
      const err = wwwAuthError(res);
      if (err === "use_dpop_nonce") return this.request(method, pathname, opts, depth + 1);
      if (err === "invalid_token") {
        // If another request already replaced the token while this one was in
        // flight, just retry with the new one instead of refreshing again.
        if (this.creds.accessToken === accessToken) await this.refresh(accessToken);
        return this.request(method, pathname, opts, depth + 1);
      }
    }
    return res;
  }

  get did(): string {
    return this.creds.did;
  }

  // Creates a record in the user's repo (likes, reposts, posts). Returns the
  // new record's AT URI + CID.
  private async createRecord(
    collection: string,
    record: Record<string, unknown>,
  ): Promise<{ uri: string; cid: string }> {
    const res = await this.request("POST", "/xrpc/com.atproto.repo.createRecord", {
      json: { repo: this.creds.did, collection, record },
    });
    if (!res.ok) throw new Error(`createRecord ${collection} failed: ${res.status}`);
    return res.json();
  }

  async like(uri: string, cid: string): Promise<{ uri: string; cid: string }> {
    return this.createRecord("app.bsky.feed.like", {
      subject: { uri, cid },
      createdAt: new Date().toISOString(),
    });
  }

  async repost(uri: string, cid: string): Promise<{ uri: string; cid: string }> {
    return this.createRecord("app.bsky.feed.repost", {
      subject: { uri, cid },
      createdAt: new Date().toISOString(),
    });
  }

  // Resolves a handle to a DID (for @-mention facets). Unauthenticated XRPC,
  // but we route it through the DPoP path for simplicity.
  async resolveHandle(handle: string): Promise<string> {
    const res = await this.request(
      "GET",
      `/xrpc/com.atproto.identity.resolveHandle?handle=${encodeURIComponent(handle)}`,
    );
    if (!res.ok) throw new Error(`resolveHandle failed: ${res.status}`);
    return (await res.json()).did;
  }

  async uploadBlob(file: File): Promise<unknown> {
    return this.uploadBlobBytes(new Uint8Array(await file.arrayBuffer()), file.type);
  }

  private async uploadBlobBytes(data: Uint8Array, type: string): Promise<unknown> {
    const res = await this.request("POST", "/xrpc/com.atproto.repo.uploadBlob", {
      blob: { data, type },
    });
    if (!res.ok) throw new Error(`uploadBlob failed: ${res.status}`);
    return (await res.json()).blob;
  }

  // Builds an app.bsky.embed.external for a bare-link post. The OG metadata +
  // thumb bytes come from the server (CORS); the thumb blob is uploaded here.
  private async buildExternalEmbed(uri: string): Promise<Record<string, unknown> | null> {
    try {
      const res = await fetch(`/api/bluesky/link-card?url=${encodeURIComponent(uri)}`);
      if (!res.ok) return null;
      const { card } = await res.json();
      if (!card) return null;
      let thumb: unknown;
      if (card.thumb) {
        thumb = await this.uploadBlobBytes(b64ToBytes(card.thumb.base64), card.thumb.mimeType);
      }
      return {
        $type: "app.bsky.embed.external",
        external: {
          uri: card.url,
          title: card.title || card.url,
          description: card.description || "",
          ...(thumb ? { thumb } : {}),
        },
      };
    } catch {
      return null;
    }
  }

  // Creates a feed post. Lazily loads the facet detector + TLD list so read-only
  // feed loads never download or parse them. For bare-link posts (no images/quote),
  // attaches a rich link-preview card. Bluesky allows one embed per post, so
  // images > quote > link card.
  async post(params: BlueskyPostParams): Promise<{ uri: string; cid: string }> {
    const [{ detectBlueskyFacets }, { expandBareDomains }] = await Promise.all([
      import("./richtext"),
      import("@/lib/expand-bare-domains"),
    ]);
    const text = expandBareDomains(params.text.trim());
    const facets = await detectBlueskyFacets(text, (h) => this.resolveHandle(h));

    const record: Record<string, unknown> = {
      $type: "app.bsky.feed.post",
      text,
      facets,
      createdAt: new Date().toISOString(),
    };
    if (params.replyTo) {
      record.reply = { root: params.replyRoot ?? params.replyTo, parent: params.replyTo };
    }
    if (params.images && params.images.length > 0) {
      record.embed = { $type: "app.bsky.embed.images", images: params.images };
    } else if (params.quote) {
      record.embed = {
        $type: "app.bsky.embed.record",
        record: { uri: params.quote.uri, cid: params.quote.cid },
      };
    } else {
      const linkUri = firstLinkFacet(facets);
      if (linkUri) {
        const external = await this.buildExternalEmbed(linkUri);
        if (external) record.embed = external;
      }
    }
    return this.createRecord("app.bsky.feed.post", record);
  }

  // Single-flight: concurrent 401s share one refresh. `staleToken` tells the
  // server which token failed, so it only rotates if that's still the current
  // one (another tab or a server-side call may have refreshed already).
  private refresh(staleToken: string): Promise<void> {
    this.refreshing ??= this.doRefresh(staleToken).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async doRefresh(staleToken: string): Promise<void> {
    const res = await fetch("/api/bluesky/credentials/refresh", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ staleToken }),
    });
    if (!res.ok) throw new Error("Bluesky session refresh failed");
    const data = await res.json();
    if (!data.bluesky) throw new Error("Bluesky session expired");
    // Only the access token rotates; the DPoP key (and thus signingKey) is
    // stable across refreshes.
    this.creds.accessToken = data.bluesky.accessToken;
    this.creds.expiresAt = data.bluesky.expiresAt;
  }

  // Fetches the home timeline and maps it to ClientPosts (with dedupe hashes).
  async getTimeline(limit = 50, cursor?: string): Promise<ClientPost[]> {
    const qs = new URLSearchParams({ limit: String(limit) });
    if (cursor) qs.set("cursor", cursor);
    const res = await this.request("GET", `/xrpc/app.bsky.feed.getTimeline?${qs}`);
    if (!res.ok) throw new Error(`Bluesky getTimeline failed: ${res.status}`);
    const data = await res.json();
    const items = (data.feed || []) as Parameters<typeof mapBlueskyFeedItem>[0][];
    return attachDedupeHashes(items.map(mapBlueskyFeedItem));
  }

  // Incremental poll helper: fetches a compact 15-item page first instead of 50
  // full hydrated posts on every 25s poll. If all 15 are unseen (busy period),
  // fetches one more page via cursor so nothing is missed.
  async getTimelineIncremental(knownKeys: ReadonlySet<string>): Promise<ClientPost[]> {
    const res = await this.request("GET", `/xrpc/app.bsky.feed.getTimeline?limit=15`);
    if (!res.ok) throw new Error(`Bluesky getTimeline failed: ${res.status}`);
    const data = await res.json();
    const items = (data.feed || []) as Parameters<typeof mapBlueskyFeedItem>[0][];
    const mapped = attachDedupeHashes(items.map(mapBlueskyFeedItem));
    const allUnseen =
      mapped.length >= 15 &&
      mapped.every((p) => !knownKeys.has(`bluesky:${p.platformPostId}`));
    if (allUnseen && data.cursor) {
      const more = await this.getTimeline(35, data.cursor).catch(() => []);
      return [...mapped, ...more];
    }
    return mapped;
  }

  // Fetches a single post by AT URI (for resolving cross-post mirror targets).
  async getPost(uri: string): Promise<ClientPost | null> {
    const res = await this.request(
      "GET",
      `/xrpc/app.bsky.feed.getPosts?uris[]=${encodeURIComponent(uri)}`,
    );
    if (!res.ok) return null;
    const post = ((await res.json()).posts || [])[0];
    if (!post) return null;
    const [cp] = await attachDedupeHashes([mapBlueskyFeedItem({ post })]);
    return cp;
  }

  // Fetches a post + its thread (ancestor chain + direct replies) for the detail
  // view. Returns mapped ClientPosts.
  async getPostThread(
    uri: string,
  ): Promise<{ ancestors: ClientPost[]; main: ClientPost | null; replies: ClientPost[] }> {
    const res = await this.request(
      "GET",
      `/xrpc/app.bsky.feed.getPostThread?uri=${encodeURIComponent(uri)}&depth=1&parentHeight=10`,
    );
    if (!res.ok) throw new Error(`Bluesky getPostThread failed: ${res.status}`);
    const thread = (await res.json()).thread;
    if (!thread?.post) return { ancestors: [], main: null, replies: [] };

    const main = mapBlueskyFeedItem({ post: thread.post });
    const ancestors: ClientPost[] = [];
    let parent = thread.parent;
    while (parent?.post) {
      ancestors.unshift(mapBlueskyFeedItem({ post: parent.post }));
      parent = parent.parent;
    }
    const replies: ClientPost[] = (thread.replies || [])
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .filter((r: any) => r?.post)
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      .map((r: any) => mapBlueskyFeedItem({ post: r.post }));

    await attachDedupeHashes([main, ...ancestors, ...replies]);
    return { ancestors, main, replies };
  }

  // Fetches a page of an author's feed (own profile or any actor). `filter` is
  // an app.bsky.feed.getAuthorFeed filter (e.g. posts_no_replies,
  // posts_with_media). Returns the page + a cursor for the next page.
  async getAuthorFeed(
    actor: string,
    opts: { filter?: string; cursor?: string; limit?: number } = {},
  ): Promise<{ posts: ClientPost[]; cursor: string | null }> {
    const qs = new URLSearchParams({ actor, limit: String(opts.limit ?? 40) });
    if (opts.filter) qs.set("filter", opts.filter);
    if (opts.cursor) qs.set("cursor", opts.cursor);
    const res = await this.request("GET", `/xrpc/app.bsky.feed.getAuthorFeed?${qs}`);
    if (!res.ok) throw new Error(`Bluesky getAuthorFeed failed: ${res.status}`);
    const data = await res.json();
    const items = (data.feed || []) as Parameters<typeof mapBlueskyFeedItem>[0][];
    return {
      posts: await attachDedupeHashes(items.map(mapBlueskyFeedItem)),
      cursor: data.cursor || null,
    };
  }

  // Full profile view (stats, banner, viewer.following) for the identity page.
  async getProfile(actor: string): Promise<Record<string, unknown>> {
    const res = await this.request(
      "GET",
      `/xrpc/app.bsky.actor.getProfile?actor=${encodeURIComponent(actor)}`,
    );
    if (!res.ok) throw new Error(`Bluesky getProfile failed: ${res.status}`);
    return res.json();
  }

  async follow(did: string): Promise<{ uri: string; cid: string }> {
    return this.createRecord("app.bsky.graph.follow", {
      subject: did,
      createdAt: new Date().toISOString(),
    });
  }

  // Deletes a record by AT URI (at://repo/collection/rkey). Used to unfollow
  // (the follow record's URI comes from the profile's viewer.following).
  async deleteRecord(uri: string): Promise<void> {
    const m = uri.match(/^at:\/\/([^/]+)\/([^/]+)\/(.+)$/);
    if (!m) return;
    const [, repo, collection, rkey] = m;
    const res = await this.request("POST", "/xrpc/com.atproto.repo.deleteRecord", {
      json: { repo, collection, rkey },
    });
    if (!res.ok) throw new Error(`deleteRecord failed: ${res.status}`);
  }

  // Hydrates up to N AT URIs via getPosts in parallel 25-item batches.
  private async fetchPostsBatch(
    uris: string[],
  ): Promise<Parameters<typeof mapBlueskyFeedItem>[0]["post"][]> {
    if (uris.length === 0) return [];
    const chunks: string[][] = [];
    for (let i = 0; i < uris.length; i += 25) chunks.push(uris.slice(i, i + 25));
    const batches = await Promise.all(
      chunks.map(async (chunk) => {
        const qs = chunk.map((u) => `uris[]=${encodeURIComponent(u)}`).join("&");
        const r = await this.request("GET", `/xrpc/app.bsky.feed.getPosts?${qs}`);
        if (!r.ok) return [];
        const pd = await r.json();
        return (pd.posts || []) as Parameters<typeof mapBlueskyFeedItem>[0]["post"][];
      }),
    );
    return batches.flat();
  }

  // Fetches mentions/replies/quotes AND like/repost/follow reactions in a SINGLE
  // listNotifications call, then hydrates all referenced post URIs in parallel
  // 25-item getPosts batches. Eliminates the duplicate listNotifications call and
  // serial hydration loops when rendering the Mentions feed.
  async getMentionsAndReactions(limit = 50): Promise<{
    mentions: ClientPost[];
    reactions: RawReaction[];
  }> {
    const res = await this.request(
      "GET",
      `/xrpc/app.bsky.notification.listNotifications?limit=${limit}`,
    );
    if (!res.ok) throw new Error(`Bluesky listNotifications failed: ${res.status}`);
    const data = await res.json();
    const notifs = (data.notifications || []) as Array<{
      reason: string;
      uri: string;
      reasonSubject?: string;
      record?: { subject?: { uri?: string } };
      author: { did: string; handle: string; displayName?: string; avatar?: string };
      indexedAt: string;
    }>;

    const mentionUris = [
      ...new Set(
        notifs
          .filter((n) => n.reason === "mention" || n.reason === "reply" || n.reason === "quote")
          .map((n) => n.uri),
      ),
    ];

    const reactionReasons = new Set([
      "like",
      "repost",
      "follow",
      "like-via-repost",
      "repost-via-repost",
    ]);
    const reacts = notifs.filter((n) => reactionReasons.has(n.reason));
    const subjectOf = (n: (typeof reacts)[number]) =>
      n.reason.endsWith("-via-repost") ? n.record?.subject?.uri : n.reasonSubject;

    // Only post URIs: likes can target starter packs / feeds / lists, and the
    // appview 500s the whole getPosts batch if any URI isn't a post.
    const subjectUris = [
      ...new Set(
        reacts
          .map(subjectOf)
          .filter((u): u is string => !!u && u.includes("/app.bsky.feed.post/")),
      ),
    ];

    // Hydrate both sets in a single deduplicated parallel batch.
    const allUris = [...new Set([...mentionUris, ...subjectUris])];
    const hydrated = await this.fetchPostsBatch(allUris);
    const byUri = new Map(hydrated.map((p) => [p.uri, p]));

    const mentionPosts: ClientPost[] = [];
    for (const uri of mentionUris) {
      const post = byUri.get(uri);
      if (!post) continue;
      const cp = mapBlueskyFeedItem({ post });
      cp.replyToMe = !!cp.replyToId;
      mentionPosts.push(cp);
    }

    const reactions: RawReaction[] = reacts.map((n) => {
      const subjectId = subjectOf(n) ?? null;
      const p = subjectId ? byUri.get(subjectId) : undefined;
      const rkey = p?.uri.split("/").pop();
      return {
        platform: "bluesky" as const,
        reactionType: n.reason.replace("-via-repost", "") as "like" | "repost" | "follow",
        subjectId,
        subjectExcerpt: p ? p.record?.text || "" : null,
        subjectUrl: p && rkey ? `https://bsky.app/profile/${p.author.handle}/post/${rkey}` : null,
        viaRepost: n.reason.endsWith("-via-repost"),
        reactor: {
          handle: n.author.handle,
          did: n.author.did,
          displayName: n.author.displayName || n.author.handle,
          avatarUrl: n.author.avatar || "",
          platformIdentityId: null,
          personId: null,
        },
        reactedAt: n.indexedAt,
      };
    });

    return {
      mentions: await attachDedupeHashes(mentionPosts),
      reactions,
    };
  }

  async getMentions(limit = 50): Promise<ClientPost[]> {
    return (await this.getMentionsAndReactions(limit)).mentions;
  }

  async getReactions(limit = 50): Promise<RawReaction[]> {
    return (await this.getMentionsAndReactions(limit)).reactions;
  }
}
