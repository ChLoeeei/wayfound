/**
 * Reading a Xiaohongshu share link (plan item 40). Approach after
 * JoeanAmier/XHS-Downloader (GPL-3.0: only the approach is followed, no code
 * copied): a public note page embeds its data as `window.__INITIAL_STATE__`,
 * readable without logging in; short links (xhslink.com) redirect to it.
 *
 *   - only xhslink.com and (www.)xiaohongshu.com pages are requested; every
 *     redirect is followed by hand and checked, and one leading anywhere else
 *     stops the read
 *   - images only from Xiaohongshu's image hosts (*.xhscdn.com,
 *     ci.xiaohongshu.com), at most MAX_SCREENSHOTS, each ≤ 6 MB, decoded and
 *     checked like an upload
 *   - the extracted places are cached by note id (never the note text)
 *   - anything unreadable (old link, login wall, anti-bot page) →
 *     XhsLinkError, and the user is asked to send screenshots instead
 */
import { MAX_IMAGE_BYTES, sniffImage, stripMetadata, type ImageKind } from './photo';
import { MAX_SCREENSHOTS, type XhsResult } from './xhs';

// rednote.com is Xiaohongshu's international domain; xiaohongshu.com redirects there outside mainland China.
export const NOTE_HOSTS = new Set(['xhslink.com', 'www.xhslink.com', 'xiaohongshu.com', 'www.xiaohongshu.com', 'rednote.com', 'www.rednote.com']);
const IMAGE_HOST = /(^|\.)xhscdn\.com$|^ci\.xiaohongshu\.com$/;
const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const TIMEOUT_MS = 10_000;

export class XhsLinkError extends Error {
  constructor(
    readonly code: 'not_xhs' | 'redirect_elsewhere' | 'login_required' | 'unreadable' | 'network',
    message: string,
  ) {
    super(message);
    this.name = 'XhsLinkError';
  }
}

/** The first Xiaohongshu link in a message, or null. */
export function findXhsUrl(text: string): string | null {
  const m = /https?:\/\/(?:www\.)?(?:xhslink\.com|xiaohongshu\.com|rednote\.com)\/[^\s，。、"'<>）)]+/i.exec(text);
  return m ? m[0] : null;
}

/**
 * The note title in the text the app copies with a share link
 * ("广州江南西探店 | 🍸心斋 bar 又去… https://xhslink.com/o/… Copy and open rednote to view the note"):
 * everything except the link and the app's boilerplate. Used when the page itself needs a login.
 */
export function shareTitleOf(text: string): string {
  return text
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/Copy and open (?:rednote|Xiaohongshu|RED) to view the note\.?/gi, ' ')
    .replace(/复制(?:后)?打开(?:【)?小红书(?:】)?[^\n]*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
}

export function isNoteHost(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === 'https:' || u.protocol === 'http:') && NOTE_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** The note id in a note page URL (/explore/<id>, /discovery/item/<id>). */
export function noteIdOf(url: string): string | null {
  const m = /\/(?:explore|discovery\/item)\/([0-9a-f]{16,32})/i.exec(url);
  return m ? m[1] : null;
}

async function get(url: string, fetchImpl: typeof fetch): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    return await fetchImpl(url, { redirect: 'manual', signal: controller.signal, headers: { 'User-Agent': UA, Accept: 'text/html,application/xhtml+xml', 'Accept-Language': 'zh-CN,zh;q=0.9' } });
  } catch (err: any) {
    throw new XhsLinkError('network', `Could not reach Xiaohongshu: ${err?.message ?? err}`);
  } finally {
    clearTimeout(timer);
  }
}

/** Follows redirects by hand, refusing any hop off the note hosts; returns the final page URL and HTML. */
export async function fetchNotePage(url: string, fetchImpl: typeof fetch = fetch): Promise<{ url: string; html: string }> {
  if (!isNoteHost(url)) throw new XhsLinkError('not_xhs', 'Only xhslink.com and xiaohongshu.com links are read.');
  let current = url;
  for (let hop = 0; hop < 5; hop++) {
    const res = await get(current, fetchImpl);
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) throw new XhsLinkError('unreadable', 'Redirect without a target.');
      const next = new URL(loc, current).toString();
      if (!isNoteHost(next)) throw new XhsLinkError('redirect_elsewhere', `The link leads off Xiaohongshu (${new URL(next).hostname}); not followed.`);
      if (/\/(?:login|website-login)\b/.test(new URL(next).pathname)) throw new XhsLinkError('login_required', 'Xiaohongshu asks for a login to show this note.');
      current = next;
      continue;
    }
    if (!res.ok) throw new XhsLinkError('unreadable', `Xiaohongshu answered HTTP ${res.status}.`);
    return { url: current, html: await res.text() };
  }
  throw new XhsLinkError('unreadable', 'Too many redirects.');
}

export interface NoteContent {
  noteId: string;
  title: string;
  desc: string;
  imageUrls: string[];
}

/** The note in a page's `window.__INITIAL_STATE__` (JavaScript object literal: `undefined` → null). */
export function parseNotePage(html: string, pageUrl: string): NoteContent {
  const m = /window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})\s*<\/script>/.exec(html);
  if (!m) throw new XhsLinkError('unreadable', 'The page has no note data (login wall or anti-bot page).');
  let state: any;
  try {
    state = JSON.parse(m[1].replace(/\bundefined\b/g, 'null'));
  } catch {
    throw new XhsLinkError('unreadable', 'The note data could not be read.');
  }
  const map = state?.note?.noteDetailMap ?? {};
  const id = noteIdOf(pageUrl) ?? state?.note?.firstNoteId ?? Object.keys(map)[0];
  const note = map?.[id]?.note ?? Object.values<any>(map)[0]?.note;
  if (!note || (!note.title && !note.desc && !note.imageList?.length)) throw new XhsLinkError('unreadable', 'The note is empty or not public.');
  const imageUrls: string[] = (note.imageList ?? [])
    .map((img: any) => img?.urlDefault ?? img?.url ?? img?.infoList?.find((i: any) => i?.imageScene === 'WB_DFT')?.url ?? img?.infoList?.[0]?.url)
    .filter((u: unknown): u is string => typeof u === 'string')
    .map((u: string) => (u.startsWith('//') ? `https:${u}` : u))
    .filter((u: string) => {
      try {
        return IMAGE_HOST.test(new URL(u).hostname);
      } catch {
        return false;
      }
    })
    .slice(0, MAX_SCREENSHOTS);
  return { noteId: String(note.noteId ?? id ?? ''), title: String(note.title ?? '').slice(0, 200), desc: String(note.desc ?? '').slice(0, 6000), imageUrls };
}

/** The note's images, checked like uploads (type sniffed, ≤ 6 MB, metadata stripped). Failures are skipped. */
export async function fetchNoteImages(urls: string[], fetchImpl: typeof fetch = fetch): Promise<Array<{ kind: ImageKind; bytes: Buffer }>> {
  const out: Array<{ kind: ImageKind; bytes: Buffer }> = [];
  for (const url of urls.slice(0, MAX_SCREENSHOTS)) {
    try {
      if (!IMAGE_HOST.test(new URL(url).hostname)) continue;
      const res = await get(url, fetchImpl);
      if (!res.ok) continue;
      const bytes = Buffer.from(await res.arrayBuffer());
      if (bytes.length > MAX_IMAGE_BYTES) continue;
      const kind = sniffImage(bytes);
      if (!kind) continue;
      out.push({ kind, bytes: stripMetadata(kind, bytes) });
    } catch {
      // one image less
    }
  }
  return out;
}

const cache = new Map<string, XhsResult>();
const CACHE_MAX = 500;

export function cachedNote(noteId: string): XhsResult | undefined {
  return cache.get(noteId);
}

export function cacheNote(noteId: string, result: XhsResult) {
  if (!noteId) return;
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(noteId, result);
}

/** Test hook. */
export function __clearNoteCache() {
  cache.clear();
}
