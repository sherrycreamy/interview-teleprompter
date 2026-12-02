#!/usr/bin/env bash
# 面试实时提词器 · 一键启动
#   ./start.sh               仅启动页面。用浏览器自带识别，现场 / 麦克风够用，不需要 Python 依赖
#   ./start.sh --whisper     页面 + 离线 Whisper 服务。线上会议 / 标签页音频用这个
#   ./start.sh --asr-only    只启动离线 Whisper 服务（页面已在别处运行时用）
#   python3 download_model.py   连不上 Hugging Face 时，走镜像下载模型到 models/
set -e
cd "$(dirname "$0")"

PORT="${PORT:-8000}"
PIDS=()
ASR_OK=1
cleanup() {
  for p in "${PIDS[@]}"; do kill "$p" 2>/dev/null || true; done
}
trap cleanup EXIT INT TERM

if ! command -v python3 >/dev/null 2>&1; then
  echo "需要 Python 3，请先安装。"
  exit 1
fi

# 本机可能有多个 Python（系统 / Homebrew / 编辑器内置）。
# 优先复用已经装好 faster_whisper 的那个，避免重复安装或装完服务仍找不到依赖。
PY=python3
if ! "$PY" -c "import faster_whisper" 2>/dev/null; then
  for cand in /usr/local/bin/python3 /opt/homebrew/bin/python3 /usr/bin/python3; do
    if [[ -x "$cand" ]] && "$cand" -c "import faster_whisper" 2>/dev/null; then
      PY="$cand"
      echo "复用已装依赖的解释器：$PY"
      break
    fi
  done
fi

start_asr() {
  if ! "$PY" -c "import faster_whisper" 2>/dev/null; then
    echo "首次使用，正在安装离线识别依赖到 $PY（约 1–3 分钟）…"
    if ! "$PY" -m pip install -r requirements.txt; then
      echo ""
      echo "⚠ 依赖安装失败，离线识别服务未启动（页面不受影响，仍可正常使用）。"
      echo "  可手动重试：$PY -m pip install -r requirements.txt"
      echo "  若报 ctranslate2 找不到匹配的 wheel，改用 Python 3.11 / 3.12 再试。"
      return 1
    fi
  fi
  MODEL_DIR="models/faster-whisper-${ITP_MODEL:-small}"
  if [[ -f "$MODEL_DIR/model.bin" ]]; then
    echo "已检测到本地模型 $MODEL_DIR/，本次完全离线。"
  else
    echo "本地还没有模型。huggingface.co 国内常超时，推荐先跑："
    echo "  python3 download_model.py        # 走 hf-mirror 镜像下到 models/，可断点续传"
    echo "服务已默认走镜像，直接继续等自动下载也可以。"
  fi
  echo "正在启动离线识别服务 http://127.0.0.1:${ITP_PORT:-8787} …"
  echo "等终端出现「模型就绪，服务监听…」再回到页面点「重新检测」。"
  "$PY" asr_server.py &
  PIDS+=("$!")
  return 0
}

if [[ "$1" == "--asr-only" ]]; then
  start_asr || exit 1
  echo "服务已启动，按 Ctrl+C 结束。"
  wait
  exit 0
fi

if [[ "$1" == "--whisper" ]]; then start_asr || ASR_OK=0; fi

echo "正在启动提词器 http://127.0.0.1:$PORT …"
"$PY" -m http.server "$PORT" --bind 127.0.0.1 &
PIDS+=("$!")

sleep 1
URL="http://127.0.0.1:$PORT"
case "$(uname)" in
  Darwin) open "$URL" ;;
  Linux)  xdg-open "$URL" 2>/dev/null || true ;;
  *)      echo "请手动打开 $URL" ;;
esac

echo ""
echo "页面已打开：$URL"
echo "请用 Chrome / Edge 打开（Safari 不支持浏览器自带语音识别）；别用对话里的嵌入式预览面板。"
if [[ "$1" == "--whisper" ]]; then
  if [[ "$ASR_OK" == "1" ]]; then
    echo "离线服务已启动，等终端出现「模型就绪」后，在页面把「识别引擎」切到「本地 Whisper 服务」。"
  else
    echo "离线服务未启动；现场麦克风可直接在页面点「改用浏览器实时识别」，零配置。"
  fi
fi
echo "按 Ctrl+C 结束。"
wait
