export const NAS_INTENT_KEY = "radar-nas-intent";
export const NAS_INTENT_EVENT = "radar-nas-intent";

export type NasSubTab = "overview" | "pansou" | "subs" | "movie" | "bt" | "files" | "settings";

export type NasIntent = { sub?: NasSubTab; q?: string; ts: number };

export function writeNasIntent(opts: { sub?: NasSubTab; q?: string }): void {
  try {
    sessionStorage.setItem(NAS_INTENT_KEY, JSON.stringify({ ...opts, ts: Date.now() }));
  } catch { /* ignore */ }
  window.dispatchEvent(new Event(NAS_INTENT_EVENT));
  if (window.location.hash !== "#nas") {
    window.location.hash = "nas";
  }
}

export function consumeNasIntent(): { sub?: NasSubTab; q?: string } | null {
  try {
    const raw = sessionStorage.getItem(NAS_INTENT_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as NasIntent;
    if (!parsed || Date.now() - (parsed.ts || 0) > 120_000) return null;
    return { sub: parsed.sub, q: parsed.q };
  } catch {
    return null;
  }
}

/** 从资讯/福利标题提取适合盘搜的干净词 */
export function cleanSearchTitle(title: string): string {
  return title
    .replace(/【[^】]*】/g, " ")
    .replace(/^\s*\[[^\]]{1,60}\]\s*/g, "")
    .replace(/#[^\s#]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 50);
}

/** 从影视类资讯标题提取适合 MoviePilot 媒体检索的短词（去掉括号说明、季/集后缀之外的宣传词） */
export function cleanMovieTitle(title: string): string {
  const base = cleanSearchTitle(title)
    .replace(/[（(][^）)]*[）)]/g, " ")
    .replace(/第[一二三四五六七八九十0-9]+[季集话]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return base.slice(0, 30);
}
