// Lightweight Bluesky rich-text utilities (grapheme counting + facet detection).
// Replaces `import { RichText } from "@atproto/api"` on the client, which pulled
// >1.5 MB of un-tree-shakeable CommonJS lexicons/XRPC schemas into every page.

import { IANA_TLDS } from "@/lib/iana-tlds";

export interface DetectedFacet {
  $type?: string;
  index: { byteStart: number; byteEnd: number };
  features: Array<
    | { $type: "app.bsky.richtext.facet#mention"; did: string }
    | { $type: "app.bsky.richtext.facet#link"; uri: string }
    | { $type: "app.bsky.richtext.facet#tag"; tag: string }
  >;
}

const encoder = new TextEncoder();

// Cached Intl.Segmenter for O(N) zero-bundle grapheme counting (matches
// Bluesky's 300-grapheme post limit).
const graphemeSegmenter =
  typeof Intl !== "undefined" && "Segmenter" in Intl
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : null;

export function graphemeLength(text: string): number {
  if (!text) return 0;
  if (!graphemeSegmenter) return [...text].length;
  let count = 0;
  const iter = graphemeSegmenter.segment(text)[Symbol.iterator]();
  while (!iter.next().done) count++;
  return count;
}

// Same patterns as @atproto/api/dist/rich-text/util.js.
const MENTION_REGEX = /(^|\s|\()(@)([a-zA-Z0-9.-]+)(\b)/g;
const URL_REGEX =
  /(^|\s|\()((https?:\/\/[\S]+)|(([a-z][a-z0-9]*(\.[a-z0-9]+)+)[\S]*))/gim;
const TRAILING_PUNCTUATION_REGEX = /\p{P}+$/gu;
// eslint-disable-next-line no-misleading-character-class
const TAG_REGEX = /(^|\s)[#＃]((?!\ufe0f)[^\s\u00AD\u2060\u200A\u200B\u200C\u200D\u20e2]*[^\d\s\p{P}\u00AD\u2060\u200A\u200B\u200C\u200D\u20e2]+[^\s\u00AD\u2060\u200A\u200B\u200C\u200D\u20e2]*)?/gu;
const CASHTAG_REGEX =
  /(^|\s|\()\$([A-Za-z][A-Za-z0-9]{0,4})(?=\s|$|[.,;:!?)"'\u2019])/gu;

function isValidDomain(host: string): boolean {
  const lower = host.toLowerCase();
  const lastDot = lower.lastIndexOf(".");
  if (lastDot < 1 || lastDot === lower.length - 1) return false;
  return IANA_TLDS.has(lower.slice(lastDot + 1));
}

function utf16ToUtf8Index(text: string, utf16Idx: number): number {
  return encoder.encode(text.slice(0, utf16Idx)).byteLength;
}

// Detects mention, link, hashtag, and cashtag facets and resolves @-mention
// handles to DIDs in parallel. Mirrors RichText.detectFacets().
export async function detectBlueskyFacets(
  text: string,
  resolveHandle: (handle: string) => Promise<string>,
): Promise<DetectedFacet[] | undefined> {
  if (!text) return undefined;
  const facets: DetectedFacet[] = [];

  // Mentions (collect handles to resolve in parallel)
  const mentionFacets: Array<{ facet: DetectedFacet; handle: string }> = [];
  MENTION_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MENTION_REGEX.exec(text))) {
    const handle = match[3];
    if (!isValidDomain(handle) && !handle.endsWith(".test")) continue;
    const start = text.indexOf(handle, match.index) - 1;
    const facet: DetectedFacet = {
      $type: "app.bsky.richtext.facet",
      index: {
        byteStart: utf16ToUtf8Index(text, start),
        byteEnd: utf16ToUtf8Index(text, start + handle.length + 1),
      },
      features: [{ $type: "app.bsky.richtext.facet#mention", did: handle }],
    };
    mentionFacets.push({ facet, handle });
  }

  // Links
  URL_REGEX.lastIndex = 0;
  while ((match = URL_REGEX.exec(text))) {
    let uri = match[2];
    if (!uri.startsWith("http")) {
      const domain = match[5];
      if (!domain || !isValidDomain(domain)) continue;
      uri = `https://${uri}`;
    }
    const start = text.indexOf(match[2], match.index);
    let end = start + match[2].length;
    if (/[.,;:!?]$/.test(uri)) {
      uri = uri.slice(0, -1);
      end--;
    }
    if (/[)]$/.test(uri) && !uri.includes("(")) {
      uri = uri.slice(0, -1);
      end--;
    }
    facets.push({
      index: {
        byteStart: utf16ToUtf8Index(text, start),
        byteEnd: utf16ToUtf8Index(text, end),
      },
      features: [{ $type: "app.bsky.richtext.facet#link", uri }],
    });
  }

  // Hashtags
  TAG_REGEX.lastIndex = 0;
  while ((match = TAG_REGEX.exec(text))) {
    const leading = match[1];
    let tag = match[2];
    if (!tag) continue;
    tag = tag.trim().replace(TRAILING_PUNCTUATION_REGEX, "");
    if (tag.length === 0 || tag.length > 64) continue;
    const start = match.index + leading.length;
    facets.push({
      index: {
        byteStart: utf16ToUtf8Index(text, start),
        byteEnd: utf16ToUtf8Index(text, start + 1 + tag.length),
      },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag }],
    });
  }

  // Cashtags
  CASHTAG_REGEX.lastIndex = 0;
  while ((match = CASHTAG_REGEX.exec(text))) {
    const leading = match[1];
    const raw = match[2];
    if (!raw) continue;
    const ticker = raw.toUpperCase();
    const start = match.index + leading.length;
    facets.push({
      index: {
        byteStart: utf16ToUtf8Index(text, start),
        byteEnd: utf16ToUtf8Index(text, start + 1 + ticker.length),
      },
      features: [{ $type: "app.bsky.richtext.facet#tag", tag: `$${ticker}` }],
    });
  }

  // Resolve mention handles to DIDs in parallel; omit mentions that don't resolve
  // (matches RichText.detectFacets behavior).
  if (mentionFacets.length > 0) {
    const uniqueHandles = [...new Set(mentionFacets.map((m) => m.handle))];
    const resolved = new Map<string, string>();
    await Promise.all(
      uniqueHandles.map(async (handle) => {
        try {
          const did = await resolveHandle(handle);
          if (did) resolved.set(handle, did);
        } catch {
          // ignore unresolvable mention
        }
      }),
    );
    for (const { facet, handle } of mentionFacets) {
      const did = resolved.get(handle);
      if (did) {
        facet.features = [{ $type: "app.bsky.richtext.facet#mention", did }];
        facets.push(facet);
      }
    }
  }

  facets.sort((a, b) => a.index.byteStart - b.index.byteStart);
  return facets.length > 0 ? facets : undefined;
}
