# vendor/pansou（内嵌 PanSou 构建物料目录）

此目录用于让资源雷达在单容器内一体运行 PanSou（可选）：

- `pansou`：PanSou 的静态链接 musl Linux amd64 可执行文件（**不进 git**，由 `scripts/prepare-pansou-vendor.sh` 从 `ghcr.io/fish2018/pansou-web` 镜像提取）。
- `frontend/dist/`：PanSou 原网页静态文件（**不进 git**，由同一脚本提取；用于 9880 兼容口托管原网页）。
- `pansou-default.env`：默认非敏感参数（插件、TG 频道列表等，**进 git**，可随容器构建复用）。

仓库在未放置二进制时也能正常 `docker build`：运行时 `pansou-embedded.ts` 检测不到 `/opt/pansou/pansou` 会自动回落到外部 `NAS_PANSOU_URL`。
