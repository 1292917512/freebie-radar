/**
 * NAS 中枢 · 内网服务客户端（PanSou / qBittorrent / MoviePilot / OpenList）。
 * 统一走直连（proxy=""），绝不走外网 mihomo 代理，避免内网请求绕路或代理不可用导致内网服务不可达。
 */
import { createHttp, type HttpClient } from "../http.ts";
import { getNasSettings, type NasHubSettings } from "./settings.ts";
import { effectivePansouUrl, isEmbeddedPanSouEnabled } from "./pansou-embedded.ts"; // [nas-hub]

export function directHttp(timeoutMs = 12_000): HttpClient {
  return createHttp({ proxy: "", timeoutMs, gapMs: 0, disableCurl: true });
}

function safeText(v: unknown, max = 300): string {
  const s = typeof v === "string" ? v : typeof v === "number" ? String(v) : "";
  return s.length > max ? s.slice(0, max) : s;
}

/** 将任意受支持链接转换为可推送下载的地址列表 */
export function parseDownloadUrls(input: unknown): string[] {
  const rawList = Array.isArray(input) ? input : typeof input === "string" ? input.split(/[\r\n]+/) : [];
  const out: string[] = [];
  for (const raw of rawList) {
    const s = String(raw ?? "").trim();
    if (!s || s.length > 8192) continue;
    if (!/^(magnet:\?xt=urn:btih:|https?:\/\/)/i.test(s)) continue;
    if (!out.includes(s)) out.push(s);
  }
  if (out.length > 50) throw new Error("单次最多推送 50 条下载链接");
  return out;
}

/** 构造 qBittorrent 兼容的 multipart/form-data 文本体（body 为 string 可过 http.ts 的 curl/fetch 通路） */
export function buildMultipart(fields: Record<string, string>, boundary = `----RadarNasHub${Date.now().toString(36)}`): { contentType: string; body: string } {
  let body = "";
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    body += `--${boundary}\r\nContent-Disposition: form-data; name="${k.replace(/"/g, "")}"\r\n\r\n${v}\r\n`;
  }
  body += `--${boundary}--\r\n`;
  return { contentType: `multipart/form-data; boundary=${boundary}`, body };
}

export type QbTorrentBrief = {
  hash: string;
  name: string;
  progress: number;
  dlspeed: number;
  upspeed: number;
  size: number;
  state: string;
  category: string;
  eta: number;
  savePath: string;
};

/** 兼容 qBittorrent 经典 SID 与新版带端口 Cookie 名（如 QBT_SID_8899） */
export function extractQbSidCookie(headers: Headers): string | undefined {
  const rawCookies = typeof headers.getSetCookie === "function" ? headers.getSetCookie() : [];
  const single = headers.get("set-cookie");
  const allCookies = rawCookies.length ? rawCookies : single ? [single] : [];
  return allCookies.map((c) => c.split(";")[0] ?? "").find((c) => /^(?:QBT_)?SID\w*=/i.test(c));
}

let qbSession: { key: string; cookie: string } | null = null;

function qbKey(s: NasHubSettings): string {
  return `${s.qbUrl}|${s.qbUsername}|${s.qbPassword}`;
}

async function qbLogin(s: NasHubSettings): Promise<string> {
  const http = directHttp(10_000);
  const body = new URLSearchParams({ username: s.qbUsername, password: s.qbPassword }).toString();
  const res = await http.raw(`${s.qbUrl}/api/v2/auth/login`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/x-www-form-urlencoded", referer: s.qbUrl + "/" },
    body,
  });
  const pair = extractQbSidCookie(res.headers);
  if ((res.status === 200 || res.status === 204) && pair && !res.body.includes("Fails")) {
    qbSession = { key: qbKey(s), cookie: pair };
    return pair;
  }
  throw new Error(res.status === 403 || res.body.includes("Fails") ? "qBittorrent 登录失败（用户名或密码不对）" : `qBittorrent 登录异常 HTTP ${res.status}`);
}

async function qbFetch(path: string, opts: { method?: string; body?: string; contentType?: string; timeoutMs?: number } = {}, retried = false): Promise<string> {
  const s = getNasSettings();
  if (!s.qbPassword) throw new Error("未配置 qBittorrent 密码（可在 NAS 中枢 → 服务设置里填写，或写入 .env）");
  if (!qbSession || qbSession.key !== qbKey(s)) await qbLogin(s);
  const cookie = qbSession!.cookie;
  const http = directHttp(opts.timeoutMs ?? 12_000);
  const res = await http.raw(`${s.qbUrl}${path}`, {
    method: opts.method ?? "GET",
    redirect: "manual",
    headers: {
      cookie,
      referer: s.qbUrl + "/",
      ...(opts.contentType ? { "content-type": opts.contentType } : {}),
    },
    body: opts.body,
  });
  if (res.status === 403 && !retried) {
    qbSession = null;
    await qbLogin(s);
    return qbFetch(path, opts, true);
  }
  if (res.status === 404) throw new Error("qBittorrent 接口不存在（可能未开启 WebUI）");
  if (res.status >= 400) throw new Error(`qBittorrent 返回 HTTP ${res.status}`);
  return res.body;
}

function mapQbTorrent(t: Record<string, unknown>): QbTorrentBrief {
  return {
    hash: safeText(t.hash, 64),
    name: safeText(t.name, 200),
    progress: typeof t.progress === "number" ? t.progress : 0,
    dlspeed: typeof t.dlspeed === "number" ? t.dlspeed : 0,
    upspeed: typeof t.upspeed === "number" ? t.upspeed : 0,
    size: typeof t.size === "number" ? t.size : 0,
    state: safeText(t.state, 40),
    category: safeText(t.category, 40),
    eta: typeof t.eta === "number" ? t.eta : -1,
    savePath: safeText(t.save_path, 200),
  };
}

export async function qbOverview(): Promise<Record<string, unknown>> {
  const [version, infoRaw, listRaw, catRaw] = await Promise.all([
    qbFetch("/api/v2/app/version"),
    qbFetch("/api/v2/transfer/info"),
    qbFetch("/api/v2/torrents/info?limit=300&sort=dlspeed&reverse=true"),
    qbFetch("/api/v2/torrents/categories"),
  ]);
  const info = JSON.parse(infoRaw) as Record<string, unknown>;
  const list = JSON.parse(listRaw) as Record<string, unknown>[];
  const catsObj = JSON.parse(catRaw) as Record<string, unknown>;
  const torrents = list.map(mapQbTorrent);
  const active = torrents.filter((t) => t.dlspeed > 0 || /downloading|metaDL|forcedDL/.test(t.state)).length;
  const downloading = [...torrents].sort((a, b) => b.dlspeed - a.dlspeed || b.progress - a.progress).slice(0, 12);
  return {
    ok: true,
    version: version.trim(),
    connectionStatus: safeText(info.connection_status, 40),
    dlSpeed: Number(info.dl_info_speed ?? 0) || 0,
    upSpeed: Number(info.up_info_speed ?? 0) || 0,
    totalDownloaded: Number(info.dl_info_data ?? 0) || 0,
    torrentCount: torrents.length,
    activeDownloads: active,
    categories: Object.keys(catsObj || {}),
    torrents: downloading,
  };
}

/** 兼容 qBittorrent 新版 JSON 响应与老版纯文本 Ok. */
export function parseQbAddResponse(body: string, count: number): { ok: boolean; message: string; count: number } {
  const t = body.trim();
  if (t === "Ok.") return { ok: true, message: `已推送 ${count} 条到 qBittorrent`, count };
  try {
    const j = JSON.parse(t) as { success_count?: number; failure_count?: number; pending_count?: number };
    const okCount = Number(j.success_count ?? 0) || 0;
    const failCount = Number(j.failure_count ?? 0) || 0;
    if (okCount > 0 && failCount === 0) {
      return { ok: true, message: `已成功添加 ${okCount} 条下载任务到 qBittorrent`, count: okCount };
    }
    if (okCount > 0) {
      return { ok: true, message: `已添加 ${okCount} 条（另有 ${failCount} 条失败，可能已存在或链接无效）`, count: okCount };
    }
  } catch { /* fall through */ }
  return { ok: false, message: `qBittorrent 返回：${safeText(body, 120)}（可能是重复种子或链接无效）`, count };
}

export async function qbAddTorrents(input: { urls?: unknown; category?: unknown; savePath?: unknown; paused?: unknown }): Promise<{ ok: boolean; message: string; count: number }> {
  const urls = parseDownloadUrls(input.urls);
  if (!urls.length) throw new Error("请填写至少一条磁力链接（magnet:）或种子 http(s) 地址");
  const fields: Record<string, string> = { urls: urls.join("\n") };
  const cat = safeText(input.category, 60).trim();
  if (cat) fields.category = cat;
  const sp = safeText(input.savePath, 300).trim();
  if (sp) fields.savepath = sp;
  if (input.paused === true) fields.paused = "true";
  const mp = buildMultipart(fields);
  const body = await qbFetch("/api/v2/torrents/add", { method: "POST", body: mp.body, contentType: mp.contentType, timeoutMs: 25_000 });
  return parseQbAddResponse(body, urls.length);
}

export type MpSearchResult = {
  mediaId: string;
  tmdbId: number | null;
  title: string;
  year: string;
  type: "电影" | "电视剧";
  poster: string | null;
  overview: string;
  vote: number;
  mediaSource: string;
  releaseDate: string;
};

export type MpSubscribeItem = {
  id: number;
  name: string;
  year: string;
  type: string;
  season: number | null;
  tmdbid: number | null;
  state: string;
  poster: string | null;
  description: string;
  vote: number;
  totalEpisode: number;
  lackEpisode: number;
  completedEpisode: number | null;
};

async function mpApi<T>(path: string, opts: { method?: string; params?: Record<string, string>; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const s = getNasSettings();
  if (!s.mpToken) throw new Error("未配置 MoviePilot API_TOKEN（可在 NAS 中枢 → 服务设置里填写，或写入 .env）");
  const params = new URLSearchParams(opts.params ?? {});
  params.set("token", s.mpToken);
  const url = `${s.mpUrl}${path}?${params.toString()}`;
  const http = directHttp(opts.timeoutMs ?? 20_000);
  const res = await http.raw(url, {
    method: opts.method ?? "GET",
    redirect: "manual",
    headers: opts.body !== undefined ? { "content-type": "application/json" } : {},
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  if (res.status >= 400) throw new Error(`MoviePilot HTTP ${res.status}: ${safeText(res.body, 160)}`);
  try {
    return JSON.parse(res.body) as T;
  } catch {
    throw new Error("MoviePilot 返回了非 JSON 内容");
  }
}

function normalizePoster(v: unknown, baseUrl: string): string | null {
  const s = safeText(v, 500).trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (s.startsWith("/")) return baseUrl.replace(/\/+$/, "") + s;
  return null;
}

export async function mpSearch(keyword: string, count = 12): Promise<MpSearchResult[]> {
  const q = keyword.trim();
  if (!q) return [];
  const list = await mpApi<Record<string, unknown>[]>("/api/v1/media/search", {
    params: { title: q.slice(0, 80), type: "media", page: "1", count: String(Math.min(Math.max(count, 1), 30)) },
    timeoutMs: 25_000,
  });
  if (!Array.isArray(list)) return [];
  const s = getNasSettings();
  return list.map((m) => {
    const typeStr = String(m.type ?? "");
    const type: "电影" | "电视剧" = typeStr.includes("电视") || typeStr.toLowerCase() === "tv" ? "电视剧" : "电影";
    const tmdbRaw = m.tmdb_id ?? m.tmdbid ?? null;
    const tmdbId = typeof tmdbRaw === "number" ? tmdbRaw : (typeof tmdbRaw === "string" && /^\d+$/.test(tmdbRaw) ? Number(tmdbRaw) : null);
    return {
      mediaId: safeText(m.media_id ?? tmdbId ?? "", 60),
      tmdbId,
      title: safeText(m.title, 120),
      year: safeText(m.year, 10),
      type,
      poster: normalizePoster(m.poster_path, s.mpUrl),
      overview: safeText(m.overview, 360),
      vote: typeof m.vote_average === "number" ? m.vote_average : 0,
      mediaSource: safeText(m.source || "themoviedb", 30),
      releaseDate: safeText(m.release_date || m.first_air_date || "", 20),
    };
  }).filter((m) => m.title && (m.tmdbId || m.mediaId));
}

export async function mpSubscribes(): Promise<MpSubscribeItem[]> {
  const list = await mpApi<Record<string, unknown>[]>("/api/v1/subscribe/", { timeoutMs: 15_000 });
  const s = getNasSettings();
  if (!Array.isArray(list)) return [];
  return list.map((it) => ({
    id: Number(it.id ?? 0),
    name: safeText(it.name, 120),
    year: safeText(it.year, 10),
    type: safeText(it.type, 20),
    season: typeof it.season === "number" ? it.season : null,
    tmdbid: typeof it.tmdbid === "number" ? it.tmdbid : null,
    state: safeText(it.state, 20),
    poster: normalizePoster(it.poster, s.mpUrl),
    description: safeText(it.description, 300),
    vote: typeof it.vote === "number" ? it.vote : 0,
    totalEpisode: Number(it.total_episode ?? 0) || 0,
    lackEpisode: Number(it.lack_episode ?? 0) || 0,
    completedEpisode: typeof it.completed_episode === "number" ? it.completed_episode : null,
  }));
}

export async function mpAddSubscribe(input: Record<string, unknown>): Promise<{ ok: boolean; message: string }> {
  const name = safeText(input.name, 120).trim();
  const type = input.type === "电视剧" ? "电视剧" : "电影";
  if (!name) throw new Error("缺少影片/剧集名称");
  const tmdbid = input.tmdbid !== null && input.tmdbid !== undefined && input.tmdbid !== "" ? Number(input.tmdbid) : undefined;
  const season = input.season !== null && input.season !== undefined && input.season !== "" ? Number(input.season) : undefined;
  const body: Record<string, unknown> = {
    name,
    type,
    year: safeText(input.year, 10) || undefined,
    tmdbid,
    season: type === "电视剧" ? (Number.isFinite(season) ? season : 1) : undefined,
    media_source: safeText(input.mediaSource || "themoviedb", 30) || "themoviedb",
    media_id: input.mediaId !== undefined && input.mediaId !== null && input.mediaId !== "" ? String(input.mediaId) : tmdbid !== undefined ? String(tmdbid) : undefined,
  };
  for (const k of Object.keys(body)) if (body[k] === undefined) delete body[k];
  const res = await mpApi<{ success?: boolean; message?: string | null }>("/api/v1/subscribe/", { method: "POST", body, timeoutMs: 30_000 });
  return { ok: Boolean(res && res.success), message: safeText(res?.message, 200) || (res?.success ? "已加入 MoviePilot 订阅" : "订阅未成功") };
}

export async function mpRefreshSubscribes(): Promise<{ ok: boolean; message: string }> {
  const res = await mpApi<{ success?: boolean; message?: string | null }>("/api/v1/subscribe/refresh", { timeoutMs: 30_000 });
  return { ok: Boolean(res?.success), message: safeText(res?.message, 200) || "已触发 MoviePilot 订阅刷新" };
}

export async function mpOverview(): Promise<Record<string, unknown>> {
  const [stat, subs] = await Promise.all([
    mpApi<Record<string, unknown>>("/api/v1/dashboard/statistic", { timeoutMs: 12_000 }).catch(() => null),
    mpSubscribes(),
  ]);
  return {
    ok: true,
    statistic: stat ?? null,
    subscribeCount: subs.length,
    subscribes: subs.slice(0, 12),
  };
}

export async function openlistList(path = "/"): Promise<{ path: string; files: { name: string; isDir: boolean; size: number; modified: string }[] }> {
  const s = getNasSettings();
  if (!s.openlistToken) throw new Error("未配置 OpenList API Token（可在 NAS 中枢 → 服务设置里填写）");
  const cleanPath = path.startsWith("/") ? path.slice(0, 300) : "/" + path.slice(0, 299);
  const http = directHttp(12_000);
  const res = await http.raw(`${s.openlistUrl}/api/fs/list`, {
    method: "POST",
    redirect: "manual",
    headers: { "content-type": "application/json", authorization: s.openlistToken },
    body: JSON.stringify({ path: cleanPath, page: 1, per_page: 100, refresh: false }),
  });
  if (res.status >= 400) throw new Error(`OpenList HTTP ${res.status}`);
  const json = JSON.parse(res.body) as { code?: number; message?: string; data?: { content?: Record<string, unknown>[] | null } };
  if (json.code !== 200) throw new Error(`OpenList: ${safeText(json.message, 160)}`);
  const files = (json.data?.content ?? []).map((f) => ({
    name: safeText(f.name, 200),
    isDir: Boolean(f.is_dir),
    size: Number(f.size ?? 0) || 0,
    modified: safeText(f.modified, 30),
  })).sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name, "zh-CN"));
  return { path: cleanPath, files };
}

export async function pansouHealth(): Promise<Record<string, unknown>> {
  const s = getNasSettings();
  const http = directHttp(8000);
  const base = effectivePansouUrl(s.pansouUrl); // [nas-hub]
  const res = await http.raw(`${base}/api/health`);
  if (res.status >= 400) throw new Error(`PanSou HTTP ${res.status}`);
  const j = JSON.parse(res.body) as { status?: string; channels?: unknown; plugins?: unknown; auth_enabled?: boolean };
  const chCount = Array.isArray(j.channels) ? j.channels.length : Number(j.channels ?? 0) || 0;
  const plCount = Array.isArray(j.plugins) ? j.plugins.length : Number(j.plugins ?? 0) || 0;
  return { ok: true, status: j.status ?? "ok", channels: chCount, plugins: plCount, embedded: isEmbeddedPanSouEnabled(), url: base };
}
