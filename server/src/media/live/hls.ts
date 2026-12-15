import { createHmac } from 'node:crypto';

const M3U8 = /^#EXTM3U\b/i;

/**
 * Rewrites every segment/playlist URI in an HLS manifest to a caller-provided
 * URL (the signed seg route). Relative URIs resolve against the upstream
 * manifest URL; comment and tag lines pass through untouched, including the
 * malformed `##` lines community playlists ship.
 */
export function rewriteManifest(manifest: string, upstreamBase: string, makeSegUrl: (uri: string) => string): string {
  if (!M3U8.test(manifest.trim())) return manifest;
  return manifest
    .split(/\r?\n/)
    .map((line) => {
      const raw = line.trim();
      if (!raw || raw.startsWith('#')) return line;
      try {
        return makeSegUrl(new URL(raw, upstreamBase).toString());
      } catch {
        return line;
      }
    })
    .join('\n');
}

/** Segments are addressed with the session token in the query (40–100 chars), so the HMAC key is that ticket. */
export function signSegmentUrl(token: string, sessionId: string, absoluteUrl: string): string {
  const signature = createHmac('sha256', token).update(absoluteUrl).digest('hex').slice(0, 32);
  const u = Buffer.from(absoluteUrl).toString('base64url');
  return `/api/v1/media/streams/live/${sessionId}/seg?ticket=${encodeURIComponent(token)}&u=${u}&s=${signature}`;
}

export function verifySegment(token: string, absoluteUrl: string, signature: string | null): boolean {
  if (!signature) return false;
  const expected = createHmac('sha256', token).update(absoluteUrl).digest('hex').slice(0, 32);
  return signature === expected && /^https?:\/\//i.test(absoluteUrl);
}
