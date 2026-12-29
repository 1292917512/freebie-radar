/**
 * NAS 中枢 · 后端路由
 * 全部挂在 /api/admin/nas/* 下：上游 manifest 规则 /^\/api\/admin\// 自动要求 ADMIN_TOKEN，
 * 前端 installAuthFetch 对 /api/admin/* 自动附带 Bearer token —— 无需修改 routes/manifest.ts 与 routes/index.ts 鉴权中间件。
 */
import type { Hono } from "hono";
import { get, run } from "../db.ts";
import { pansouProvider } from "../external/pansou.ts";
import type { ExternalHit } from "../external/types.ts";
import { directHttp } from "./clients.ts";
import { ensureSources, runSource, resetSourceBackoff } from "../collectors/index.ts";
import { reconcileSourceCategory } from "../source-settings.ts";
import { buildServiceLinks, getNasSettings, publicNasSettings, saveNasSettings } from "./settings.ts";
import { effectivePansouUrl, startEmbeddedPanSou } from "./pansou-embedded.ts"; // [nas-hub]
import {
  mpAddSubscribe,
  mpOverview,
  mpRefreshSubscribes,
  mpSearch,
  mpSubscribes,
  openlistList,
  pansouHealth,
  qbAddTorrents,
  qbOverview,
} from "./clients.ts";
import {
  ensureNasPanSouSource,
  ALLOWED_CLOUD_TYPES,
  DEFAULT_CLOUD_TYPES,
  NAS_PANSOU_SOURCE_ID,
  parseCloudTypes,
  parseKeywordList,
} from "./collector.ts";

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function errStatus(err: unknown): 400 | 500 {
  const msg = errMsg(err);
  return /不能为空|不正确|格式|请填写|最多|非法|未配置/.test(msg) ? 400 : 500;
}

type SourceRowLite = {
  id: string;
  name: string;
  enabled: number;
  interval_sec: number;
  config: string;
  last_run_at: string | null;
  last_status: string | null;
  last_error: string | null;
};

function readPanSouSource() {
  ensureNasPanSouSource();
  const row = get<SourceRowLite>("SELECT id, name, enabled, interval_sec, config, last_run_at, last_status, last_error FROM sources WHERE id = ?", NAS_PANSOU_SOURCE_ID);
  if (!row) throw new Error("PanSou 订阅源尚未初始化");
  let cfg: Record<string, unknown> = {};
  try { cfg = JSON.parse(row.config || "{}") as Record<string, unknown>; } catch { cfg = {}; }
  return {
    source: {
      id: row.id,
      name: row.name,
      enabled: row.enabled === 1,
      intervalSec: row.interval_sec,
      lastRunAt: row.last_run_at,
      lastStatus: row.last_status,
      lastError: row.last_error,
    },
    keywords: parseKeywordList(cfg.keywords),
    cloudTypes: cfg.cloudTypes !== undefined ? parseCloudTypes(cfg.cloudTypes) : [...DEFAULT_CLOUD_TYPES],
    perType: Math.min(Math.max(Number(cfg.perType ?? 3) || 3, 1), 10),
    maxAgeDays: Math.min(Math.max(Number(cfg.maxAgeDays ?? 14) || 14, 1), 365),
    allowedCloudTypes: ALLOWED_CLOUD_TYPES,
  };
}


const pansouSearchCache = new Map<string, { ts: number; hits: ExternalHit[] }>();

/**
 * PanSou 网盘分享是「资源信息」而非「限时白嫖促销」，但 AI 二审常把免费网盘分享判为 kind=freebie，
 * 上游对缺福利证据的 freebie 会放进 review 待复核区，导致 pan（网盘/网课）频道默认列表看不到。
 * 这里对【AI 明确判保留 ai_keep=1】的本源条目统一归为 kind='info' + category='pan' 并激活展示；
 * AI 判拒绝（ai_keep=0）或屏蔽/人工关闭（status='ignored'）的一概不动。
 */
function normalizePanSouItems(): number {
  try {
    const r = run(
      `UPDATE items
         SET status = CASE WHEN status = 'review' THEN 'active' ELSE status END,
             kind = 'info'
       WHERE source_id = ? AND ai_keep = 1 AND status IN ('active', 'review') AND kind = 'freebie'`,
      NAS_PANSOU_SOURCE_ID,
    );
    return Number(r.changes) || 0;
  } catch {
    return 0;
  }
}

let collectInFlight = false;

export function registerNasRoutes(app: Hono): void {
  startEmbeddedPanSou(); // [nas-hub] 若镜像内置 PanSou 二进制则启动子进程与 9880 兼容口
  // [nas-hub] 内网免密双挂载：/api/nas/* 命中 manifest public 规则免密码；/api/admin/nas/* 仅作旧地址兼容
  const bases = ["/api/nas", "/api/admin/nas"];
  try { ensureNasPanSouSource(); normalizePanSouItems(); } catch { /* DB 未就绪时由后续接口按需自愈 */ }
  // 定时采集走上游 cron 不经过本路由，每 60s 做一次轻量幂等状态对齐（仅 1 条 WHERE source_id 命中索引的 UPDATE）
  const timer = setInterval(() => { normalizePanSouItems(); }, 60_000);
  if (typeof timer.unref === "function") timer.unref();
  for (const base of bases) {
  app.get(`${base}/overview`, async (c) => {
    const wrap = async <T>(fn: () => Promise<T>) => {
      try { return { ok: true as const, data: await fn() }; }
      catch (err) { return { ok: false as const, error: errMsg(err) }; }
    };
    const [pansou, qb, mp, ol] = await Promise.all([
      wrap(() => pansouHealth()),
      wrap(() => qbOverview()),
      wrap(() => mpOverview()),
      wrap(async () => {
        const r = await openlistList("/");
        return { ok: true, rootEntries: r.files.length, sampleDirs: r.files.filter((f) => f.isDir).slice(0, 6).map((f) => f.name) };
      }),
    ]);
    return c.json({
      services: { pansou, qbittorrent: qb, moviepilot: mp, openlist: ol },
      links: buildServiceLinks(getNasSettings()),
      settings: publicNasSettings(getNasSettings()),
    });
  });

  app.get(`${base}/settings`, (c) => c.json({ settings: publicNasSettings(getNasSettings()), links: buildServiceLinks(getNasSettings()) }));

  app.put(`${base}/settings`, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      saveNasSettings(body);
      return c.json({ ok: true, settings: publicNasSettings(getNasSettings()), links: buildServiceLinks(getNasSettings()) });
    } catch (err) {
      return c.json({ error: errMsg(err) }, errStatus(err));
    }
  });

  app.get(`${base}/pansou-subscriptions`, (c) => {
    try { return c.json(readPanSouSource()); }
    catch (err) { return c.json({ error: errMsg(err) }, 500); }
  });

  app.put(`${base}/pansou-subscriptions`, async (c) => {
    try {
      ensureSources();
      const row = get<{ config: string; enabled: number; interval_sec: number }>("SELECT config, enabled, interval_sec FROM sources WHERE id = ?", NAS_PANSOU_SOURCE_ID);
      if (!row) return c.json({ error: "PanSou 订阅源不存在" }, 404);
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      let cfg: Record<string, unknown> = {};
      try { cfg = JSON.parse(row.config || "{}") as Record<string, unknown>; } catch { cfg = {}; }

      if (body.keywords !== undefined) {
        const arr = Array.isArray(body.keywords) ? body.keywords : [];
        if (Array.isArray(body.keywords) && body.keywords.length > 20) return c.json({ error: "最多订阅 20 个关键词" }, 400);
        cfg.keywords = parseKeywordList(arr, 20);
      }
      if (body.cloudTypes !== undefined) {
        if (!Array.isArray(body.cloudTypes)) return c.json({ error: "cloudTypes 必须是数组" }, 400);
        cfg.cloudTypes = parseCloudTypes(body.cloudTypes);
      }
      if (body.perType !== undefined) {
        const n = Number(body.perType);
        if (!Number.isFinite(n) || n < 1 || n > 10) return c.json({ error: "每种网盘保留条数需在 1～10 之间" }, 400);
        cfg.perType = Math.round(n);
      }
      if (body.maxAgeDays !== undefined) {
        const n = Number(body.maxAgeDays);
        if (!Number.isFinite(n) || n < 1 || n > 365) return c.json({ error: "仅收最近天数需在 1～365 之间" }, 400);
        cfg.maxAgeDays = Math.round(n);
      }
      const enabled = body.enabled !== undefined ? Boolean(body.enabled) : row.enabled === 1;
      let intervalSec = row.interval_sec;
      if (body.intervalSec !== undefined) {
        const n = Number(body.intervalSec);
        if (!Number.isFinite(n) || n < 300 || n > 86400) return c.json({ error: "采集间隔需在 300 秒（5 分钟）～86400 秒之间" }, 400);
        intervalSec = Math.round(n);
      }
      run("UPDATE sources SET config = ?, enabled = ?, interval_sec = ? WHERE id = ?", JSON.stringify(cfg), enabled ? 1 : 0, intervalSec, NAS_PANSOU_SOURCE_ID);
      resetSourceBackoff(NAS_PANSOU_SOURCE_ID);
      reconcileSourceCategory(NAS_PANSOU_SOURCE_ID);
      return c.json(readPanSouSource());
    } catch (err) {
      return c.json({ error: errMsg(err) }, errStatus(err));
    }
  });

  app.post(`${base}/pansou-collect`, async (c) => {
    if (collectInFlight) return c.json({ error: "正在搜盘采集，请稍候再看结果" }, 409);
    collectInFlight = true;
    try {
      ensureSources();
      const summary = await runSource(NAS_PANSOU_SOURCE_ID, { maxItems: 200 });
      normalizePanSouItems();
      // AI 异步补审落库后再对齐一次（最多延迟 45 秒内两次兜底）
      for (const delayMs of [12_000, 35_000]) {
        const t = setTimeout(() => { normalizePanSouItems(); }, delayMs);
        if (typeof t.unref === "function") t.unref();
      }
      return c.json({ ok: summary.status !== "failed", summary, subscriptions: readPanSouSource() });
    } catch (err) {
      return c.json({ error: errMsg(err) }, 500);
    } finally {
      collectInFlight = false;
    }
  });


  app.get(`${base}/pansou/search`, async (c) => {
    try {
      const q = (c.req.query("q") || "").trim().slice(0, 80);
      if (!q) return c.json({ hits: [], elapsedMs: 0 });
      const refresh = c.req.query("refresh") === "1";
      const key = q.toLowerCase();
      const cached = pansouSearchCache.get(key);
      if (!refresh && cached && Date.now() - cached.ts < 5 * 60_000) {
        return c.json({ hits: cached.hits, elapsedMs: 0, cached: true });
      }
      const started = Date.now();
      const baseUrl = effectivePansouUrl(getNasSettings().pansouUrl);
      const http = directHttp(25_000);
      const hits = await pansouProvider.search({
        query: q,
        limit: 80,
        config: { baseUrl, perType: 8 },
        timeoutMs: 25_000,
        http,
        log: () => {},
      });
      if (pansouSearchCache.size > 100) {
        for (const [k, v] of pansouSearchCache) if (Date.now() - v.ts > 30 * 60_000) pansouSearchCache.delete(k);
      }
      pansouSearchCache.set(key, { ts: Date.now(), hits });
      return c.json({ hits, elapsedMs: Date.now() - started, cached: false });
    } catch (err) {
      return c.json({ error: errMsg(err) }, errStatus(err));
    }
  });

  app.get(`${base}/qbittorrent/overview`, async (c) => {
    try { return c.json(await qbOverview()); }
    catch (err) { return c.json({ error: errMsg(err) }, errStatus(err)); }
  });

  app.post(`${base}/qbittorrent/add`, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      return c.json(await qbAddTorrents(body));
    } catch (err) {
      return c.json({ error: errMsg(err) }, errStatus(err));
    }
  });

  app.get(`${base}/moviepilot/search`, async (c) => {
    try {
      const q = c.req.query("q") ?? "";
      if (!q.trim()) return c.json({ results: [] });
      return c.json({ results: await mpSearch(q, 12) });
    } catch (err) {
      return c.json({ error: errMsg(err) }, errStatus(err));
    }
  });

  app.get(`${base}/moviepilot/subscribes`, async (c) => {
    try { return c.json({ subscribes: await mpSubscribes() }); }
    catch (err) { return c.json({ error: errMsg(err) }, errStatus(err)); }
  });

  app.post(`${base}/moviepilot/subscribe`, async (c) => {
    try {
      const body = await c.req.json().catch(() => ({})) as Record<string, unknown>;
      return c.json(await mpAddSubscribe(body));
    } catch (err) {
      return c.json({ error: errMsg(err) }, errStatus(err));
    }
  });

  app.post(`${base}/moviepilot/refresh`, async (c) => {
    try { return c.json(await mpRefreshSubscribes()); }
    catch (err) { return c.json({ error: errMsg(err) }, errStatus(err)); }
  });

  app.get(`${base}/openlist/list`, async (c) => {
    try { return c.json(await openlistList(c.req.query("path") || "/")); }
    catch (err) { return c.json({ error: errMsg(err) }, errStatus(err)); }
  });
  }
}
