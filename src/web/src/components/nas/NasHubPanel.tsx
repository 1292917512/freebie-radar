import { useCallback, useEffect, useMemo, useState } from "react";
import {
  Cloud, Copy, Download, ExternalLink, Film, Folder, FolderOpen, HardDrive,
  Loader2, Lock, Plus, RefreshCw, Search, Server, Settings2, Trash2, Zap,
} from "lucide-react";
import { t } from "../../lib/i18n.ts";
import { ADMIN_AUTH_EVENT, setToken, verifyToken } from "../../lib/auth.ts";
import { consumeNasIntent, writeNasIntent, NAS_INTENT_EVENT, type NasSubTab } from "./intent.ts";

type OverviewData = {
  services: {
    pansou: { ok: boolean; error?: string; data?: { channels?: number; plugins?: number; status?: string } };
    qbittorrent: { ok: boolean; error?: string; data?: QbOverview };
    moviepilot: { ok: boolean; error?: string; data?: { subscribeCount?: number; subscribes?: MpSub[] } };
    openlist: { ok: boolean; error?: string; data?: { rootEntries?: number; sampleDirs?: string[] } };
  };
  links: { label: string; url: string; desc: string }[];
};

type QbTorrent = {
  hash: string; name: string; progress: number; dlspeed: number; upspeed: number;
  size: number; state: string; category: string; eta: number; savePath: string;
};
type QbOverview = {
  version: string; connectionStatus: string; dlSpeed: number; upSpeed: number;
  torrentCount: number; activeDownloads: number; categories: string[]; torrents: QbTorrent[];
};
type MpSearchResult = {
  mediaId: string; tmdbId: number | null; title: string; year: string; type: "电影" | "电视剧";
  poster: string | null; overview: string; vote: number; mediaSource: string; releaseDate: string;
};
type MpSub = {
  id: number; name: string; year: string; type: string; season: number | null;
  state: string; poster: string | null; vote: number; totalEpisode: number; lackEpisode: number; completedEpisode: number | null;
};
type PanSouSubConfig = {
  source: { enabled: boolean; intervalSec: number; lastRunAt: string | null; lastStatus: string | null; lastError: string | null };
  keywords: string[];
  cloudTypes: string[];
  perType: number;
  maxAgeDays: number;
};
type PanHit = {
  title: string; url: string; summary?: string | null; extractCode?: string | null;
  publishedAt?: string | null; tags?: string[]; provider: string; providerLabel: string;
};
type FileEntry = { name: string; isDir: boolean; size: number; modified: string };
type PublicSettings = {
  nasHost: string; pansouUrl: string; qbUrl: string; qbUsername: string; hasQbPassword: boolean;
  mpUrl: string; hasMpToken: boolean; openlistUrl: string; hasOpenlistToken: boolean;
};

async function api<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(path, {
    method,
    headers: body !== undefined ? { "content-type": "application/json" } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: string };
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let i = 0; let v = n;
  while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
  return `${v.toFixed(i === 0 ? 0 : v >= 100 ? 0 : 1)} ${units[i]}`;
}
function fmtSpeed(n: number): string { return n > 0 ? `${fmtBytes(n)}/s` : "0 KB/s"; }

function btnPrimary(extra = ""): string {
  return `inline-flex items-center justify-center gap-1.5 rounded-lg bg-solid px-3.5 py-2 text-[13px] font-medium text-on-solid transition-colors hover:bg-solid-hover disabled:bg-ink-200 disabled:text-ink-500 ${extra}`;
}
function btnSoft(extra = ""): string {
  return `inline-flex items-center justify-center gap-1 rounded-lg border border-brand-border bg-brand-subtle px-2.5 py-1.5 text-[12px] font-medium text-accent hover:bg-ink-200/60 disabled:opacity-50 ${extra}`;
}
const inputCls = "min-w-0 rounded-lg border border-ink-200 bg-surface px-3 py-2 text-[13px] text-ink-950 outline-none focus:border-brand";

const SUB_NAV: { key: NasSubTab; label: string; icon: typeof Server }[] = [
  { key: "overview", label: "服务总览", icon: Server },
  { key: "pansou", label: "网盘搜索", icon: Search },
  { key: "subs", label: "订阅搜盘", icon: Zap },
  { key: "movie", label: "影视订阅", icon: Film },
  { key: "bt", label: "BT 下载", icon: Download },
  { key: "files", label: "NAS 文件", icon: Folder },
];

export function NasHubPanel({ adminReady, onRequestAdmin, onOpenChannel, notify }: {
  adminReady: boolean;
  onRequestAdmin: () => void;
  onOpenChannel: (preset: string) => void;
  notify: (msg: string) => void;
}) {
  const [sub, setSub] = useState<NasSubTab>("overview");
  const [pansouInitQ, setPansouInitQ] = useState("");
  const [movieInitQ, setMovieInitQ] = useState("");
  const [unlockPw, setUnlockPw] = useState("");
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockErr, setUnlockErr] = useState("");

  const applyIntent = useCallback(() => {
    const it = consumeNasIntent();
    if (!it) return;
    if (it.sub) setSub(it.sub);
    if (it.q !== undefined) {
      if (it.sub === "movie") setMovieInitQ(it.q);
      else setPansouInitQ(it.q);
    }
  }, []);

  useEffect(() => {
    applyIntent();
    const h = () => applyIntent();
    window.addEventListener(NAS_INTENT_EVENT, h);
    return () => window.removeEventListener(NAS_INTENT_EVENT, h);
  }, [applyIntent]);

  async function doUnlock(e: React.FormEvent) {
    e.preventDefault();
    if (!unlockPw.trim() || unlockBusy) return;
    setUnlockBusy(true); setUnlockErr("");
    try {
      const ok = await verifyToken(unlockPw.trim());
      if (!ok) { setUnlockErr("管理密码不正确"); return; }
      setToken(unlockPw.trim());
      setUnlockPw("");
      window.dispatchEvent(new Event(ADMIN_AUTH_EVENT));
      notify("已解锁 NAS 中枢");
    } finally {
      setUnlockBusy(false);
    }
  }

  return (
    <div className="mx-auto max-w-[1160px] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="flex items-center gap-2 text-[18px] font-semibold text-ink-950">
            <HardDrive size={20} className="text-accent" /> {t("NAS 中枢 · 资源闭环")}
          </h2>
          <p className="mt-1 text-[12px] text-ink-500">
            {t("串起咱家 NAS 的 PanSou、qBittorrent、MoviePilot、OpenList：搜资源 → 入库 → 一键下载 / 影视订阅 / 浏览网盘文件。")}
          </p>
        </div>
        {adminReady && (
          <button type="button" onClick={() => setSub("settings")} className={btnSoft("border-ink-200 bg-surface text-ink-600")}>
            <Settings2 size={13} /> 服务连接设置
          </button>
        )}
      </div>

      <div className="subnav-tabs no-scrollbar overflow-x-auto" role="tablist" aria-label={t("NAS 中枢子导航")}>
        {SUB_NAV.map((item) => (
          <button
            key={item.key}
            type="button"
            role="tab"
            aria-selected={sub === item.key}
            onClick={() => setSub(item.key)}
          >
            <item.icon size={14} className={sub === item.key ? "text-accent" : "text-ink-400"} />
            <span>{item.label}</span>
          </button>
        ))}
      </div>

      {!adminReady ? (
        <section className="panel mx-auto max-w-md space-y-4 p-6">
          <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
            <Lock size={16} className="text-accent" /> 解锁后使用 NAS 中枢
          </div>
          <p className="text-[12px] leading-relaxed text-ink-500">
            这里包含内网盘搜、磁力推送下载和影视订阅等管理操作，输入管理密码（ADMIN_TOKEN）即可直接进入，无需跳转页面。
          </p>
          <form onSubmit={doUnlock} className="flex gap-2">
            <input
              type="password"
              value={unlockPw}
              onChange={(e) => setUnlockPw(e.target.value)}
              placeholder="输入管理密码"
              className={inputCls + " flex-1"}
            />
            <button type="submit" className={btnPrimary()} disabled={unlockBusy || !unlockPw.trim()}>
              {unlockBusy ? <Loader2 size={14} className="animate-spin" /> : null} 解锁
            </button>
          </form>
          {unlockErr && <p className="text-[12px] text-alert">{unlockErr}</p>}
          <button type="button" onClick={onRequestAdmin} className="text-[12px] text-ink-500 underline hover:text-accent">或前往管理后台解锁</button>
        </section>
      ) : sub === "overview" ? (
        <OverviewSection onGo={(s) => setSub(s)} />
      ) : sub === "pansou" ? (
        <PanSouSearchSection initialQuery={pansouInitQ} notify={notify} />
      ) : sub === "subs" ? (
        <PanSouSubsSection onOpenChannel={onOpenChannel} notify={notify} />
      ) : sub === "movie" ? (
        <MovieSection initialQuery={movieInitQ} notify={notify} />
      ) : sub === "bt" ? (
        <BtSection notify={notify} />
      ) : sub === "files" ? (
        <FilesSection />
      ) : (
        <SettingsSection notify={notify} />
      )}
    </div>
  );
}

/* ---------------- 服务总览 ---------------- */
function OverviewSection({ onGo }: { onGo: (s: NasSubTab) => void }) {
  const [data, setData] = useState<OverviewData | null>(null);
  const [loading, setLoading] = useState(true);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    setLoading(true); setErr("");
    try { setData(await api<OverviewData>("/api/admin/nas/overview")); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }, []);

  useEffect(() => { void load(); }, [load]);

  const s = data?.services;
  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between">
        <span className="text-[13px] font-medium text-ink-700">内网服务实时状态</span>
        <button type="button" onClick={() => void load()} className={btnSoft()} disabled={loading}>
          <RefreshCw size={13} className={loading ? "animate-spin" : ""} /> 刷新状态
        </button>
      </div>
      {err && <div className="rounded-lg bg-alert-subtle p-3 text-[12px] text-alert">{err}</div>}

      <div className="grid gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
        {/* PanSou */}
        <div className="panel flex flex-col gap-2 p-4">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-[13px] font-semibold text-ink-950"><Cloud size={15} className="text-accent" /> PanSou 盘搜</span>
            <StatusDot ok={Boolean(s?.pansou.ok)} />
          </div>
          {s?.pansou.ok ? (
            <p className="text-[12px] text-ink-600">{s.pansou.data?.channels ?? 0} 个频道 · {s.pansou.data?.plugins ?? 0} 个插件</p>
          ) : <p className="text-[12px] text-alert">{s?.pansou.error || "检测中…"}</p>}
          <div className="mt-auto pt-1">
            <button type="button" onClick={() => onGo("pansou")} className={btnSoft()}>立即搜盘</button>
          </div>
        </div>
        {/* qBittorrent */}
        <div className="panel flex flex-col gap-2 p-4">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-[13px] font-semibold text-ink-950"><Download size={15} className="text-accent" /> qBittorrent</span>
            <StatusDot ok={Boolean(s?.qbittorrent.ok)} />
          </div>
          {s?.qbittorrent.ok && s.qbittorrent.data ? (
            <>
              <p className="text-[12px] text-ink-600">{s.qbittorrent.data.version} · 任务 {s.qbittorrent.data.torrentCount} 个</p>
              <p className="font-mono text-[12px] text-emerald-600">↓ {fmtSpeed(s.qbittorrent.data.dlSpeed)}　↑ {fmtSpeed(s.qbittorrent.data.upSpeed)}</p>
            </>
          ) : <p className="text-[12px] text-alert">{s?.qbittorrent.error || "检测中…"}</p>}
          <div className="mt-auto pt-1">
            <button type="button" onClick={() => onGo("bt")} className={btnSoft()}>管理 BT 下载</button>
          </div>
        </div>
        {/* MoviePilot */}
        <div className="panel flex flex-col gap-2 p-4">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-[13px] font-semibold text-ink-950"><Film size={15} className="text-accent" /> MoviePilot</span>
            <StatusDot ok={Boolean(s?.moviepilot.ok)} />
          </div>
          {s?.moviepilot.ok ? (
            <p className="text-[12px] text-ink-600">当前订阅 {s.moviepilot.data?.subscribeCount ?? 0} 部影视</p>
          ) : <p className="text-[12px] text-alert">{s?.moviepilot.error || "检测中…"}</p>}
          <div className="mt-auto pt-1">
            <button type="button" onClick={() => onGo("movie")} className={btnSoft()}>搜索 / 订阅影视</button>
          </div>
        </div>
        {/* OpenList */}
        <div className="panel flex flex-col gap-2 p-4">
          <div className="flex items-center justify-between">
            <span className="flex items-center gap-1.5 text-[13px] font-semibold text-ink-950"><HardDrive size={15} className="text-accent" /> OpenList 文件</span>
            <StatusDot ok={Boolean(s?.openlist.ok)} />
          </div>
          {s?.openlist.ok ? (
            <>
              <p className="text-[12px] text-ink-600">根目录 {s.openlist.data?.rootEntries ?? 0} 项</p>
              <p className="truncate text-[11px] text-ink-400">{(s.openlist.data?.sampleDirs ?? []).join(" · ")}</p>
            </>
          ) : <p className="text-[12px] text-alert">{s?.openlist.error || "检测中…"}</p>}
          <div className="mt-auto pt-1">
            <button type="button" onClick={() => onGo("files")} className={btnSoft()}>浏览 NAS 文件</button>
          </div>
        </div>
      </div>

      <div className="grid gap-4 lg:grid-cols-12">
        <section className="panel space-y-3 p-5 lg:col-span-7">
          <div className="flex items-center justify-between">
            <h3 className="text-[14px] font-semibold text-ink-950">qBittorrent 下载动态</h3>
            <span className="text-[11px] text-ink-400">按下载速度排序 · 前 8 条</span>
          </div>
          {s?.qbittorrent.ok && s.qbittorrent.data?.torrents.length ? (
            <div className="space-y-2.5">
              {s.qbittorrent.data.torrents.slice(0, 8).map((tItem) => <TorrentRow key={tItem.hash} t={tItem} />)}
            </div>
          ) : (
            <p className="rounded-lg border border-dashed border-ink-200 p-4 text-center text-[12px] text-ink-400">暂无下载任务（可在「网盘搜索」搜磁力一键推送，或去「BT 下载」粘贴链接）</p>
          )}
        </section>

        <section className="panel space-y-3 p-5 lg:col-span-5">
          <h3 className="text-[14px] font-semibold text-ink-950">NAS 服务快捷入口</h3>
          <div className="grid gap-2 sm:grid-cols-2">
            {(data?.links ?? []).map((l) => (
              <a
                key={l.label}
                href={l.url}
                target="_blank"
                rel="noopener noreferrer"
                className="flex items-start justify-between gap-2 rounded-lg border border-ink-200 bg-surface px-3 py-2.5 transition-colors hover:border-brand-border hover:bg-brand-subtle/50"
              >
                <div className="min-w-0">
                  <div className="truncate text-[12px] font-medium text-ink-900">{l.label}</div>
                  <div className="truncate text-[11px] text-ink-400">{l.desc}</div>
                </div>
                <ExternalLink size={12} className="mt-0.5 shrink-0 text-ink-400" />
              </a>
            ))}
          </div>
        </section>
      </div>
    </div>
  );
}

function StatusDot({ ok }: { ok: boolean }) {
  return <span className={"inline-block h-2 w-2 rounded-full " + (ok ? "bg-emerald-500" : "bg-ink-300")} title={ok ? "在线" : "未连接"} />;
}

function TorrentRow({ t: item }: { t: QbTorrent }) {
  const pct = Math.max(0, Math.min(100, Math.round(item.progress * 100)));
  return (
    <div className="rounded-lg border border-ink-100 bg-canvas-subtle/50 px-3 py-2">
      <div className="flex items-center justify-between gap-2">
        <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink-900" title={item.name}>{item.name}</span>
        <span className="shrink-0 font-mono text-[11px] text-ink-500">{pct}%</span>
      </div>
      <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-ink-100">
        <div className={"h-full rounded-full " + (pct >= 100 ? "bg-emerald-500" : "bg-accent")} style={{ width: `${pct}%` }} />
      </div>
      <div className="mt-1 flex flex-wrap items-center justify-between gap-2 text-[11px] text-ink-500">
        <span>{item.category || "默认"} · {fmtBytes(item.size)} · {item.state}</span>
        <span className="font-mono text-ink-600">↓ {fmtSpeed(item.dlspeed)}</span>
      </div>
    </div>
  );
}

/* ---------------- PanSou 内嵌搜索 ---------------- */
const DRIVE_FILTERS = [
  { key: "all", label: "全部", match: () => true },
  { key: "quark", label: "夸克", match: (u: string) => u.includes("quark.cn") },
  { key: "aliyun", label: "阿里", match: (u: string) => u.includes("alipan.com") || u.includes("aliyundrive.com") },
  { key: "115", label: "115", match: (u: string) => u.includes("115.com") },
  { key: "baidu", label: "百度", match: (u: string) => u.includes("baidu.com") },
  { key: "123", label: "123", match: (u: string) => u.includes("123pan.com") || u.includes("123912.com") },
  { key: "xunlei", label: "迅雷", match: (u: string) => u.includes("xunlei.com") },
  { key: "magnet", label: "磁力", match: (u: string) => u.startsWith("magnet:") },
];

function PanSouSearchSection({ initialQuery, notify }: { initialQuery: string; notify: (m: string) => void }) {
  const [input, setInput] = useState(initialQuery);
  const [query, setQuery] = useState(initialQuery);
  const [refresh, setRefresh] = useState(0);
  const [skipCache, setSkipCache] = useState(false);
  const [hits, setHits] = useState<PanHit[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");
  const [filter, setFilter] = useState("all");
  const [sending, setSending] = useState<string | null>(null);

  const runSearch = useCallback(async (q: string, force = false) => {
    const clean = q.trim();
    if (!clean) return;
    setLoading(true); setErr(""); setQuery(clean);
    try {
      const res = await api<{ hits: PanHit[]; elapsedMs: number; error?: string }>(
        `/api/admin/nas/pansou/search?q=${encodeURIComponent(clean)}${force ? "&refresh=1" : ""}`,
      );
      if (res.error) setErr(res.error);
      setHits(res.hits || []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
      setHits([]);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (initialQuery.trim()) { setInput(initialQuery); void runSearch(initialQuery, true); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuery]);

  void refresh; void skipCache;

  const visible = useMemo(() => {
    const f = DRIVE_FILTERS.find((x) => x.key === filter) ?? DRIVE_FILTERS[0]!;
    return hits.filter((h) => f.match(h.url.toLowerCase()));
  }, [hits, filter]);

  async function pushMagnet(hit: PanHit) {
    setSending(hit.url);
    try {
      const res = await api<{ ok: boolean; message: string }>("/api/admin/nas/qbittorrent/add", "POST", { urls: hit.url });
      notify(res.message);
    } catch (e) {
      notify(e instanceof Error ? e.message : String(e));
    } finally {
      setSending(null);
    }
  }

  async function copyText(text: string, tip: string) {
    try { await navigator.clipboard.writeText(text); notify(tip); } catch { notify("复制失败，请手动选择复制"); }
  }

  return (
    <div className="space-y-4">
      <section className="panel space-y-3 p-5">
        <form onSubmit={(e) => { e.preventDefault(); void runSearch(input, true); }} className="flex flex-col gap-2 sm:flex-row">
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="输入片名 / 游戏 / 软件 / 音乐名，直接搜 NAS 本地 PanSou…" className={inputCls + " flex-1"} />
          <div className="flex gap-2">
            <button type="submit" className={btnPrimary("flex-1 sm:flex-none")} disabled={loading || !input.trim()}>
              {loading ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />} 搜网盘
            </button>
          </div>
        </form>
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[12px] text-ink-500">按网盘筛选：</span>
          {DRIVE_FILTERS.map((f) => (
            <button
              key={f.key}
              type="button"
              onClick={() => setFilter(f.key)}
              className={"rounded-md px-2.5 py-1 text-[12px] transition-colors " + (filter === f.key ? "bg-brand-subtle font-medium text-accent" : "text-ink-600 hover:bg-canvas-subtle")}
            >
              {f.label}
            </button>
          ))}
          <span className="ml-auto text-[11px] text-ink-400">{hits.length ? `共 ${hits.length} 条命中，显示 ${visible.length} 条` : ""}</span>
        </div>
      </section>

      {err && <div className="rounded-lg bg-alert-subtle p-3 text-[12px] text-alert">搜盘失败：{err}</div>}
      {loading && !hits.length && (
        <div className="panel flex items-center justify-center gap-2 p-10 text-[13px] text-ink-500">
          <Loader2 size={16} className="animate-spin" /> 正在聚合 TG 频道与插件，PanSou 全量搜索通常需要 5～20 秒…
        </div>
      )}
      {!loading && query && !visible.length && !err && (
        <div className="panel p-8 text-center text-[13px] text-ink-500">当前筛选条件下没有结果，换个关键词或切「全部」试试。</div>
      )}

      <div className="space-y-2">
        {visible.map((hit, idx) => (
          <div key={`${hit.url}-${idx}`} className="panel flex flex-col gap-2.5 p-3.5 sm:flex-row sm:items-center sm:justify-between">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="rounded bg-brand-subtle px-1.5 py-0.5 text-[11px] font-medium text-accent">{hit.summary || "网盘"}</span>
                <span className="truncate text-[13px] font-medium text-ink-900" title={hit.title}>{hit.title}</span>
              </div>
              <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-ink-400">
                {hit.publishedAt && !hit.publishedAt.startsWith("0001") ? <span>分享时间：{hit.publishedAt.slice(0, 10)}</span> : null}
                {hit.extractCode ? (
                  <button type="button" onClick={() => void copyText(hit.extractCode!, `已复制提取码 ${hit.extractCode}`)} className="inline-flex items-center gap-1 rounded bg-ink-100 px-1.5 py-0.5 font-mono text-[11px] text-ink-700 hover:bg-brand-subtle hover:text-accent" title="点击复制提取码">
                    提取码 {hit.extractCode} <Copy size={10} />
                  </button>
                ) : null}
                {hit.tags?.[0] ? <span className="truncate">{hit.tags[0]}</span> : null}
              </div>
            </div>
            <div className="flex shrink-0 flex-wrap items-center gap-1.5">
              {hit.url.startsWith("magnet:") ? (
                <>
                  <button type="button" onClick={() => void pushMagnet(hit)} disabled={sending === hit.url} className={btnPrimary("!px-2.5 !py-1.5 !text-[12px]")}>
                    {sending === hit.url ? <Loader2 size={12} className="animate-spin" /> : <Download size={12} />} 推送到 qBittorrent
                  </button>
                  <button type="button" onClick={() => void copyText(hit.url, "磁力链接已复制")} className={btnSoft()}><Copy size={12} /> 复制磁力</button>
                </>
              ) : (
                <a href={hit.url} target="_blank" rel="noopener noreferrer nofollow" className={btnPrimary("!px-2.5 !py-1.5 !text-[12px]")}>
                  打开网盘链接 <ExternalLink size={12} />
                </a>
              )}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

/* ---------------- PanSou 关键词订阅入库 ---------------- */
const CLOUD_LABELS: Record<string, string> = {
  quark: "夸克", aliyun: "阿里", "115": "115", "123": "123", xunlei: "迅雷", uc: "UC", baidu: "百度", tianyi: "天翼", magnet: "磁力",
};

function PanSouSubsSection({ onOpenChannel, notify }: { onOpenChannel: (preset: string) => void; notify: (m: string) => void }) {
  const [cfg, setCfg] = useState<PanSouSubConfig | null>(null);
  const [kwInput, setKwInput] = useState("");
  const [busy, setBusy] = useState(false);
  const [collecting, setCollecting] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(async () => {
    try { setCfg(await api<PanSouSubConfig>("/api/admin/nas/pansou-subscriptions")); setErr(""); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function save(patch: Record<string, unknown>, tip?: string) {
    setBusy(true); setErr("");
    try {
      setCfg(await api<PanSouSubConfig>("/api/admin/nas/pansou-subscriptions", "PUT", patch));
      if (tip) notify(tip);
    } catch (e) { notify(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  async function addKeyword(runNow: boolean) {
    const kws = (cfg?.keywords ?? []).slice();
    const v = kwInput.trim();
    if (!v) return;
    if (!kws.includes(v)) kws.push(v);
    setKwInput("");
    await save({ keywords: kws }, `已添加订阅词「${v}」`);
    if (runNow) await collectNow();
  }

  async function collectNow() {
    setCollecting(true);
    try {
      const res = await api<{ ok: boolean; summary: { fetched: number; inserted: number; skipped: number; error?: string | null }; subscriptions: PanSouSubConfig }>("/api/admin/nas/pansou-collect", "POST", {});
      setCfg(res.subscriptions);
      notify(res.ok ? `搜盘完成：抓取 ${res.summary.fetched} 条，新入库 ${res.summary.inserted} 条` : `搜盘异常：${res.summary.error || "见日志"}`);
    } catch (e) { notify(e instanceof Error ? e.message : String(e)); }
    finally { setCollecting(false); }
  }

  return (
    <div className="grid items-start gap-4 lg:grid-cols-12">
      <section className="panel space-y-4 p-5 lg:col-span-8">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
            <Zap size={16} className="text-accent" /> 自动搜盘关键词（入库进「网盘/网课」频道）
          </div>
          {cfg && (
            <span className={"rounded-md px-2 py-0.5 text-[11px] font-medium " + (cfg.source.enabled ? "bg-emerald-50 text-emerald-700" : "bg-ink-100 text-ink-500")}>
              {cfg.source.enabled ? "定时搜盘已开启" : "已暂停"}
            </span>
          )}
        </div>
        <p className="text-[12px] leading-relaxed text-ink-500">
          与「外部检索」只看不存不同：这里订阅的关键词会定时在你自己的 NAS PanSou 上搜盘，自动去重、过滤过旧分享并交给 GLM AI 二审，通过的网盘分享会出现在资源流「网盘/网课」频道里。
        </p>

        <div className="flex flex-wrap gap-2">
          {(cfg?.keywords ?? []).map((k) => (
            <span key={k} className="inline-flex items-center gap-1.5 rounded-full border border-brand-border bg-brand-subtle px-3 py-1 text-[12px] font-medium text-accent">
              {k}
              <button type="button" onClick={() => void save({ keywords: (cfg?.keywords ?? []).filter((x) => x !== k) })} className="text-accent/60 hover:text-alert" title="删除此关键词">
                <Trash2 size={11} />
              </button>
            </span>
          ))}
          {cfg && !cfg.keywords.length && <span className="text-[12px] text-ink-400">还没有订阅关键词，在下面添加一个试试（比如「柯南 剧场版」「Python 课程」）</span>}
        </div>

        <div className="flex flex-wrap gap-2">
          <input value={kwInput} onChange={(e) => setKwInput(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); void addKeyword(false); } }} placeholder="添加新的搜盘关键词…" className={inputCls + " flex-1"} />
          <button type="button" disabled={busy || !kwInput.trim()} onClick={() => void addKeyword(false)} className={btnSoft("!py-2")}><Plus size={13} /> 添加</button>
          <button type="button" disabled={busy || collecting || !kwInput.trim()} onClick={() => void addKeyword(true)} className={btnPrimary("!py-2")}>添加并立即搜</button>
        </div>

        {cfg && (
          <div className="space-y-3 rounded-lg border border-ink-200 bg-canvas-subtle/40 p-3.5">
            <div className="text-[12px] font-medium text-ink-700">收录哪些网盘类型（勾选后立即生效）</div>
            <div className="flex flex-wrap gap-2">
              {Object.entries(CLOUD_LABELS).map(([key, label]) => {
                const active = cfg.cloudTypes.includes(key);
                return (
                  <button
                    key={key}
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      const next = active ? cfg.cloudTypes.filter((x) => x !== key) : [...cfg.cloudTypes, key];
                      void save({ cloudTypes: next });
                    }}
                    className={"rounded-md border px-2.5 py-1 text-[12px] transition-colors " + (active ? "border-brand-border bg-brand-subtle font-medium text-accent" : "border-ink-200 bg-surface text-ink-500")}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-4 text-[12px] text-ink-600">
              <label className="flex items-center gap-2">
                采集间隔
                <select value={cfg.source.intervalSec} onChange={(e) => void save({ intervalSec: Number(e.target.value) })} className={inputCls + " !py-1 !text-[12px]"}>
                  <option value={1800}>30 分钟</option>
                  <option value={3600}>1 小时</option>
                  <option value={7200}>2 小时</option>
                  <option value={21600}>6 小时</option>
                </select>
              </label>
              <label className="flex items-center gap-2">
                每种盘保留
                <select value={cfg.perType} onChange={(e) => void save({ perType: Number(e.target.value) })} className={inputCls + " !py-1 !text-[12px]"}>
                  {[1, 2, 3, 5, 8].map((n) => <option key={n} value={n}>{n} 条</option>)}
                </select>
              </label>
              <label className="flex items-center gap-2">
                只收近
                <select value={cfg.maxAgeDays} onChange={(e) => void save({ maxAgeDays: Number(e.target.value) })} className={inputCls + " !py-1 !text-[12px]"}>
                  <option value={3}>3 天</option>
                  <option value={7}>7 天</option>
                  <option value={14}>14 天</option>
                  <option value={30}>30 天</option>
                  <option value={90}>90 天</option>
                </select>
              </label>
            </div>
          </div>
        )}
      </section>

      <section className="panel space-y-3.5 p-5 lg:col-span-4">
        <h3 className="text-[14px] font-semibold text-ink-950">源运行状态</h3>
        {err && <p className="text-[12px] text-alert">{err}</p>}
        {cfg && (
          <div className="space-y-2 text-[12px] text-ink-600">
            <div className="flex justify-between"><span>最近采集</span><span className="font-mono">{cfg.source.lastRunAt ? new Date(cfg.source.lastRunAt).toLocaleString("zh-CN", { hour12: false }) : "尚未运行"}</span></div>
            <div className="flex justify-between"><span>最近状态</span><span>{cfg.source.lastStatus || "—"}</span></div>
            {cfg.source.lastError && <p className="rounded bg-alert-subtle p-2 text-[11px] text-alert">{cfg.source.lastError}</p>}
          </div>
        )}
        <div className="flex flex-col gap-2">
          <button type="button" onClick={() => void collectNow()} disabled={collecting} className={btnPrimary("w-full")}>
            {collecting ? <Loader2 size={14} className="animate-spin" /> : <RefreshCw size={14} />}
            {collecting ? "正在搜盘中（约 20～60 秒）…" : "立即搜一轮入库"}
          </button>
          <button type="button" onClick={() => onOpenChannel("pan")} className={btnSoft("w-full justify-center")}>去「网盘/网课」频道看结果</button>
          {cfg && (
            <button type="button" onClick={() => void save({ enabled: !cfg.source.enabled }, cfg.source.enabled ? "已暂停自动搜盘" : "已恢复自动搜盘")} className={btnSoft("w-full justify-center !border-ink-200 !bg-surface !text-ink-600")}>
              {cfg.source.enabled ? "暂停定时搜盘" : "开启定时搜盘"}
            </button>
          )}
        </div>
      </section>
    </div>
  );
}

/* ---------------- MoviePilot 影视订阅 ---------------- */
function MovieSection({ initialQuery, notify }: { initialQuery: string; notify: (m: string) => void }) {
  const [input, setInput] = useState(initialQuery);
  const [results, setResults] = useState<MpSearchResult[]>([]);
  const [searched, setSearched] = useState(false);
  const [loading, setLoading] = useState(false);
  const [subs, setSubs] = useState<MpSub[]>([]);
  const [seasonMap, setSeasonMap] = useState<Record<string, number>>({});
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadSubs = useCallback(async () => {
    try { setSubs((await api<{ subscribes: MpSub[] }>("/api/admin/nas/moviepilot/subscribes")).subscribes || []); }
    catch (e) { notify(e instanceof Error ? e.message : String(e)); }
  }, [notify]);

  useEffect(() => { void loadSubs(); }, [loadSubs]);

  const doSearch = useCallback(async (q: string) => {
    if (!q.trim()) return;
    setLoading(true); setSearched(true);
    try {
      const res = await api<{ results: MpSearchResult[] }>(`/api/admin/nas/moviepilot/search?q=${encodeURIComponent(q.trim())}`);
      setResults(res.results || []);
    } catch (e) { notify(e instanceof Error ? e.message : String(e)); setResults([]); }
    finally { setLoading(false); }
  }, [notify]);

  useEffect(() => {
    if (initialQuery.trim()) { setInput(initialQuery); void doSearch(initialQuery); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [initialQuery]);

  async function subscribe(m: MpSearchResult) {
    const key = m.mediaId || m.title;
    setBusyId(key);
    try {
      const season = m.type === "电视剧" ? (seasonMap[key] ?? 1) : undefined;
      const res = await api<{ ok: boolean; message: string }>("/api/admin/nas/moviepilot/subscribe", "POST", {
        name: m.title, year: m.year, type: m.type, tmdbid: m.tmdbId, season, mediaSource: m.mediaSource, mediaId: m.mediaId,
      });
      notify(`${m.title}：${res.message}`);
      if (res.ok) void loadSubs();
    } catch (e) { notify(e instanceof Error ? e.message : String(e)); }
    finally { setBusyId(null); }
  }

  return (
    <div className="space-y-5">
      <section className="panel space-y-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="flex items-center gap-2 text-[14px] font-semibold text-ink-950"><Film size={16} className="text-accent" /> 搜索影视并一键订阅到 MoviePilot</h3>
          <span className="text-[11px] text-ink-400">订阅后由 MoviePilot 自动搜种、下载、刮削并推送到下载器</span>
        </div>
        <form onSubmit={(e) => { e.preventDefault(); void doSearch(input); }} className="flex gap-2">
          <input value={input} onChange={(e) => setInput(e.target.value)} placeholder="输入电影 / 电视剧 / 番剧名称，如：葬送的芙莉莲" className={inputCls + " flex-1"} />
          <button type="submit" className={btnPrimary()} disabled={loading || !input.trim()}>{loading ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />} 搜媒体库</button>
        </form>

        {searched && !loading && !results.length && <p className="text-center text-[12px] text-ink-400">没有搜到匹配的影视条目，换个片名试试。</p>}
        {results.length > 0 && (
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {results.map((m) => {
              const key = m.mediaId || m.title;
              return (
                <div key={key} className="flex gap-3 rounded-lg border border-ink-200 bg-surface p-3">
                  <div className="h-28 w-20 shrink-0 overflow-hidden rounded bg-ink-100">
                    {m.poster && <img src={m.poster} alt={m.title} loading="lazy" className="h-full w-full object-cover" />}
                  </div>
                  <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex items-center gap-1.5">
                      <span className="rounded bg-brand-subtle px-1 text-[10px] text-accent">{m.type}</span>
                      <span className="truncate text-[13px] font-semibold text-ink-950" title={m.title}>{m.title}</span>
                    </div>
                    <div className="text-[11px] text-ink-400">{m.year} {m.vote ? `· ★ ${m.vote.toFixed(1)}` : ""}</div>
                    <p className="line-clamp-2 text-[11px] leading-relaxed text-ink-500" title={m.overview}>{m.overview || "暂无简介"}</p>
                    <div className="mt-auto flex items-center gap-1.5 pt-1">
                      {m.type === "电视剧" && (
                        <select value={seasonMap[key] ?? 1} onChange={(e) => setSeasonMap((prev) => ({ ...prev, [key]: Number(e.target.value) }))} className="rounded border border-ink-200 bg-surface px-1.5 py-1 text-[11px] text-ink-700">
                          {[1, 2, 3, 4, 5, 6, 7, 8, 9, 10].map((s) => <option key={s} value={s}>第{s}季</option>)}
                        </select>
                      )}
                      <button type="button" onClick={() => void subscribe(m)} disabled={busyId === key} className={btnPrimary("!px-2.5 !py-1 !text-[11px]")}>
                        {busyId === key ? <Loader2 size={11} className="animate-spin" /> : <Plus size={11} />} 订阅
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </section>

      <section className="panel space-y-3.5 p-5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-[14px] font-semibold text-ink-950">MoviePilot 当前订阅（{subs.length}）</h3>
          <button
            type="button"
            onClick={async () => {
              try { const r = await api<{ message: string }>("/api/admin/nas/moviepilot/refresh", "POST", {}); notify(r.message); }
              catch (e) { notify(e instanceof Error ? e.message : String(e)); }
            }}
            className={btnSoft()}
          >
            <RefreshCw size={12} /> 立即刷新订阅搜种
          </button>
        </div>
        <div className="grid gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
          {subs.map((sItem) => (
            <div key={sItem.id} className="flex items-center gap-2.5 rounded-lg border border-ink-100 p-2.5">
              <div className="h-14 w-10 shrink-0 overflow-hidden rounded bg-ink-100">
                {sItem.poster && <img src={sItem.poster} alt={sItem.name} loading="lazy" className="h-full w-full object-cover" />}
              </div>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[12px] font-medium text-ink-900">{sItem.name}{sItem.season ? ` 第${sItem.season}季` : ""}</div>
                <div className="text-[11px] text-ink-400">{sItem.type} · {sItem.year} · {sItem.state === "R" ? "订阅中" : sItem.state === "N" ? "新建" : sItem.state}</div>
                {sItem.totalEpisode > 0 && (
                  <div className="text-[11px] text-ink-500">缺集 {sItem.lackEpisode}/{sItem.totalEpisode}{sItem.completedEpisode !== null ? ` · 已入库 ${sItem.completedEpisode}` : ""}</div>
                )}
              </div>
            </div>
          ))}
        </div>
      </section>
    </div>
  );
}

/* ---------------- BT 下载 ---------------- */
function BtSection({ notify }: { notify: (m: string) => void }) {
  const [urls, setUrls] = useState("");
  const [cat, setCat] = useState("");
  const [cats, setCats] = useState<string[]>([]);
  const [paused, setPaused] = useState(false);
  const [busy, setBusy] = useState(false);
  const [qb, setQb] = useState<QbOverview | null>(null);

  const loadQb = useCallback(async () => {
    try { setQb(await api<QbOverview>("/api/admin/nas/qbittorrent/overview")); }
    catch { setQb(null); }
  }, []);
  useEffect(() => {
    void loadQb();
    const t = setInterval(() => void loadQb(), 8000);
    return () => clearInterval(t);
  }, [loadQb]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!urls.trim() || busy) return;
    setBusy(true);
    try {
      const res = await api<{ ok: boolean; message: string }>("/api/admin/nas/qbittorrent/add", "POST", { urls, category: cat, paused });
      notify(res.message);
      if (res.ok) { setUrls(""); void loadQb(); }
    } catch (e) { notify(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  return (
    <div className="grid items-start gap-4 lg:grid-cols-12">
      <section className="panel space-y-3.5 p-5 lg:col-span-5">
        <h3 className="flex items-center gap-2 text-[14px] font-semibold text-ink-950"><Download size={16} className="text-accent" /> 添加磁力 / 种子下载</h3>
        <form onSubmit={submit} className="space-y-3">
          <textarea value={urls} onChange={(e) => setUrls(e.target.value)} rows={5} placeholder="粘贴 magnet:?xt=... 链接，每行一条，最多 50 条" className={inputCls + " w-full font-mono !text-[12px]"} />
          <div className="flex flex-wrap items-center gap-3 text-[12px] text-ink-600">
            <label className="flex items-center gap-2">
              分类
              <select value={cat} onChange={(e) => setCat(e.target.value)} className={inputCls + " !py-1.5"}>
                <option value="">默认（不指定分类）</option>
                {Array.from(new Set([...cats, ...(qb?.categories ?? [])])).map((c) => <option key={c} value={c}>{c}</option>)}
              </select>
            </label>
            <label className="flex items-center gap-1.5">
              <input type="checkbox" checked={paused} onChange={(e) => setPaused(e.target.checked)} /> 先暂停不下载
            </label>
          </div>
          <button type="submit" className={btnPrimary("w-full")} disabled={busy || !urls.trim()}>{busy ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />} 推送到 qBittorrent</button>
        </form>
        {qb && (
          <div className="rounded-lg bg-canvas-subtle/60 p-3 text-[12px] text-ink-600">
            <div>版本 {qb.version} · 连接状态 {qb.connectionStatus}</div>
            <div className="mt-1 font-mono">↓ {fmtSpeed(qb.dlSpeed)}　↑ {fmtSpeed(qb.upSpeed)}</div>
          </div>
        )}
      </section>
      <section className="panel space-y-3 p-5 lg:col-span-7">
        <div className="flex items-center justify-between">
          <h3 className="text-[14px] font-semibold text-ink-950">实时下载任务（每 8 秒自动刷新）</h3>
          <button type="button" onClick={() => void loadQb()} className={btnSoft()}><RefreshCw size={12} /> 刷新</button>
        </div>
        <div className="space-y-2">
          {(qb?.torrents ?? []).map((tItem) => <TorrentRow key={tItem.hash} t={tItem} />)}
          {qb && !qb.torrents.length && <p className="py-6 text-center text-[12px] text-ink-400">当前没有种子任务</p>}
        </div>
      </section>
    </div>
  );
}

/* ---------------- OpenList 文件浏览 ---------------- */
function FilesSection() {
  const [path, setPath] = useState("/");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState("");

  const load = useCallback(async (p: string) => {
    setLoading(true); setErr("");
    try { setFiles((await api<{ files: FileEntry[] }>(`/api/admin/nas/openlist/list?path=${encodeURIComponent(p)}`)).files || []); setPath(p); }
    catch (e) { setErr(e instanceof Error ? e.message : String(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load("/"); }, [load]);

  const parts = path.split("/").filter(Boolean);
  return (
    <section className="panel space-y-3.5 p-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-1 text-[13px]">
          <button type="button" onClick={() => void load("/")} className="inline-flex items-center gap-1 font-medium text-accent hover:underline"><HardDrive size={14} /> 根目录</button>
          {parts.map((seg, idx) => {
            const p = "/" + parts.slice(0, idx + 1).join("/");
            return <span key={p} className="flex items-center gap-1"><span className="text-ink-300">/</span><button type="button" onClick={() => void load(p)} className="text-ink-700 hover:text-accent">{seg}</button></span>;
          })}
        </div>
        <button type="button" onClick={() => void load(path)} className={btnSoft()}><RefreshCw size={12} /> 刷新</button>
      </div>
      {err && <div className="rounded-lg bg-alert-subtle p-3 text-[12px] text-alert">{err}</div>}
      <div className="overflow-hidden rounded-lg border border-ink-200">
        {loading ? (
          <div className="flex items-center justify-center gap-2 p-8 text-[12px] text-ink-500"><Loader2 size={14} className="animate-spin" /> 加载目录…</div>
        ) : files.length ? (
          <ul className="divide-y divide-ink-100">
            {files.map((f) => {
              const full = (path === "/" ? "" : path) + "/" + f.name;
              return (
                <li key={f.name} className="flex items-center gap-3 px-3.5 py-2.5 text-[12px] hover:bg-canvas-subtle/50">
                  {f.isDir ? <FolderOpen size={15} className="shrink-0 text-amber-500" /> : <Folder size={15} className="shrink-0 text-ink-300" />}
                  {f.isDir ? (
                    <button type="button" onClick={() => void load(full)} className="min-w-0 flex-1 truncate text-left font-medium text-ink-900 hover:text-accent" title={f.name}>{f.name}</button>
                  ) : (
                    <span className="min-w-0 flex-1 truncate text-ink-800" title={f.name}>{f.name}</span>
                  )}
                  <span className="w-20 shrink-0 text-right font-mono text-ink-400">{f.isDir ? "—" : fmtBytes(f.size)}</span>
                  <span className="hidden w-28 shrink-0 text-right font-mono text-[11px] text-ink-400 sm:block">{f.modified ? f.modified.slice(0, 10) : ""}</span>
                </li>
              );
            })}
          </ul>
        ) : <p className="p-8 text-center text-[12px] text-ink-400">空目录</p>}
      </div>
      <p className="text-[11px] text-ink-400">数据来自 NAS 上的 OpenList（/api/fs/list），仅浏览元数据；要打开原站请从「服务总览 → NAS 服务快捷入口」进入 OpenList。</p>
    </section>
  );
}

/* ---------------- 服务连接设置 ---------------- */
function SettingsSection({ notify }: { notify: (m: string) => void }) {
  const [form, setForm] = useState({ nasHost: "", pansouUrl: "", qbUrl: "", qbUsername: "", qbPassword: "", mpUrl: "", mpToken: "", openlistUrl: "", openlistToken: "" });
  const [flags, setFlags] = useState({ hasQbPassword: false, hasMpToken: false, hasOpenlistToken: false });
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    void api<{ settings: PublicSettings }>("/api/admin/nas/settings").then((r) => {
      const s = r.settings;
      setForm((prev) => ({ ...prev, nasHost: s.nasHost, pansouUrl: s.pansouUrl, qbUrl: s.qbUrl, qbUsername: s.qbUsername, mpUrl: s.mpUrl, openlistUrl: s.openlistUrl }));
      setFlags({ hasQbPassword: s.hasQbPassword, hasMpToken: s.hasMpToken, hasOpenlistToken: s.hasOpenlistToken });
    }).catch((e) => notify(e instanceof Error ? e.message : String(e)));
  }, [notify]);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    try {
      const r = await api<{ settings: PublicSettings }>("/api/admin/nas/settings", "PUT", form);
      notify("NAS 服务连接配置已保存");
      setFlags({ hasQbPassword: r.settings.hasQbPassword, hasMpToken: r.settings.hasMpToken, hasOpenlistToken: r.settings.hasOpenlistToken });
      setForm((prev) => ({ ...prev, qbPassword: "", mpToken: "", openlistToken: "" }));
    } catch (e) { notify(e instanceof Error ? e.message : String(e)); }
    finally { setBusy(false); }
  }

  return (
    <form onSubmit={submit} className="panel mx-auto max-w-2xl space-y-4 p-5">
      <h3 className="flex items-center gap-2 text-[14px] font-semibold text-ink-950"><Settings2 size={16} className="text-accent" /> 内网服务连接设置</h3>
      <p className="text-[12px] text-ink-500">密码与 Token 只保存在 NAS 本地数据目录（0600 权限）或环境变量中，前端永不回显明文；留空表示不修改原值。</p>
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="space-y-1 text-[12px] text-ink-600">NAS 主机 IP（用于生成快捷入口）
          <input value={form.nasHost} onChange={(e) => setForm({ ...form, nasHost: e.target.value })} className={inputCls + " w-full"} /></label>
        <label className="space-y-1 text-[12px] text-ink-600">PanSou 地址
          <input value={form.pansouUrl} onChange={(e) => setForm({ ...form, pansouUrl: e.target.value })} className={inputCls + " w-full"} /></label>
        <label className="space-y-1 text-[12px] text-ink-600">qBittorrent 地址
          <input value={form.qbUrl} onChange={(e) => setForm({ ...form, qbUrl: e.target.value })} className={inputCls + " w-full"} /></label>
        <label className="space-y-1 text-[12px] text-ink-600">qBittorrent 用户名
          <input value={form.qbUsername} onChange={(e) => setForm({ ...form, qbUsername: e.target.value })} className={inputCls + " w-full"} /></label>
        <label className="space-y-1 text-[12px] text-ink-600">qBittorrent 密码 {flags.hasQbPassword ? "（已配置）" : "（未配置）"}
          <input type="password" value={form.qbPassword} placeholder="留空保持不变" onChange={(e) => setForm({ ...form, qbPassword: e.target.value })} className={inputCls + " w-full"} /></label>
        <label className="space-y-1 text-[12px] text-ink-600">MoviePilot 地址
          <input value={form.mpUrl} onChange={(e) => setForm({ ...form, mpUrl: e.target.value })} className={inputCls + " w-full"} /></label>
        <label className="space-y-1 text-[12px] text-ink-600">MoviePilot API_TOKEN {flags.hasMpToken ? "（已配置）" : "（未配置）"}
          <input type="password" value={form.mpToken} placeholder="留空保持不变" onChange={(e) => setForm({ ...form, mpToken: e.target.value })} className={inputCls + " w-full"} /></label>
        <label className="space-y-1 text-[12px] text-ink-600">OpenList 地址
          <input value={form.openlistUrl} onChange={(e) => setForm({ ...form, openlistUrl: e.target.value })} className={inputCls + " w-full"} /></label>
        <label className="space-y-1 text-[12px] text-ink-600 sm:col-span-2">OpenList API Token {flags.hasOpenlistToken ? "（已配置）" : "（未配置）"}
          <input type="password" value={form.openlistToken} placeholder="留空保持不变" onChange={(e) => setForm({ ...form, openlistToken: e.target.value })} className={inputCls + " w-full"} /></label>
      </div>
      <div className="flex justify-end">
        <button type="submit" className={btnPrimary()} disabled={busy}>{busy ? "保存中…" : "保存设置"}</button>
      </div>
    </form>
  );
}
