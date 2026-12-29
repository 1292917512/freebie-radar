/**
 * NAS 中枢 · 内嵌 PanSou（可选一体化运行，低侵入上游独立模块）
 *
 * 当镜像内存在 PanSou 二进制（默认 /opt/pansou/pansou，静态链接 musl Go 可执行文件）时：
 *  1. 由雷达 Node 进程作为「保姆」拉起本地 PanSou 子进程（监听 127.0.0.1:PANSOU_INTERNAL_PORT，默认 18888），
 *     崩溃自动退避重启，Node 退出时同步回收子进程，缓存/日志落在 /data/pansou（原生磁盘卷，不进 FUSE）。
 *  2. 雷达自身所有 PanSou 调用经 effectivePansouUrl() 直连容器内回环地址，不走外部网络与 mihomo 代理；
 *     PanSou 子进程自身采集境外 TG 频道则继承容器 HTTP_PROXY/HTTPS_PROXY/NO_PROXY（自动国内外分流）。
 *  3. 同时监听对外兼容端口（默认 0.0.0.0:9880）：/api/* 及插件子路径透明反代给本地 PanSou，
 *     其余路径托管内嵌前端 dist（SPA fallback），因此旧的 http://<NAS_IP>:9880、pansou.anelf.cn 与巡检脚本零感知。
 *
 * 若二进制不存在或 PANSOU_EMBEDDED=0，则不启用并优雅回落到外部配置的 pansouUrl，绝不影响雷达启动。
 */
import { spawn, type ChildProcess } from "node:child_process";
import { createServer, request as httpRequest, type Server as HttpServer } from "node:http";
import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { config } from "../config.ts";

const BIN_PATH = process.env.PANSOU_BIN || "/opt/pansou/pansou";
const FRONTEND_DIR = process.env.PANSOU_FRONTEND_DIR || "/opt/pansou/frontend/dist";
const DEFAULT_ENV_FILE = process.env.PANSOU_DEFAULT_ENV_FILE || "/opt/pansou/pansou-default.env";
const INTERNAL_PORT = Number(process.env.PANSOU_INTERNAL_PORT || 18888) || 18888;
const COMPAT_PORT_RAW = process.env.PANSOU_COMPAT_PORT;
const COMPAT_PORT = COMPAT_PORT_RAW === undefined ? 9880 : Number(COMPAT_PORT_RAW);

let started = false;
let enabled = false;
let child: ChildProcess | null = null;
let stopping = false;
let restartTimer: NodeJS.Timeout | null = null;
let restartDelayMs = 3000;
let compatServer: HttpServer | null = null;

export function isEmbeddedPanSouEnabled(): boolean {
  return enabled;
}

export function getInternalPansouUrl(): string {
  return `http://127.0.0.1:${INTERNAL_PORT}`;
}

export function effectivePansouUrl(configured?: string): string {
  if (enabled) return getInternalPansouUrl();
  return (configured || process.env.NAS_PANSOU_URL || "http://192.168.1.2:9880").replace(/\/+$/, "");
}

export function embeddedPanSouStatus(): { enabled: boolean; running: boolean; internalUrl: string; compatPort: number } {
  return {
    enabled,
    running: Boolean(child && child.exitCode === null && !child.killed),
    internalUrl: getInternalPansouUrl(),
    compatPort: COMPAT_PORT,
  };
}

function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  try {
    if (!existsSync(file)) return out;
    for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith("#")) continue;
      const idx = line.indexOf("=");
      if (idx <= 0) continue;
      const k = line.slice(0, idx).trim();
      let v = line.slice(idx + 1).trim();
      if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
      out[k] = v;
    }
  } catch { /* ignore */ }
  return out;
}

function buildChildEnv(dataDir: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = parseEnvFile(DEFAULT_ENV_FILE);
  // 继承代理与区域变量，让 PanSou 采集 TG 等境外源走 mihomo 自动分流
  for (const k of ["TZ", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy"]) {
    if (process.env[k] !== undefined) env[k] = process.env[k];
  }
  // 允许显式环境变量覆盖默认插件/频道列表
  for (const k of ["ENABLED_PLUGINS", "CHANNELS", "CACHE_ENABLED", "CACHE_TTL", "MAX_CONCURRENCY", "MAX_PAGES", "HEALTH_CHECK_INTERVAL", "HEALTH_CHECK_TIMEOUT", "HEALTH_CHECK_RETRIES"]) {
    if (process.env[k]) env[k] = process.env[k];
  }
  const noProxy = env.NO_PROXY || env.no_proxy || "";
  if (!noProxy.includes("127.0.0.1")) env.NO_PROXY = noProxy ? `${noProxy},127.0.0.1,localhost` : "127.0.0.1,localhost";

  env.PANSOU_HOST = "127.0.0.1";
  env.PANSOU_PORT = String(INTERNAL_PORT);
  // 防止 Go 侧 fallback 读雷达自身的 PORT=8788
  env.PORT = String(INTERNAL_PORT);
  env.CACHE_PATH = join(dataDir, "cache");
  env.LOG_PATH = join(dataDir, "logs");
  return env;
}

const API_PREFIXES = ["/api/", "/qqpd/", "/gying/", "/weibo/", "/panlian/", "/woniu/"];

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".webp": "image/webp",
};

function proxyToBackend(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void {
  const headers: Record<string, string | string[] | undefined> = { ...req.headers };
  headers.host = `127.0.0.1:${INTERNAL_PORT}`;
  delete headers["proxy-connection"];
  const upstream = httpRequest({
    host: "127.0.0.1",
    port: INTERNAL_PORT,
    path: req.url || "/",
    method: req.method || "GET",
    headers,
    timeout: 120_000,
  }, (upRes) => {
    res.writeHead(upRes.statusCode || 502, upRes.headers);
    upRes.pipe(res);
  });
  upstream.on("timeout", () => { upstream.destroy(new Error("upstream timeout")); });
  upstream.on("error", (err) => {
    if (!res.headersSent) res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: `内嵌 PanSou 暂未就绪: ${err.message}` }));
  });
  req.pipe(upstream);
}

function serveFrontend(req: import("node:http").IncomingMessage, res: import("node:http").ServerResponse): void {
  const base = resolve(FRONTEND_DIR);
  let pathname = "/";
  try { pathname = decodeURIComponent(new URL(req.url || "/", "http://localhost").pathname); } catch { pathname = "/"; }
  const candidate = resolve(base, "." + pathname);
  const safeCandidate = candidate === base || candidate.startsWith(base + sep) ? candidate : base;
  let target = safeCandidate;
  try {
    if (!existsSync(target) || !statSync(target).isFile()) {
      target = join(base, "index.html");
    }
    if (!existsSync(target)) {
      res.writeHead(302, { location: `http://${req.headers.host || "192.168.1.2:8788"}/#nas` });
      res.end();
      return;
    }
    const body = readFileSync(target);
    const type = MIME[extname(target).toLowerCase()] || "application/octet-stream";
    res.writeHead(200, { "content-type": type, "content-length": String(body.length), "cache-control": extname(target) === ".html" ? "no-cache" : "public, max-age=3600" });
    res.end(req.method === "HEAD" ? undefined : body);
  } catch (err) {
    res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
    res.end(String(err));
  }
}

function startCompatServer(): void {
  if (!Number.isFinite(COMPAT_PORT) || COMPAT_PORT <= 0) return;
  try {
    compatServer = createServer((req, res) => {
      let pathname = "/";
      try { pathname = new URL(req.url || "/", "http://localhost").pathname; } catch { pathname = "/"; }
      if (API_PREFIXES.some((p) => pathname.startsWith(p))) {
        proxyToBackend(req, res);
      } else {
        serveFrontend(req, res);
      }
    });
    compatServer.on("error", (err) => {
      console.error(`[nas-pansou] 兼容端口 ${COMPAT_PORT} 监听失败（不影响内嵌 API 使用）:`, err instanceof Error ? err.message : String(err));
    });
    compatServer.listen(COMPAT_PORT, "0.0.0.0", () => {
      console.log(`[nas-pansou] PanSou 兼容入口已就绪：0.0.0.0:${COMPAT_PORT}（API 反代 + 原网页静态托管）`);
    });
  } catch (err) {
    console.error("[nas-pansou] 启动兼容端口异常:", err instanceof Error ? err.message : String(err));
  }
}

export function startEmbeddedPanSou(): boolean {
  if (started) return enabled;
  started = true;
  if (process.env.PANSOU_EMBEDDED === "0") {
    console.log("[nas-pansou] PANSOU_EMBEDDED=0，使用外部 PanSou 地址");
    return false;
  }
  if (!existsSync(BIN_PATH)) {
    console.log(`[nas-pansou] 未发现内嵌二进制 ${BIN_PATH}，回落外部 PanSou 地址`);
    return false;
  }

  const dbPath = process.env.DATABASE_PATH || config.databasePath || "./data/radar.db";
  const dataDir = process.env.PANSOU_DATA_DIR || join(dirname(dbPath), "pansou");
  mkdirSync(join(dataDir, "cache"), { recursive: true });
  mkdirSync(join(dataDir, "logs"), { recursive: true });

  const childEnv = buildChildEnv(dataDir);
  enabled = true;

  const spawnChild = () => {
    if (stopping) return;
    try {
      const proc = spawn(BIN_PATH, [], { cwd: dataDir, env: childEnv, stdio: ["ignore", "pipe", "pipe"] });
      child = proc;
      let lastLogAt = 0;
      const onData = (prefix: string) => (buf: Buffer) => {
        // 简单限流：避免插件探测刷屏（最多每 200ms 打一批，总长截断 1500 字符）
        const now = Date.now();
        if (now - lastLogAt < 200) return;
        lastLogAt = now;
        const text = buf.toString("utf8").replace(/\s+/g, " ").trim().slice(0, 1500);
        if (text) console.log(`[pansou:${prefix}] ${text}`);
      };
      proc.stdout?.on("data", onData("out"));
      proc.stderr?.on("data", onData("err"));
      proc.on("error", (err) => {
        console.error("[nas-pansou] 子进程启动错误:", err.message);
      });
      proc.on("exit", (code, signal) => {
        if (child === proc) child = null;
        if (stopping) return;
        console.warn(`[nas-pansou] 子进程退出 code=${code} signal=${signal}，${restartDelayMs / 1000}s 后重启`);
        restartTimer = setTimeout(spawnChild, restartDelayMs);
        restartTimer.unref();
        restartDelayMs = Math.min(restartDelayMs * 2, 60_000);
      });
      console.log(`[nas-pansou] 内嵌 PanSou 已拉起 pid=${proc.pid} → ${getInternalPansouUrl()}（数据目录 ${dataDir}）`);
      // 启动后若 60 秒未退出，认为已稳定，重置退避
      setTimeout(() => { if (child === proc && proc.exitCode === null) restartDelayMs = 3000; }, 60_000).unref();
    } catch (err) {
      console.error("[nas-pansou] spawn 异常:", err instanceof Error ? err.message : String(err));
    }
  };

  spawnChild();
  startCompatServer();

  // 进程退出时确保回收子进程，避免孤儿占用端口
  process.on("exit", () => {
    stopping = true;
    if (restartTimer) clearTimeout(restartTimer);
    if (child && child.exitCode === null) {
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
    }
  });
  return true;
}
