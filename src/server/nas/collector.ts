/**
 * NAS 中枢 · PanSou 关键词订阅采集器（kind = "nas-pansou"）
 *
 * 与上游 external/pansou.ts 的关系：
 * - 复用 pansouProvider 的响应解析/去重/脱敏，直接走内网直连 HTTP（不走 mihomo 代理）。
 * - 与外部检索「永不落库」的红线互不冲突：本采集器是标准 Collector，结果走正常 ingest → enrich → AI 二审 → 去重 → 频道/推送管线，
 *   由源级 fixedCategory="pan" 固定在「网盘资源」，kindHint="info"。
 */
import { createHash } from "node:crypto";
import { createHttp } from "../http.ts";
import { pansouProvider } from "../external/pansou.ts";
import type { ExternalHit } from "../external/types.ts";
import { run } from "../db.ts";
import type { Collector, RawItem } from "../collectors/types.ts";
import { effectivePansouUrl } from "./pansou-embedded.ts"; // [nas-hub]
import { getNasSettings } from "./settings.ts";

export const NAS_PANSOU_SOURCE_ID = "nas-pansou";

export const ALLOWED_CLOUD_TYPES = ["quark", "aliyun", "115", "123", "xunlei", "uc", "baidu", "tianyi", "magnet"] as const;
export type CloudTypeKey = (typeof ALLOWED_CLOUD_TYPES)[number];

export const DEFAULT_CLOUD_TYPES: string[] = ["quark", "aliyun", "115", "123", "xunlei", "uc", "baidu"];

export const CLOUD_TYPE_LABEL: Record<string, string> = {
  quark: "夸克网盘",
  aliyun: "阿里云盘",
  "115": "115网盘",
  "123": "123网盘",
  xunlei: "迅雷云盘",
  uc: "UC网盘",
  baidu: "百度网盘",
  tianyi: "天翼云盘",
  magnet: "磁力链接",
  other: "其他分享",
};

export function parseKeywordList(input: unknown, max = 20): string[] {
  const list = Array.isArray(input)
    ? input.map((x) => String(x ?? ""))
    : typeof input === "string"
      ? input.split(/[\n,，;；]+/)
      : [];
  const out: string[] = [];
  for (const raw of list) {
    const s = raw.replace(/\s+/g, " ").trim().slice(0, 50);
    if (!s) continue;
    if (!out.some((x) => x.toLowerCase() === s.toLowerCase())) out.push(s);
    if (out.length >= max) break;
  }
  return out;
}

export function parseCloudTypes(input: unknown): string[] {
  if (!Array.isArray(input)) return [...DEFAULT_CLOUD_TYPES];
  const out: string[] = [];
  for (const v of input) {
    const s = String(v);
    if ((ALLOWED_CLOUD_TYPES as readonly string[]).includes(s) && !out.includes(s)) out.push(s);
  }
  return out;
}

export function detectDriveKey(url: string, summary?: string | null): string {
  const u = url.toLowerCase();
  if (u.startsWith("magnet:")) return "magnet";
  if (u.startsWith("ed2k:")) return "ed2k";
  if (u.includes("quark.cn")) return "quark";
  if (u.includes("alipan.com") || u.includes("aliyundrive.com")) return "aliyun";
  if (u.includes("115.com") || u.includes("anxia.com")) return "115";
  if (u.includes("123pan.com") || u.includes("123912.com")) return "123";
  if (u.includes("xunlei.com")) return "xunlei";
  if (u.includes("uc.cn")) return "uc";
  if (u.includes("baidu.com")) return "baidu";
  if (u.includes("189.cn")) return "tianyi";
  const s = summary ?? "";
  for (const [k, label] of Object.entries(CLOUD_TYPE_LABEL)) {
    if (label === s) return k;
  }
  if (s.includes("夸克")) return "quark";
  if (s.includes("阿里")) return "aliyun";
  if (s.includes("百度")) return "baidu";
  if (s.includes("115")) return "115";
  return "other";
}

/** PanSou datetime 有 '0001-01-01' 占位和无时区时间戳；年份 <2000 一律视为未知（返回 0），避免被当成超老数据丢弃 */
export function publishedTimeMs(value?: string | null): number {
  if (!value || typeof value !== "string") return 0;
  const t = Date.parse(value);
  if (!Number.isFinite(t)) return 0;
  const year = new Date(t).getUTCFullYear();
  if (year < 2000 || year > new Date().getUTCFullYear() + 1) return 0;
  return t;
}

export function cleanExtractCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim().replace(/^提取码\s*[:：]?\s*/i, "");
  if (!s || /^(无|暂无|null|none|-|-%|空)$/i.test(s)) return null;
  const m = /^([A-Za-z0-9]{4,12})$/.exec(s);
  if (m?.[1]) return m[1];
  const inner = /(?:^|\s|：|:)([A-Za-z0-9]{4,6})(?:\s|$|[，,。])/.exec(s);
  return inner?.[1] ?? null;
}

export function isWithinMaxAge(publishedAt: string | null | undefined, maxAgeDays: number, nowMs = Date.now()): boolean {
  const t = publishedTimeMs(publishedAt);
  if (!t) return true; // 无可靠发布时间不丢（网盘分享很多不带时间）
  const maxAgeMs = Math.max(1, maxAgeDays) * 86400_000;
  return nowMs - t <= maxAgeMs;
}

export function externalHitToRawItem(hit: ExternalHit, keyword: string): RawItem {
  const driveKey = detectDriveKey(hit.url, hit.summary);
  const driveLabel = CLOUD_TYPE_LABEL[driveKey] ?? hit.summary ?? driveKey;
  const code = cleanExtractCode(hit.extractCode);
  const cleanTitle = hit.title.replace(/\s+/g, " ").trim().slice(0, 150);
  const summary = `【${driveLabel}】${code ? `提取码 ${code} · ` : ""}PanSou 聚合分享（命中订阅：${keyword}）`.slice(0, 280);
  const pubMs = publishedTimeMs(hit.publishedAt);
  const contentLines = [
    `网盘类型：${driveLabel}`,
    `分享链接：${hit.url}`,
    ...(code ? [`提取码：${code}`] : []),
    ...(pubMs ? [`分享时间：${new Date(pubMs).toISOString()}`] : []),
    ...((hit.tags ?? []).length ? [`来源渠道：${hit.tags!.join(", ")}`] : []),
    `订阅关键词：${keyword}`,
  ];
  const urlKeyBase = hit.url.startsWith("magnet:") || hit.url.startsWith("ed2k:") ? hit.url : hit.url.split("?")[0];
  const externalId = createHash("sha256").update(`${driveKey}|${urlKeyBase}`).digest("hex").slice(0, 24);
  return {
    externalId,
    url: hit.url,
    title: cleanTitle,
    summary,
    content: contentLines.join("\n"),
    publishedAt: pubMs ? new Date(pubMs).toISOString() : null,
    tags: [driveLabel],
    categoryHint: "pan",
    kindHint: "info",
    imageUrl: hit.imageUrl ?? null,
  };
}

/** 按关键词轮询交错，避免某一个热门词把每轮入库名额吃光 */
export function roundRobinInterleave<T>(buckets: T[][], cap: number): T[] {
  const out: T[] = [];
  const maxLen = Math.max(0, ...buckets.map((b) => b.length));
  for (let i = 0; i < maxLen && out.length < cap; i += 1) {
    for (const b of buckets) {
      const item = b[i];
      if (item !== undefined && out.length < cap) out.push(item);
    }
  }
  return out;
}

/** 长关键词带空格在 PanSou 可能触发严格全词匹配导致 0 结果，生成无空格降级词与核心首词候选 */
export function buildFallbackQueries(keyword: string): string[] {
  const k = keyword.trim();
  if (!/\s/.test(k)) return [];
  const compact = k.replace(/\s+/g, "");
  const first = k.split(/\s+/)[0] ?? "";
  const out: string[] = [];
  if (compact && compact.length <= 30 && compact.toLowerCase() !== k.toLowerCase()) out.push(compact);
  if (first && first.length >= 2 && first.toLowerCase() !== compact.toLowerCase()) out.push(first);
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export const nasPanSouCollector: Collector = {
  kind: "nas-pansou",
  label: "NAS PanSou · 关键词订阅搜盘",
  defaults: {
    enabled: true,
    config: {
      baseUrl: "",
      keywords: ["葬送的芙莉莲", "Switch游戏", "FLAC无损", "Python教程"],
      cloudTypes: [...DEFAULT_CLOUD_TYPES],
      perType: 3,
      maxAgeDays: 14,
    },
  },
  async collect(ctx) {
    const s = getNasSettings();
    const baseUrl = effectivePansouUrl(String(ctx.config.baseUrl ?? "").trim().replace(/\/+$/, "") || s.pansouUrl); // [nas-hub] 内嵌开启时统一走本地回环
    const keywords = parseKeywordList(ctx.config.keywords, 20);
    const cloudTypes = ctx.config.cloudTypes !== undefined ? parseCloudTypes(ctx.config.cloudTypes) : [...DEFAULT_CLOUD_TYPES];
    const perType = Math.min(Math.max(Number(ctx.config.perType ?? 3) || 3, 1), 10);
    const maxAgeDays = Math.min(Math.max(Number(ctx.config.maxAgeDays ?? 14) || 14, 1), 365);

    if (!keywords.length || !cloudTypes.length) {
      return { items: [], degraded: keywords.length ? "未勾选任何网盘类型" : "未配置订阅关键词（可在 NAS 中枢 → 订阅搜盘里添加）" };
    }

    // 内网直连 HTTP：PanSou 在局域网，不能走外网代理
    const direct = createHttp({ proxy: "", timeoutMs: 25_000, gapMs: 0 });
    const errors: string[] = [];
    const buckets: RawItem[][] = [];
    const seenUrl = new Set<string>();

    for (let i = 0; i < keywords.length; i += 1) {
      const kw = keywords[i]!;
      if (i > 0) await sleep(400); // 给 PanSou 留喘息，避免多关键词并发冲击上游 TG/插件
      try {
        const runQuery = async (q: string) => pansouProvider.search({
          query: q,
          limit: 500,
          config: { baseUrl, perType },
          timeoutMs: 25_000,
          http: direct,
          log: ctx.log,
        });
        const toItems = (rawHits: ExternalHit[]): RawItem[] => {
          const acc: RawItem[] = [];
          for (const h of rawHits) {
            const driveKey = detectDriveKey(h.url, h.summary);
            if (!cloudTypes.includes(driveKey)) continue;
            if (!isWithinMaxAge(h.publishedAt, maxAgeDays)) continue;
            const dedupKey = driveKey + "|" + (h.url.startsWith("magnet:") || h.url.startsWith("ed2k:") ? h.url : h.url.split("?")[0]);
            if (seenUrl.has(dedupKey)) continue;
            seenUrl.add(dedupKey);
            acc.push(externalHitToRawItem(h, kw));
          }
          return acc;
        };
        let items = toItems(await runQuery(kw));
        if (!items.length) {
          for (const fq of buildFallbackQueries(kw)) {
            await sleep(300);
            items = toItems(await runQuery(fq));
            if (items.length) { ctx.log(`关键词「${kw}」原词无结果，降级词「${fq}」命中 ${items.length} 条`); break; }
          }
        }
        buckets.push(items);
        ctx.log(`关键词「${kw}」命中筛选后 ${items.length} 条`);
      } catch (err) {
        errors.push(`${kw}(${err instanceof Error ? err.message : String(err)})`.slice(0, 100));
      }
    }

    const cap = Math.min(300, Math.max(ctx.maxItems || 100, keywords.length * perType * 3));
    const items = roundRobinInterleave(buckets, cap);
    return {
      items,
      degraded: errors.length ? `部分关键词搜盘失败：${errors.slice(0, 3).join("；")}` : null,
    };
  },
};

export const nasCollectors: Collector[] = [nasPanSouCollector];

/**
 * 自愈插入默认订阅源（仅当不存在时）。
 * 刻意不塞进上游 SEEDS 数组：既不改变上游 SEEDS.length 基线断言，也避免 ensureSources 的种子指纹机制覆盖用户在页面改过的配置。
 */
export function ensureNasPanSouSource(): void {
  run(
    `INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at)
     SELECT ?, ?, 'nas-pansou', 1, ?, 3600, ?
     WHERE NOT EXISTS (SELECT 1 FROM sources WHERE id = ?)`,
    NAS_PANSOU_SOURCE_ID,
    "NAS PanSou · 关键词订阅搜盘",
    JSON.stringify({
      baseUrl: "",
      keywords: ["葬送的芙莉莲", "Switch游戏", "FLAC无损", "Python教程"],
      cloudTypes: [...DEFAULT_CLOUD_TYPES],
      perType: 3,
      maxAgeDays: 14,
      fixedCategory: "pan",
      kindHint: "info",
      categoryHint: "pan",
    }),
    new Date().toISOString(),
    NAS_PANSOU_SOURCE_ID,
  );
}
