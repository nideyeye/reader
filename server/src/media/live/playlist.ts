import { badRequest } from '../../lib/errors.ts';

export interface LiveChannelDraft {
  name: string;
  url: string;
  group: string;
  logo: string | null;
  responseMs: number | null;
}

const ATTRS = /([\w-]+)="([^"]*)"/g;
const HTTP = /^https?:\/\//i;

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Malformed % escapes appear in real playlists; keep the raw segment instead of failing the refresh.
    return value;
  }
}

/**
 * Tolerant M3U/plain-text playlist reader for community IPTV lists: stray
 * `##` lines, attribute-less EXTINF and "name,url" lines are all part of the
 * format in the wild (best-fan/iptv-sources ships all of these).
 */
export function parsePlaylist(text: string): LiveChannelDraft[] {
  if (typeof text !== 'string' || text.length > 20 * 1024 * 1024) throw badRequest('invalid playlist');
  const drafts: LiveChannelDraft[] = [];
  const seen = new Set<string>();
  let pending: { name: string; group: string; logo: string | null; responseMs: number | null } | null = null;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#')) {
      // A second `#` prefix (##EXT-X-VERSION) and other directives are noise; only EXTINF carries metadata.
      pending = line.startsWith('#EXTINF') ? extinf(line) : pending;
      continue;
    }
    if (!HTTP.test(line)) {
      // "名称,URL" plain-text entries (common in Chinese IPTV lists).
      const comma = line.indexOf(',');
      const url = comma >= 0 ? line.slice(comma + 1).trim() : line;
      if (!HTTP.test(url)) continue;
      push({ name: comma >= 0 ? line.slice(0, comma).trim() : url, group: '其他', logo: null, responseMs: null, url });
      pending = null;
      continue;
    }
    push({
      name: pending?.name || safeDecode(line.slice(line.lastIndexOf('/') + 1).split('?')[0] ?? '') || line,
      group: pending?.group || '其他',
      logo: pending?.logo ?? null,
      responseMs: pending?.responseMs ?? null,
      url: line,
    });
    pending = null;
  }
  return drafts;

  function push(draft: LiveChannelDraft): void {
    if (seen.has(draft.url)) return;
    seen.add(draft.url);
    drafts.push(draft);
  }

  function extinf(line: string): { name: string; group: string; logo: string | null; responseMs: number | null } {
    const comma = line.indexOf(',');
    const attrs: Record<string, string> = {};
    // `#EXTINF:5 group-title="卫视频道"` (no comma, no title) is a real-world line: scan the whole prefix.
    for (const match of line.slice(0, comma >= 0 ? comma : line.length).matchAll(ATTRS)) attrs[match[1]!] = match[2]!;
    const ms = Number.parseInt(attrs['response-time'] ?? '', 10);
    return {
      name: comma >= 0 ? line.slice(comma + 1).trim() : '',
      group: attrs['group-title']?.trim() || '其他',
      logo: attrs['tvg-logo']?.trim() || null,
      responseMs: Number.isFinite(ms) && ms >= 0 ? ms : null,
    };
  }
}
