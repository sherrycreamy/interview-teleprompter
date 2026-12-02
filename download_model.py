#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""把 faster-whisper 模型下载到项目本地 models/ 目录，绕开 huggingface.co 直连超时。

国内网络常见问题：WhisperModel("small") 会去 huggingface.co 拉模型，
直连超时报 LocalEntryNotFoundError / ConnectTimeout。本脚本改走可直连的
镜像，支持断点续传与重试；下完 asr_server.py 会优先用本地目录，之后完全离线。

用法：
  python3 download_model.py                     # 默认 small（约 461MB，中文效果较好）
  python3 download_model.py --model tiny       # 约 75MB，下载快，中文略差
  python3 download_model.py --mirror https://hf-mirror.com
  python3 download_model.py --list             # 只看文件清单与大小，不下载
"""

import argparse
import os
import sys
import time
import urllib.error
import urllib.request

REPOS = {
    "tiny": "Systran/faster-whisper-tiny",
    "base": "Systran/faster-whisper-base",
    "small": "Systran/faster-whisper-small",
    "medium": "Systran/faster-whisper-medium",
    "large-v3": "Systran/faster-whisper-large-v3",
}
FILES = ["config.json", "model.bin", "tokenizer.json", "vocabulary.txt"]
OPTIONAL = ["preprocessor_config.json"]
DEFAULT_MIRROR = "https://hf-mirror.com"
ROOT = os.path.dirname(os.path.abspath(__file__))


def human(n):
    for unit in ("B", "KB", "MB", "GB"):
        if n < 1024:
            return "%.1f%s" % (n, unit)
        n /= 1024.0
    return "%.1fTB" % n


def remote_size(url, timeout=20):
    try:
        req = urllib.request.Request(url, method="HEAD")
        with urllib.request.urlopen(req, timeout=timeout) as r:
            v = r.headers.get("Content-Length")
            return int(v) if v else None
    except Exception:
        return None


def download(url, path, label, retries=5):
    """带 Range 断点续传的流式下载。"""
    target = remote_size(url)
    for attempt in range(1, retries + 1):
        have = os.path.getsize(path) if os.path.exists(path) else 0
        if target and have == target:
            print("  ✓ %-28s 已完整 %s" % (label, human(have)), flush=True)
            return True
        headers = {"User-Agent": "interview-teleprompter/1.0"}
        mode = "ab"
        if have:
            headers["Range"] = "bytes=%d-" % have
        else:
            mode = "wb"
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=60) as r:
                # 服务端忽略 Range 返回 200 时，必须从头覆盖写
                if r.status == 200:
                    mode, have = "wb", 0
                elif r.status != 206 and have:
                    mode, have = "wb", 0
                total = target or (int(r.headers.get("Content-Length") or 0) + have) or None
                done, last, t0 = have, 0, time.time()
                with open(path, mode) as f:
                    while True:
                        chunk = r.read(256 * 1024)
                        if not chunk:
                            break
                        f.write(chunk)
                        done += len(chunk)
                        if total and (done - last > total * 0.05 or done == total):
                            last = done
                            pct = done * 100.0 / total
                            spd = (done - have) / max(0.1, time.time() - t0) / 1024 / 1024
                            sys.stdout.write("\r  %-24s %5.1f%%  %s / %s  %.1f MB/s   " %
                                             (label, pct, human(done), human(total), spd))
                            sys.stdout.flush()
            size = os.path.getsize(path)
            if target and size != target:
                raise IOError("大小不符：%d != %d，将续传" % (size, target))
            print("\r  ✓ %-24s %s                              " % (label, human(size)), flush=True)
            return True
        except (urllib.error.URLError, urllib.error.HTTPError, IOError, OSError) as e:
            print("\n  ! 第 %d/%d 次失败：%s" % (attempt, retries, str(e)[:120]), flush=True)
            if attempt == retries:
                return False
            time.sleep(min(2 * attempt, 8))
    return False


def main():
    ap = argparse.ArgumentParser(description="下载 faster-whisper 模型到本地（走国内镜像）")
    ap.add_argument("--model", default="small", choices=sorted(REPOS), help="模型规格，默认 small")
    ap.add_argument("--mirror", default=os.environ.get("ITP_HF_MIRROR", DEFAULT_MIRROR))
    ap.add_argument("--list", action="store_true", help="只列出文件与大小")
    args = ap.parse_args()

    repo = REPOS[args.model]
    base = "%s/%s/resolve/main" % (args.mirror.rstrip("/"), repo)
    dest = os.path.join(ROOT, "models", "faster-whisper-" + args.model)
    if not args.list:
        os.makedirs(dest, exist_ok=True)

    print("模型: %s (%s)" % (args.model, repo))
    print("镜像: %s" % args.mirror)
    print("目录: %s\n" % dest)

    ok = True
    for name in FILES + OPTIONAL:
        url = "%s/%s" % (base, name)
        size = remote_size(url)
        if size is None:
            if name in OPTIONAL:
                continue
            print("  ✗ %-24s 取不到文件（跳过）" % name, flush=True)
            ok = False
            continue
        if args.list:
            print("  %-28s %s" % (name, human(size)))
            continue
        if not download(url, os.path.join(dest, name), name):
            ok = False

    if args.list:
        return 0
    print("")
    if ok:
        print("完成。现在直接运行：python3 asr_server.py")
        print("（服务会优先读 %s，不再联网）" % dest)
        return 0
    print("部分文件没下全。重新执行本命令会断点续传；也可换镜像：")
    print("  python3 download_model.py --mirror https://hf-mirror.com")
    return 1


if __name__ == "__main__":
    try:
        sys.exit(main())
    except KeyboardInterrupt:
        print("\n已中断，重新执行可断点续传。")
        sys.exit(130)
