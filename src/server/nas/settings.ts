/**
 * NAS 中枢 · 运行时配置（独立模块，供 fork 定制，低侵入上游）。
 * 凭据优先读环境变量（部署时写入 NAS 本地 .env，不进 git），也可由管理员在页面修改后存到 /data/nas-hub-settings.json。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, chmodSync } from "node:fs";
import { dirname, join } from "node:path";
import { config } from "../config.ts";
import { effectivePansouUrl, isEmbeddedPanSouEnabled } from "./pansou-embedded.ts"; // [nas-hub]

export type NasHubSettings = {
  nasHost: string;
  pansouUrl: string;
  qbUrl: string;
  qbUsername: string;
  qbPassword: string;
  mpUrl: string;
  mpToken: string;
  openlistUrl: string;
  openlistToken: string;
};

const DEFAULTS = {
  nasHost: "192.168.1.2",
  pansouUrl: "http://192.168.1.2:9880",
  qbUrl: "http://192.168.1.2:8899",
  qbUsername: "admin",
  mpUrl: "http://192.168.1.2:3004",
  openlistUrl: "http://192.168.1.2:52334",
};

function settingsFile(): string {
  const dbPath = process.env.DATABASE_PATH || config.databasePath || "./data/radar.db";
  return join(dirname(dbPath), "nas-hub-settings.json");
}

function envDefaults(): NasHubSettings {
  return {
    ...DEFAULTS,
    pansouUrl: process.env.NAS_PANSOU_URL || DEFAULTS.pansouUrl,
    qbUrl: process.env.NAS_QB_URL || DEFAULTS.qbUrl,
    qbUsername: process.env.NAS_QB_USERNAME || DEFAULTS.qbUsername,
    qbPassword: process.env.NAS_QB_PASSWORD || "",
    mpUrl: process.env.NAS_MP_URL || DEFAULTS.mpUrl,
    mpToken: process.env.NAS_MP_TOKEN || "",
    openlistUrl: process.env.NAS_OPENLIST_URL || DEFAULTS.openlistUrl,
    openlistToken: process.env.NAS_OPENLIST_TOKEN || "",
  };
}

let cache: { value: NasHubSettings; rawMtimeMs: number } | null = null;

export function getNasSettings(): NasHubSettings {
  const base = envDefaults();
  const file = settingsFile();
  let saved: Partial<NasHubSettings> = {};
  let mtime = -1;
  try {
    if (existsSync(file)) {
      const statMtime = Math.floor(Date.now() / 1000); // 文件内容变化即整体重读（对象小、读取便宜，不依赖 mtime 精度）
      void statMtime;
      saved = JSON.parse(readFileSync(file, "utf8")) as Partial<NasHubSettings>;
    }
  } catch {
    saved = {};
  }
  const merged: NasHubSettings = { ...base };
  for (const k of Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[]) {
    const v = saved[k];
    if (typeof v === "string" && v.trim()) (merged as Record<string, string>)[k] = k === "nasHost" ? v.trim() : v.trim().replace(/\/+$/, "");
  }
  const strOr = (v: unknown, fallback: string) => (typeof v === "string" && v ? v : fallback);
  merged.qbPassword = strOr(saved.qbPassword, base.qbPassword);
  merged.mpToken = strOr(saved.mpToken, base.mpToken);
  merged.openlistToken = strOr(saved.openlistToken, base.openlistToken);
  if (merged.nasHost.endsWith("/")) merged.nasHost = merged.nasHost.replace(/\/+$/, "");
  if (isEmbeddedPanSouEnabled()) merged.pansouUrl = effectivePansouUrl(merged.pansouUrl); // [nas-hub]
  cache = { value: merged, rawMtimeMs: mtime };
  return merged;
}

export function cleanHttpUrl(value: unknown, field: string): string {
  const s = typeof value === "string" ? value.trim().replace(/\/+$/, "") : "";
  if (!s) throw new Error(`${field} 不能为空`);
  let u: URL;
  try { u = new URL(s); } catch { throw new Error(`${field} 不是合法的 URL`); }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error(`${field} 只支持 http/https 地址`);
  return s;
}

export function cleanNasHost(value: unknown): string {
  const s = typeof value === "string" ? value.trim() : "";
  if (!/^[a-zA-Z0-9.:[\]-]+$/.test(s) || s.length > 80) throw new Error("NAS 主机地址格式不正确（填内网 IP 或主机名即可）");
  return s;
}

export function saveNasSettings(input: Record<string, unknown>): void {
  const cur = getNasSettings();
  const next: NasHubSettings = {
    nasHost: input.nasHost !== undefined ? cleanNasHost(input.nasHost) : cur.nasHost,
    pansouUrl: input.pansouUrl !== undefined && String(input.pansouUrl).trim() ? cleanHttpUrl(input.pansouUrl, "PanSou 地址") : cur.pansouUrl,
    qbUrl: input.qbUrl !== undefined && String(input.qbUrl).trim() ? cleanHttpUrl(input.qbUrl, "qBittorrent 地址") : cur.qbUrl,
    qbUsername: input.qbUsername !== undefined && String(input.qbUsername).trim() ? String(input.qbUsername).trim().slice(0, 80) : cur.qbUsername,
    // 密码/Token 留空表示沿用原值
    qbPassword: typeof input.qbPassword === "string" && input.qbPassword.length > 0 ? input.qbPassword.slice(0, 200) : cur.qbPassword,
    mpUrl: input.mpUrl !== undefined && String(input.mpUrl).trim() ? cleanHttpUrl(input.mpUrl, "MoviePilot 地址") : cur.mpUrl,
    mpToken: typeof input.mpToken === "string" && input.mpToken.length > 0 ? input.mpToken.trim().slice(0, 200) : cur.mpToken,
    openlistUrl: input.openlistUrl !== undefined && String(input.openlistUrl).trim() ? cleanHttpUrl(input.openlistUrl, "OpenList 地址") : cur.openlistUrl,
    openlistToken: typeof input.openlistToken === "string" && input.openlistToken.length > 0 ? input.openlistToken.trim().slice(0, 300) : cur.openlistToken,
  };
  const file = settingsFile();
  mkdirSync(dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
  renameSync(tmp, file);
  try { chmodSync(file, 0o600); } catch { /* best effort */ }
  cache = null;
}

/** 给前端的脱敏视图：绝不回传明文密码/Token */
export function publicNasSettings(s = getNasSettings()): Record<string, unknown> {
  return {
    nasHost: s.nasHost,
    pansouUrl: s.pansouUrl,
    qbUrl: s.qbUrl,
    qbUsername: s.qbUsername,
    hasQbPassword: Boolean(s.qbPassword),
    mpUrl: s.mpUrl,
    hasMpToken: Boolean(s.mpToken),
    openlistUrl: s.openlistUrl,
    hasOpenlistToken: Boolean(s.openlistToken),
  };
}

export function buildServiceLinks(s = getNasSettings()): { label: string; url: string; desc: string }[] {
  const h = s.nasHost;
  return [
    { label: "PanSou 盘搜", url: `http://${h}:9880`, desc: isEmbeddedPanSouEnabled() ? "内嵌一体运行 · 兼容入口" : "网盘聚合检索原站" },
    { label: "qBittorrent", url: s.qbUrl, desc: "BT/磁力下载管理" },
    { label: "MoviePilot", url: s.mpUrl, desc: "影视订阅与媒体库" },
    { label: "OpenList", url: s.openlistUrl, desc: "网盘与本地文件挂载" },
    { label: "TaoSync", url: `http://${h}:9023`, desc: "网盘自动同步任务" },
    { label: "Obsidian (Ignis)", url: `http://${h}:8282`, desc: "网页版笔记库" },
    { label: "Home Assistant", url: `http://${h}:8123`, desc: "智能家居中枢" },
    { label: "Gitea", url: `http://${h}:3300`, desc: "内网 Git 代码托管" },
    { label: "呆呆面板", url: `http://${h}:5700`, desc: "定时任务面板" },
    { label: "DockerCopilot", url: `http://${h}:52333`, desc: "容器批量更新管理" },
  ];
}
