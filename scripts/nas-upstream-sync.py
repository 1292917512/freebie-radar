#!/usr/bin/env python3
"""
freebie-radar fork 上游同步助手（在 Mac 本地运行，SSH 推码/部署由梦璃用受控 ssh 工具完成，不在脚本里存任何凭据）。

子命令：
  check   —— 查询 upstream (ZiChuanLan/freebie-radar) 最新正式 tag，与 UPSTREAM_VERSION 对比，输出 JSON。
  prepare —— 将指定 tag 合并到本地 sync/<tag> 分支（不破坏未合并失败的 main），跑 typecheck 与 NAS 单测，通过后合入 main、更新 UPSTREAM_VERSION、打包干净源码 tar.gz 供传 NAS 构建。
"""
import argparse, json, os, re, subprocess, sys, tarfile, tempfile
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
VER_FILE = REPO / "UPSTREAM_VERSION"
UPSTREAM_URL = "https://github.com/ZiChuanLan/freebie-radar.git"

def run(args, check=True, timeout=300):
    p = subprocess.run(args, cwd=str(REPO), capture_output=True, text=True, timeout=timeout)
    if check and p.returncode != 0:
        raise RuntimeError(f"命令失败 ({' '.join(args)}): {p.stderr.strip()[-600:] or p.stdout.strip()[-600:]}")
    return p.stdout.strip()

def current_version() -> str:
    return VER_FILE.read_text().strip() if VER_FILE.exists() else "unknown"

def remote_tags() -> list[str]:
    out = run(["git", "ls-remote", "--tags", "--refs", UPSTREAM_URL, "v*"], timeout=60)
    tags = []
    for line in out.splitlines():
        parts = line.split()
        if len(parts) == 2 and parts[1].startswith("refs/tags/v"):
            t = parts[1][len("refs/tags/"):]
            if re.fullmatch(r"v\d+\.\d+\.\d+", t):
                tags.append(t)
    def key(t):
        return tuple(int(x) for x in t[1:].split("."))
    return sorted(set(tags), key=key)

def cmd_check() -> None:
    tags = remote_tags()
    latest = tags[-1] if tags else "unknown"
    cur = current_version()
    print(json.dumps({"currentTag": cur, "latestTag": latest, "hasUpdate": latest != cur and latest != "unknown"}, ensure_ascii=False))

def cmd_prepare(tag: str) -> None:
    if not re.fullmatch(r"v\d+\.\d+\.\d+", tag):
        raise RuntimeError(f"tag 格式不合法: {tag}")
    dirty = run(["git", "status", "--porcelain"])
    if dirty:
        raise RuntimeError("本地仓库有未提交改动，请先提交或清理再执行上游同步")

    run(["git", "fetch", UPSTREAM_URL, f"refs/tags/{tag}:refs/tags/{tag}"], timeout=120)
    old_branch = run(["git", "rev-parse", "--abbrev-ref", "HEAD"]) or "main"
    sync_branch = f"sync/upstream-{tag}"
    # 若已存在同名临时分支则先删掉重建
    run(["git", "branch", "-D", sync_branch], check=False)
    run(["git", "checkout", "-b", sync_branch, "main"])

    merged = False
    try:
        run(["git", "merge", tag, "--no-edit", "-m", f"merge(upstream): sync {tag}"], timeout=120)
        run(["pnpm", "install", "--frozen-lockfile"], timeout=300)
        run(["pnpm", "typecheck"], timeout=300)
        run(["node", "--test", "tests/nas-hub.test.ts"], timeout=120)
        VER_FILE.write_text(tag + "\n")
        run(["git", "add", "UPSTREAM_VERSION"])
        run(["git", "commit", "-m", f"chore(nas-hub): mark upstream {tag} verified"], check=False)
        # 切回 main 做快进/合并
        run(["git", "checkout", "main"])
        run(["git", "merge", "--ff-only", sync_branch])
        run(["git", "branch", "-D", sync_branch], check=False)
        merged = True
    except Exception as e:
        # 冲突或测试失败一律回滚干净，main 不被污染
        run(["git", "merge", "--abort"], check=False)
        run(["git", "checkout", old_branch if old_branch != sync_branch else "main"], check=False)
        run(["git", "branch", "-D", sync_branch], check=False)
        raise RuntimeError(f"合并 {tag} 预检未通过（已自动还原，未触碰 main）：{e}")

    tarball = os.path.join(tempfile.gettempdir(), f"fr-src-{tag}.tar.gz")
    with open(tarball, "wb") as f:
        subprocess.run(["git", "archive", "--format=tar", "HEAD"], cwd=str(REPO), stdout=f, check=True)
    # 转成 tar.gz
    import gzip, shutil
    raw_tar = tarball + ".raw"
    os.replace(tarball, raw_tar)
    with open(raw_tar, "rb") as fi, gzip.open(tarball, "wb") as fo:
        shutil.copyfileobj(fi, fo)
    os.remove(raw_tar)

    print(json.dumps({"ok": True, "merged": merged, "tag": tag, "commit": run(["git", "rev-parse", "HEAD"]), "tarball": tarball}, ensure_ascii=False))

if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    sub.add_parser("check")
    p_prep = sub.add_parser("prepare")
    p_prep.add_argument("tag")
    args = ap.parse_args()
    try:
        if args.cmd == "check":
            cmd_check()
        elif args.cmd == "prepare":
            cmd_prepare(args.tag)
    except Exception as e:
        print(json.dumps({"ok": False, "error": str(e)}, ensure_ascii=False), file=sys.stderr)
        sys.exit(1)
