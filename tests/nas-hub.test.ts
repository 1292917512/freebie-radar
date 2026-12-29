import assert from "node:assert/strict";
import { test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.NODE_ENV = "test";

const {
  parseKeywordList, parseCloudTypes, detectDriveKey, cleanExtractCode,
  publishedTimeMs, isWithinMaxAge, externalHitToRawItem, roundRobinInterleave,
  buildFallbackQueries,
} = await import("../src/server/nas/collector.ts");

const { parseDownloadUrls, buildMultipart, extractQbSidCookie, parseQbAddResponse } = await import("../src/server/nas/clients.ts");
const { publicNasSettings } = await import("../src/server/nas/settings.ts");
const { cleanSearchTitle, cleanMovieTitle } = await import("../src/web/src/components/nas/intent.ts");

test("parseKeywordList：去空白、跨大小写去重、支持逗号换行分隔、遵守上限", () => {
  assert.deepEqual(parseKeywordList(" 4K 电影 \n夸克软件,Python,python\n4K 电影"), ["4K 电影", "夸克软件", "Python"]);
  assert.deepEqual(parseKeywordList(["a", "b", "a"]), ["a", "b"]);
  assert.equal(parseKeywordList(["a", "b", "c"], 2).length, 2);
  assert.deepEqual(parseKeywordList(null), []);
});

test("parseCloudTypes：过滤未知类型并去重", () => {
  assert.deepEqual(parseCloudTypes(["quark", "unknown", "115", "quark"]), ["quark", "115"]);
  assert.ok(parseCloudTypes(undefined).includes("quark"));
});

test("detectDriveKey 按链接域名识别网盘类型", () => {
  assert.equal(detectDriveKey("https://pan.quark.cn/s/abc"), "quark");
  assert.equal(detectDriveKey("https://www.alipan.com/s/abc"), "aliyun");
  assert.equal(detectDriveKey("https://115.com/s/abc"), "115");
  assert.equal(detectDriveKey("https://pan.baidu.com/s/abc"), "baidu");
  assert.equal(detectDriveKey("magnet:?xt=urn:btih:abcdef"), "magnet");
  assert.equal(detectDriveKey("https://example.com/share/1", "夸克网盘"), "quark");
});

test("cleanExtractCode 过滤占位垃圾并抽取合法提取码", () => {
  assert.equal(cleanExtractCode("abcd"), "abcd");
  assert.equal(cleanExtractCode("提取码：ab12"), "ab12");
  assert.equal(cleanExtractCode("无"), null);
  assert.equal(cleanExtractCode("null"), null);
  assert.equal(cleanExtractCode("https://pan.quark.cn/s/xxx?pwd=abcd"), null);
  assert.equal(cleanExtractCode(""), null);
});

test("publishedTimeMs 忽略 0001 占位日期", () => {
  assert.equal(publishedTimeMs("0001-01-01T00:00:00Z"), 0);
  assert.ok(publishedTimeMs("2026-12-20T10:00:00Z") > 0);
  assert.equal(publishedTimeMs(""), 0);
});

test("isWithinMaxAge：无可靠时间保留，超期分享丢弃", () => {
  const now = Date.parse("2026-12-29T00:00:00Z");
  assert.equal(isWithinMaxAge("0001-01-01T00:00:00Z", 14, now), true);
  assert.equal(isWithinMaxAge("2026-12-25T00:00:00Z", 14, now), true);
  assert.equal(isWithinMaxAge("2026-11-01T00:00:00Z", 14, now), false);
});

test("externalHitToRawItem：落到 pan 分类 info 形态并带上提取码", () => {
  const item = externalHitToRawItem({
    title: "  某电影   4K ",
    url: "https://pan.quark.cn/s/xyz?pwd=abcd",
    summary: "夸克网盘",
    extractCode: "abcd",
    provider: "pansou",
    providerLabel: "PanSou",
    tags: ["plugin:foo"],
  }, "4K 电影");
  assert.equal(item.title, "某电影 4K");
  assert.equal(item.categoryHint, "pan");
  assert.equal(item.kindHint, "info");
  assert.match(item.content ?? "", /提取码：abcd/);
  assert.match(item.summary ?? "", /提取码 abcd/);
  assert.deepEqual(item.tags, ["夸克网盘"]);
  assert.ok(item.externalId && item.externalId.length === 24);
});

test("roundRobinInterleave 公平交错并尊重总上限", () => {
  assert.deepEqual(roundRobinInterleave([[1, 2, 3], [4, 5]], 10), [1, 4, 2, 5, 3]);
  assert.deepEqual(roundRobinInterleave([[1, 2, 3], [4, 5, 6]], 4), [1, 4, 2, 5]);
});

test("parseDownloadUrls：只放行 magnet 与 http(s)，去重并限 50 条", () => {
  assert.deepEqual(parseDownloadUrls("magnet:?xt=urn:btih:abc\nhttps://a.com/x.torrent\njavascript:alert(1)"), ["magnet:?xt=urn:btih:abc", "https://a.com/x.torrent"]);
  assert.throws(() => parseDownloadUrls(Array.from({ length: 51 }, (_, i) => `https://a.com/${i}.torrent`)));
});

test("buildMultipart：包含字段与正确结束边界", () => {
  const r = buildMultipart({ urls: "magnet:?xt=urn:btih:abc", paused: "true" }, "TESTBOUND");
  assert.equal(r.contentType, "multipart/form-data; boundary=TESTBOUND");
  assert.ok(r.body.includes('name="urls"\r\n\r\nmagnet:?xt=urn:btih:abc\r\n'));
  assert.ok(r.body.endsWith("--TESTBOUND--\r\n"));
});

test("publicNasSettings 不泄露任何密码或 Token 明文", () => {
  const pub = publicNasSettings({
    nasHost: "192.168.1.2", pansouUrl: "http://192.168.1.2:9880",
    qbUrl: "http://192.168.1.2:8899", qbUsername: "admin", qbPassword: "supersecret",
    mpUrl: "http://192.168.1.2:3004", mpToken: "mptoken123",
    openlistUrl: "http://192.168.1.2:52334", openlistToken: "oltok123",
  });
  const s = JSON.stringify(pub);
  assert.ok(!s.includes("supersecret") && !s.includes("mptoken123") && !s.includes("oltok123"));
  assert.equal(pub.hasQbPassword, true);
});

test("cleanSearchTitle / cleanMovieTitle 清洗标题噪音", () => {
  assert.equal(cleanSearchTitle("【夸克】某游戏 [本体] 中文版"), "某游戏 [本体] 中文版");
  assert.ok(cleanMovieTitle("葬送的芙莉莲（2023）第一季 全集").includes("葬送的芙莉莲"));
});

test("extractQbSidCookie 兼容 QBT_SID_8899 与经典 SID", () => {
  const h1 = new Headers(); h1.append("set-cookie", "QBT_SID_8899=token123; HttpOnly; path=/");
  assert.equal(extractQbSidCookie(h1), "QBT_SID_8899=token123");
  const h2 = new Headers(); h2.append("set-cookie", "SID=abc456; HttpOnly");
  assert.equal(extractQbSidCookie(h2), "SID=abc456");
  const h3 = new Headers(); h3.append("set-cookie", "other=zzz; Path=/");
  assert.equal(extractQbSidCookie(h3), undefined);
});

test("buildFallbackQueries 为带空格无结果词生成降级候选", () => {
  assert.deepEqual(buildFallbackQueries("Switch 游戏"), ["Switch游戏", "Switch"]);
  assert.deepEqual(buildFallbackQueries("三体"), []);
});

test("parseQbAddResponse 兼容 5.3 JSON 与经典 Ok. 文本", () => {
  assert.equal(parseQbAddResponse("Ok.", 1).ok, true);
  const r = parseQbAddResponse('{"added_torrent_ids":["abc"],"failure_count":0,"pending_count":0,"success_count":1}', 1);
  assert.equal(r.ok, true);
  assert.equal(parseQbAddResponse("Fails.", 1).ok, false);
});
