# NAS 中枢定制说明（Fork: 1292917512/freebie-radar）

本仓库是 [ZiChuanLan/freebie-radar](https://github.com/ZiChuanLan/freebie-radar) 的定制分支，用于整合家庭 NAS 上的资源服务，形成「发现 → 检索 → 获取/订阅」闭环，并持续跟踪上游版本更新。

## 新增能力（NAS 中枢）
侧栏一级导航新增 **「NAS 中枢」**（**内网自用免密**，无需输入 ADMIN_TOKEN；接口挂在 `/api/nas/*`，旧路径 `/api/admin/nas/*` 保留兼容），包含以下子页：
1. **服务总览**：PanSou / qBittorrent / MoviePilot / OpenList 实时健康与负载概览、qBittorrent 下载动态、NAS 常用服务快捷入口。
2. **网盘搜索**：直接内嵌调用 NAS 本地 PanSou（`/api/nas/pansou/search`，内网直连不走代理，单次返回最多 80 条 + 5 分钟缓存），支持按网盘类型筛选、提取码一键复制、磁力链接一键推送到 qBittorrent。
3. **订阅搜盘（PanSou 内容进主信息流）**：内置采集器 `kind = "nas-pansou"`（源 id `nas-pansou`），按订阅关键词定时调用 PanSou 搜盘 → 按网盘类型和分享时效过滤 → 多关键词公平交错 + URL 去重 → 走原项目 `ingest → enrich → GLM AI 二审 → 去重` 标准管线。源级固定 `fixedCategory="pan"`、`kindHint="info"`，入库后直接进入「网盘/网课」频道。支持在页面增删关键词、勾选盘型、设置间隔并「立即搜一轮」。
4. **影视订阅**：对接 MoviePilot `/api/v1/media/search` 搜索影视元数据，一键调用 `/api/v1/subscribe/` 订阅追剧（电视剧支持选季），下方展示当前订阅列表与「立即刷新订阅搜种」。
5. **BT 下载**：磁力 / 种子链接批量推送到 qBittorrent（`/api/v2/torrents/add`，multipart 表单），支持选择下载器分类、先暂停添加；实时展示下载进度与速度。
6. **NAS 文件**：通过 OpenList `/api/fs/list` 浏览挂载目录。

另外在资源流详情抽屉（`ItemView`）底部 CTA 上方新增「网盘搜一下」「影视订阅」按钮，点击带清洗后的标题直达 NAS 中枢对应功能。

## 代码组织（为低冲突跟随上游设计）
- **后端独立目录**：`src/server/nas/`（`settings.ts` / `clients.ts` / `collector.ts` / `routes.ts` / `pansou-embedded.ts`），不修改上游数据库 schema（配置存 `/data/nas-hub-settings.json`）。
- **前端独立目录**：`src/web/src/components/nas/`（`NasHubPanel.tsx` / `intent.ts`），懒加载打包。
- **对上游主文件仅有 6 处极小的挂钩**（搜索注释 `[nas-hub]` 即可全部定位）：
  - `src/server/collectors/index.ts`：注册 `nasCollectors` 与 `nasSeeds`
  - `src/server/routes/index.ts`：挂载 `registerNasRoutes(app)`（同时注册免密的 `/api/nas/*` 与兼容的 `/api/admin/nas/*`）；`src/server/routes/manifest.ts`：首行加 `/api/nas/` 的 `public` 放行规则
  - `src/web/src/lib/navigation.ts`：`TABS` 增加 `"nas"`
  - `src/web/src/hooks/useFeedController.ts`：`primaryTabs` / `tabs` 增加 `nas`
  - `src/web/src/components/lazyPanels.ts` + `PanelHost.tsx`：懒加载挂载面板
  - `src/web/src/components/ItemView.tsx`：详情抽屉加两枚联动小按钮

## 内嵌 PanSou（单容器一体化运行，推荐）
PanSou 的静态链接 Go 二进制与原网页前端可以直接打进雷达镜像，由雷达 Node 进程负责拉起、崩溃自动重启与退出回收，**无需在 NAS 上再单独跑一个 `pansou` 容器**：
- 准备二进制（不入 git）：`sudo ./scripts/prepare-pansou-vendor.sh`（从 `ghcr.io/fish2018/pansou-web` 镜像提取到 `vendor/pansou/`）。
- 构建镜像：`docker build -t freebie-radar:nas .`
- `docker-compose.yml` 端口映射增加 `- "9880:9880"`（保留旧 PanSou 网页/API/巡检入口兼容；设 `PANSOU_COMPAT_PORT=0` 可关闭）。
- 环境变量：
  - `PANSOU_EMBEDDED=1`（默认 1；二进制不存在时自动回落外部 `NAS_PANSOU_URL`）
  - `PANSOU_COMPAT_PORT=9880`（对外兼容端口，反代 `/api/*` 并托管 PanSou 原网页）
  - `PANSOU_INTERNAL_PORT=18888`（容器内部回环端口，仅本容器雷达访问，直连不绕代理）
- PanSou 子进程的缓存/日志落在 `/data/pansou/`（随雷达数据卷放在原生磁盘，不用 FUSE）；采集境外 TG 频道继承容器 `HTTP_PROXY/HTTPS_PROXY/NO_PROXY`。
- 若使用独立外部 PanSou，设 `PANSOU_EMBEDDED=0` 并把 `NAS_PANSOU_URL` 指到对应地址即可。

## 环境变量（写入部署目录 `.env`，切勿提交进 git）
```dotenv
NAS_PANSOU_URL=http://192.168.1.2:9880
NAS_QB_URL=http://192.168.1.2:8899
NAS_QB_USERNAME=admin
NAS_QB_PASSWORD=***
NAS_MP_URL=http://192.168.1.2:3004
NAS_MP_TOKEN=***
NAS_OPENLIST_URL=http://192.168.1.2:52334
NAS_OPENLIST_TOKEN=***
```
也支持在「NAS 中枢 → 服务连接设置」页面里由管理员修改（保存到 `/data/nas-hub-settings.json`，0600 权限，非空密码才覆盖）。

## 上游版本维护
- `UPSTREAM_VERSION` 文件记录当前已合并的上游 tag（初始 `v1.16.6`）。
- 拉取上游最新 tag 合并后，跑 `pnpm typecheck` 与 `node --test tests/nas-hub.test.ts`（以及上游相关单测），再构建镜像部署；部署脚本带冷备数据与自动回滚。
