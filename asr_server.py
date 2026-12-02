#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""本地语音转写服务（可选）：接收浏览器发来的音频分片，离线转写成中文。

启动：  python3 asr_server.py
依赖：  python3 -m pip install -r requirements.txt
配置：  ITP_MODEL=small  ITP_DEVICE=auto  ITP_COMPUTE=int8  ITP_PORT=8787
        ITP_DEVICE=auto：macOS 自动用 MPS（比 CPU 快 2x+），失败回退 CPU；可显式设 cpu
        ITP_BEAM=1（实时提速，1=贪心最快；要更准设 5）
        ITP_HOTWORDS="面试 项目 需求 …"（领域热词，只做用词偏置，不要写成句子）
        ITP_VAD=0（关闭 VAD，仅调试用）
        ITP_LLM_PROVIDER=ollama  ITP_LLM_BASE=http://127.0.0.1:11434
        ITP_LLM_MODEL=（可选；留空自动用本机已装的模型）  ITP_LLM_TIMEOUT=180
        （无高匹配时，本地大模型兜底生成答案；默认对接本机 Ollama，完全离线）

模型来源优先级：
  1) ITP_MODEL 指向的本地目录（绝对路径）
  2) 项目内 models/faster-whisper-<规格>/（跑 python3 download_model.py 下载）
  3) 在线拉取，默认走 https://hf-mirror.com（huggingface.co 国内常超时）

用 ITP_HF_ENDPOINT=official 可强制回官方源；也可直接设 HF_ENDPOINT。
下载一次到本地后完全离线，不再联网。
"""

import array
import json
import os
import re
import socket
import struct
import tempfile
import threading
import platform
import urllib.request
import urllib.error
import urllib.parse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

MODEL_SIZE = os.environ.get("ITP_MODEL", "small")


def _resolve_device():
    """返回推理设备。用户显式指定（ITP_DEVICE）时一律尊重；否则在 Apple Silicon /
    Intel Mac 上自动尝试 MPS（实测比 CPU 快 2x+），加载失败再回退 CPU。"""
    dev = os.environ.get("ITP_DEVICE")
    if dev and dev != "auto":
        return dev
    if platform.system() == "Darwin":
        return "mps"
    return "cpu"


DEVICE = _resolve_device()
# 精度默认值按设备区分：MPS 上 int8 反而比 float16 慢（实测 8s 音频 1.64s vs 1.94s
# 反过来，float16 明显更快），CPU 上则 int8 最快。需要时仍可用 ITP_COMPUTE 覆盖。
_default_compute = "float16" if DEVICE in ("mps", "cuda") else "int8"
COMPUTE = os.environ.get("ITP_COMPUTE") or _default_compute
PORT = int(os.environ.get("ITP_PORT", "8787"))
# 解码 beam：实时提词场景下更看重速度。默认 1（贪心）比默认的 5 快数倍，
# 对干净的面试单口语音质量损失很小；追求更高准确率可设 ITP_BEAM=5。
BEAM = int(os.environ.get("ITP_BEAM", "1"))
VAD_ON = os.environ.get("ITP_VAD", "1") not in ("0", "false", "no")
_HERE = os.path.dirname(os.path.abspath(__file__))

# 领域热词：只做「用词/发音偏置」。
# ⚠️ 这里绝对不能写成完整句子。Whisper 把 initial_prompt 当作「上一句台词」继续写，
# 曾经用的是「以下是一段普通话面试对话，内容是关于工作经历、项目和求职动机的问题。」，
# 结果音频一模糊，模型就顺着这句往下编，实时转写里反复冒出
#   「这些问题是关于工作经济的问题。」
# 换成不带句式的热词表后，同样的音频不再出现该类句子（见 tools/halluc_test.py）。
HOTWORDS = os.environ.get(
    "ITP_HOTWORDS",
    "面试 岗位 简历 项目 需求 复盘 指标 排期 上线 团队 客户 数据 方案 评审 预算 汇报 竞品",
)
# 仅供「回声检测」使用：历史上用过的提示语本体。旧版客户端/旧缓存仍可能带出这类句子。
_PROMPT_ECHO_SEED = "以下是一段普通话面试对话内容是关于工作经历项目和求职动机的问题"
# 「元叙述」形状：整句在说「这题是关于什么的问题」，而不是在向人提问
_ECHO_SHAPE = re.compile(
    r"^(这些|那些|这个|那个|本次|这次|以下|上面|上面这些|接下来的|下一个|下面的|刚才的)?"
    r"(面试的)?(问题|题目|内容|对话|问题内容)(都|也)?(是|主要是|都是)?(关于|有关于)"
)

# 本地大模型（兜底生成答案）配置。默认对接本机 Ollama，完全离线。
LLM_PROVIDER = os.environ.get("ITP_LLM_PROVIDER", "ollama")  # ollama | openai
LLM_BASE = os.environ.get("ITP_LLM_BASE", "http://127.0.0.1:11434")
LLM_MODEL = os.environ.get("ITP_LLM_MODEL", "")   # 留空 = 自动用本机已装的模型

# huggingface_hub 在 import 时读取 HF_ENDPOINT，必须在导入 faster_whisper 之前设置。
# huggingface.co 国内常 ConnectTimeout，默认改走可直连镜像。
_endpoint = os.environ.get("ITP_HF_ENDPOINT") or os.environ.get("HF_ENDPOINT")
if _endpoint is None:
    _endpoint = "https://hf-mirror.com"
if _endpoint.lower() in ("official", "none", "huggingface.co", "https://huggingface.co"):
    os.environ.pop("HF_ENDPOINT", None)
    _endpoint = "https://huggingface.co（官方）"
else:
    os.environ["HF_ENDPOINT"] = _endpoint

# 优先用本地模型：下载一次，之后完全离线
_local = os.path.join(_HERE, "models", "faster-whisper-" + MODEL_SIZE)
if os.path.isdir(MODEL_SIZE) and os.path.isfile(os.path.join(MODEL_SIZE, "model.bin")):
    MODEL_PATH = MODEL_SIZE
elif os.path.isdir(_local) and os.path.isfile(os.path.join(_local, "model.bin")):
    MODEL_PATH = _local
else:
    MODEL_PATH = MODEL_SIZE

print("正在加载语音模型: %s (device=%s, compute=%s, beam=%s)" % (MODEL_SIZE, DEVICE, COMPUTE, BEAM), flush=True)
if MODEL_PATH != MODEL_SIZE:
    print("使用本地模型目录：%s（不联网）" % MODEL_PATH, flush=True)
else:
    print("模型来源：%s" % _endpoint, flush=True)
    print("首次运行需下载约 461MB，请耐心等待…", flush=True)

# PyAV 19 移除了 av.open() 的 metadata_errors 参数，而 faster-whisper 1.2.x
# 的 decode_audio 仍在传它，转写会报
#   "open() got an unexpected keyword argument 'metadata_errors'"
# Python 3.14 上 pip 通常只能装到 av 19，所以做一层按需降级，新旧 PyAV 都能跑。
try:
    import av as _av
    _orig_av_open = _av.open

    def _av_open_compat(*args, **kwargs):
        try:
            return _orig_av_open(*args, **kwargs)
        except TypeError as _e:
            if "metadata_errors" in str(_e) and "metadata_errors" in kwargs:
                kwargs.pop("metadata_errors", None)
                return _orig_av_open(*args, **kwargs)
            raise

    _av.open = _av_open_compat
except ImportError:
    pass

try:
    from faster_whisper import WhisperModel
except ImportError:
    raise SystemExit("缺少依赖，请先执行: python3 -m pip install -r requirements.txt")

try:
    MODEL = WhisperModel(MODEL_PATH, device=DEVICE, compute_type=COMPUTE)
except Exception as exc:
    msg = str(exc)
    net = any(k in msg for k in (
        "ConnectTimeout", "LocalEntryNotFound", "Connection", "timed out",
        "Hub", "ProxyError", "MaxRetry", "EntryNotFound", "SSLError",
    ))
    if net:
        raise SystemExit(
            "\n模型下载失败：连不上 Hugging Face。按顺序试：\n"
            "  ① python3 download_model.py            走国内镜像下载到 models/（可断点续传）\n"
            "  ② ITP_HF_ENDPOINT=https://hf-mirror.com python3 asr_server.py\n"
            "  ③ 手动下载后：ITP_MODEL=/绝对路径/模型目录 python3 asr_server.py\n"
            "  ④ 想先跑通：python3 download_model.py --model tiny  然后 ITP_MODEL=tiny python3 asr_server.py\n"
            "原始错误：" + msg[:400]
        )
    # 自动选的 MPS 若当前环境不可用，回退 CPU（仍能跑，只是慢一些）
    if DEVICE == "mps":
        print("MPS 后端不可用，回退 CPU（速度会慢一些，但功能正常）…", flush=True)
        DEVICE = "cpu"
        # float16 在 CPU 上跑不动，必须一起切回 int8
        if not os.environ.get("ITP_COMPUTE"):
            COMPUTE = "int8"
        MODEL = WhisperModel(MODEL_PATH, device=DEVICE, compute_type=COMPUTE)
    else:
        raise

LOCK = threading.Lock()
print("模型就绪，服务监听 http://127.0.0.1:%d" % PORT, flush=True)
print("幻觉防护：静音硬门 → 热词提示(无句式) → 分段置信度 → 台词黑名单 → 提示词回声 → 复读", flush=True)


def suffix_for(content_type: str) -> str:
    ct = (content_type or "").lower()
    if "mp4" in ct or "m4a" in ct or "aac" in ct:
        return ".m4a"
    if "ogg" in ct:
        return ".ogg"
    if "wav" in ct:
        return ".wav"
    return ".webm"


# 浏览器 MediaRecorder 的 WebM 只有第一片带 EBML 容器头，后续分片是裸 Cluster，
# 单独解码会抛 Invalid data found。新版页面改发自带 RIFF 头的 WAV 分片；
# 这里仍做兜底：损坏片当作「静音」跳过，返回 200 而不是 500 刷屏。
_DECODE_HINTS = (
    "Invalid data found", "InvalidDataError", "EBML", "Unknown input format",
    "moov atom not found", "could not find codec parameters", "Invalid argument",
)
_warned_decode = False


def clean_error(exc: BaseException) -> str:
    msg = "%s: %s" % (type(exc).__name__, exc)
    # 错误信息里的 /var/folders/.../tmpXXXX.webm 对用户没有意义，反而看着吓人
    msg = re.sub(r"/[\w.\-/]*?tmp[\w.\-]*", "<临时音频文件>", msg)
    return msg[:220]


# Whisper 在静音 / 低质量音频上会稳定「脑补」某些固定台词。这些台词几乎全部来自
# 训练数据里的视频/播客字幕，正常面试对话里不可能出现，一旦命中即整段丢弃，
# 回空文本，而不是把鬼话当问题送去匹配。
#
# 实测到的两类（2026-11-11 用户反馈）：
#   ①「请在下方留言评论」—— 视频片尾口播家族
#   ②「这些问题是关于工作经济的问题」—— 顺着 initial_prompt 续写的家族（见 HOTWORDS 注释）
_STRONG_HALLUC = (
    # ① 视频片尾 / UP 主口播家族
    "请不吝点赞", "不吝点赞", "明镜与点点", "点点栏目", "打赏支持",
    "点赞订阅转发", "订阅我们的频道", "请点赞订阅", "别忘了订阅",
    "请在下方留言", "下方留言评论", "留言评论", "评论区留言", "评论区见",
    "一键三连", "记得点赞", "记得订阅", "关注不迷路", "感谢观看", "感谢收看",
    "感谢收听", "下期再见", "下期视频", "我们下期", "订阅转发打赏",
    # ② 字幕/声明类模板
    "字幕由", "字幕提供", "未经作者授权", "免责声明", "仅供学习交流",
)
# 注意：「这些问题是关于…的问题」这一族不放进上面的硬子串表，而交给 looks_like_prompt_echo。
# 因为「这些问题是关于你的项目的吗」是真人提问，硬子串会误伤；形状规则才分得清有没有「你」。


def looks_like_hallucination(text: str) -> bool:
    if not text:
        return False
    # 去掉所有标点/空白（含「、」「，」「。」等），只留中文/字母/数字再做特征匹配，
    # 这样「请不吝点赞、订阅、转发…」这种带顿号的变体也能命中。
    t = re.sub(r"[^\u4e00-\u9fa5a-zA-Z0-9]", "", text)
    return any(k in t for k in _STRONG_HALLUC)


def looks_like_prompt_echo(text: str) -> bool:
    """模型在续写提示词：把「关于…的问题」这类提示骨架当成台词往下写。

    这是「这些问题是关于工作经济的问题」的判别式。两种证据任一成立即判回声：
      ① 形状：整句就是「（这些/接下来的）问题…是关于…的问题」这种元叙述，
         且不含第二人称 —— 真正问人的句子一定带「你/您/咱们」；
      ② 骨架：二元组过半落在旧提示语里，且有 4 字以上连续重合。
    话题词被模型换掉（工作经历 → 工作经济）也照样能抓到，因为它看的是骨架不是词。
    """
    if not text:
        return False
    t = re.sub(r"[^\u4e00-\u9fa5a-zA-Z0-9]", "", text)
    if len(t) < 6:
        return False
    if not any(p in t for p in ("你", "您", "咱")):
        if _ECHO_SHAPE.match(t):
            return True
    seed = _PROMPT_ECHO_SEED
    grams = {t[i:i + 2] for i in range(len(t) - 1)}
    if not grams:
        return False
    hit = sum(1 for g in grams if g in seed)
    if hit / len(grams) < 0.5:
        return False
    # 还要有一段连续重合，排除「只是都在聊工作/问题」的巧合
    for n in range(min(6, len(t)), 3, -1):
        for i in range(len(t) - n + 1):
            if t[i:i + n] in seed:
                return True
    return False


def looks_like_loop(text: str) -> bool:
    """Whisper 的「复读」幻觉：同一小段被反复吐出来（如「请留意,请留意,请留意…」）。
    这类文本一定是幻觉（模型在静音/底噪上打转），必须整段丢弃。"""
    raw = text or ""
    # 标点堆叠：长静音/极短音频上模型会一直吐逗号句号（"你之前在那个，，，，…"）
    if re.search(r"(.)\1{3,}", raw):
        return True
    punct = len(re.findall(r"[\s，。！？、,.!?;:：…·]", raw))
    if len(raw) >= 6 and punct / len(raw) > 0.45:
        return True
    t = re.sub(r"[\s，。！？、,.!?;:：]", "", raw)
    if not t:
        return True
    if len(t) < 8:
        return False
    # 连续重复：同一 2~8 字片段整段重复
    for n in range(2, 9):
        if len(t) < n * 4:
            continue
        unit = t[:n]
        if all(t[i:i + n] == unit for i in range(0, len(t) - n + 1, n)):
            return True
    # 局部连续重复：任一 2~8 字片段连着出现 3 次（「请留意请留意请留意」）。
    # 3 次已远超真人说话的重复上限（口吃最多两次），而 Whisper 打转时就是三次起。
    for n in range(2, 9):
        if len(t) < n * 3:
            continue
        for i in range(len(t) - n * 3 + 1):
            u = t[i:i + n]
            if t[i + n:i + 2 * n] == u and t[i + 2 * n:i + 3 * n] == u:
                return True
    # 高频重复：任一 3 字片段出现 6 次以上
    if len(t) >= 12:
        seen = {}
        for i in range(len(t) - 2):
            g = t[i:i + 3]
            seen[g] = seen.get(g, 0) + 1
            if seen[g] >= 6:
                return True
    return False


# ---------------- 本地大模型代理（兜底生成答案） ----------------
# 默认对接本机 Ollama，完全离线。也可配 OpenAI 兼容接口（会走网络，请谨慎）。
# 前端把「问题 + 候选人准备过的主题清单」发过来，本机模型产出一段结构化回答。
#
# 用户最容易踩的两个坑，都在这里兜住：
#   ① 设置里写的模型名和本机装的不是一个（默认 qwen2.5:3b，实际装的是 qwen3.5:4b）
#      → Ollama 直接回 404 "model not found"。现在会自动挑一个本机真有的模型，并告知换了。
#   ② base 里多写了 /api 或 /v1 → 拼成 /api/api/chat，同样 404。现在会先归一化。


class LLMError(Exception):
    """带上游状态码与响应体，方便把「404 Not Found」翻译成人能看懂的下一步。"""

    def __init__(self, message, status=0, body=""):
        super().__init__(message)
        self.status = status
        self.body = body or ""


def _norm_base(provider: str, base: str) -> str:
    """容忍 base 里多写的后缀：http://host:11434/api、…/v1/ 都是常见笔误。"""
    b = (base or LLM_BASE).strip().rstrip("/")
    provider = (provider or "ollama").lower()
    if provider != "openai":
        for tail in ("/api", "/v1"):
            if b.endswith(tail):
                b = b[: -len(tail)]
    return b


def _get_json(url: str, timeout: int = 5):
    req = urllib.request.Request(url, method="GET")
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def _post_json(url: str, payload: dict, timeout: int = 180):
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            return json.loads(resp.read().decode("utf-8"))
    except urllib.error.HTTPError as exc:
        # urllib 只给 "HTTP Error 404: Not Found"，真正的原因（哪个模型不存在）在响应体里
        try:
            body = exc.read().decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            body = ""
        raise LLMError("HTTP %d" % exc.code, exc.code, body) from exc
    except urllib.error.URLError as exc:
        reason = getattr(exc, "reason", exc)
        if isinstance(reason, (TimeoutError, socket.timeout)) or "timed out" in str(reason).lower():
            raise LLMError("timeout", 0, "等了 %d 秒仍未返回" % timeout) from exc
        raise LLMError("无法连接 %s（%s）" % (url, reason)) from exc
    except (TimeoutError, socket.timeout) as exc:
        raise LLMError("timeout", 0, "等了 %d 秒仍未返回" % timeout) from exc


def list_models(provider: str, base: str):
    """本机可用的模型列表：[{name, remote, params}]。拿不到就返回 []。"""
    provider = (provider or "ollama").lower()
    try:
        if provider == "openai":
            data = _get_json(_norm_base(provider, base) + "/v1/models")
            return [{"name": m.get("id", ""), "remote": False, "params": ""}
                    for m in (data.get("data") or []) if m.get("id")]
        data = _get_json(_norm_base(provider, base) + "/api/tags")
    except Exception:  # noqa: BLE001
        return []
    out = []
    for m in data.get("models") or []:
        name = m.get("name") or m.get("model") or ""
        if not name:
            continue
        det = m.get("details") or {}
        out.append({
            "name": name,
            # 云端模型（ollama.com 托管）要联网，和「完全离线」的承诺冲突，自动选型时避开
            "remote": bool(m.get("remote_host")),
            "params": det.get("parameter_size") or "",
        })
    return out


def resolve_model(provider: str, base: str, want: str):
    """挑一个本机真能用的模型名。返回 (model, models, note)。

    note 非空表示「设置里的模型不是这个、我帮你换了」，前端会把它显示出来，
    免得用户以为自己配置的模型在跑。
    """
    models = list_models(provider, base)
    if not models:
        return (want or "").strip(), [], ""
    names = [m["name"] for m in models]
    want = (want or "").strip()
    if want:
        if want in names:
            return want, models, ""
        stem = want.split(":")[0]
        for m in models:
            if m["name"].split(":")[0] == stem:          # qwen2.5:3b → 本机的 qwen2.5:7b
                return m["name"], models, "设置里的「%s」本机没有，已自动改用「%s」" % (want, m["name"])
    for m in models:                                     # 优先本地模型（离线）
        if not m["remote"]:
            note = ("设置里的「%s」本机没有，已自动改用「%s」" % (want, m["name"])) if want else ""
            return m["name"], models, note
    return models[0]["name"], models, "本机只有云端模型「%s」，生成会联网" % models[0]["name"]


_THINK_BLOCK = re.compile(r"<think\b[^>]*>.*?</think\s*>", re.S | re.I)


def strip_thinking(text: str) -> str:
    """推理模型（deepseek-r1 / qwen3 等）会把思考过程写进 content，答题卡里不该出现。"""
    t = _THINK_BLOCK.sub("", text or "")
    t = re.sub(r"</?think\b[^>]*>", "", t, flags=re.I)
    return t.strip()


def call_llm(prompt: str, system: str, provider: str, base: str, model: str) -> str:
    messages = []
    if system:
        messages.append({"role": "system", "content": system})
    messages.append({"role": "user", "content": prompt})
    provider = (provider or "ollama").lower()
    base = _norm_base(provider, base)
    timeout = int(os.environ.get("ITP_LLM_TIMEOUT", "180"))
    if provider == "openai":
        url = base + "/v1/chat/completions"
        body = {"model": model, "messages": messages, "stream": False, "temperature": 0.3}
        data = _post_json(url, body, timeout)
        return strip_thinking(data["choices"][0]["message"]["content"])
    # 默认 ollama
    url = base + "/api/chat"
    body = {
        "model": model, "messages": messages, "stream": False,
        # 生成完让模型留在内存里：面试现场连着问十几题，别每题都重新加载
        "keep_alive": os.environ.get("ITP_LLM_KEEP_ALIVE", "30m"),
        "options": {"temperature": 0.3},
    }
    # 推理模型（qwen3 / deepseek-r1 等）默认会先写一大段思考再给答案。
    # 实测 qwen3.5:4b 同一道题：思考模式 138.9s，关掉思考 6.3s —— 提词器等不起，
    # 而且它要的只是 150 字要点。旧版 Ollama 不认 think 参数会报错，那时再原样重试。
    try:
        data = _post_json(url, dict(body, think=False), timeout)
    except LLMError as exc:
        low = (exc.body or "").lower() + " " + str(exc).lower()
        if getattr(exc, "status", 0) in (400, 422, 500) and "think" in low:
            data = _post_json(url, body, timeout)
        else:
            raise
    msg = data.get("message", {}) or {}
    return strip_thinking(msg.get("content") or "")


def visible_part(acc: str) -> str:
    """流式输出时，从「累积到的全文」里算出「此刻该显示的前缀」。

    和 strip_thinking 的区别：思考块可能只收到一半（`<think` 已到、`>` 还没到），
    这时要把开标签之后的内容整段扣住，绝不能漏到答题卡上。
    每次都用「累积全文重算」而不是「增量过滤」，这样天然幂等：同一个 acc 必然算出同一个前缀。
    """
    t = _THINK_BLOCK.sub("", acc or "")
    low = t.lower()
    i = low.find("<think")
    if i >= 0:
        t = t[:i]                       # 未闭合的思考块：后面全是思考内容，先不发
    t = re.sub(r"</?think\b[^>]*>", "", t, flags=re.I)
    return t


def call_llm_stream(prompt: str, system: str, provider: str, base: str, model: str):
    """流式版本：边生成边 yield 文本增量。异常在迭代过程中抛出，由调用方转成提示。"""
    messages = []
    if system:
        messages.append({"role": "system", "content": system})
    messages.append({"role": "user", "content": prompt})
    provider = (provider or "ollama").lower()
    base = _norm_base(provider, base)
    timeout = int(os.environ.get("ITP_LLM_TIMEOUT", "180"))

    if provider == "openai":
        url = base + "/v1/chat/completions"
        body = {"model": model, "messages": messages, "stream": True, "temperature": 0.3}
        for delta in _iter_openai_stream(url, body, timeout):
            yield delta
        return

    url = base + "/api/chat"
    base_body = {
        "model": model, "messages": messages, "stream": True,
        "keep_alive": os.environ.get("ITP_LLM_KEEP_ALIVE", "30m"),
        "options": {"temperature": 0.3},
    }
    # 同 call_llm：先关思考，旧版 Ollama 不认这个字段时再原样重试
    try:
        for delta in _iter_ollama_stream(url, dict(base_body, think=False), timeout):
            yield delta
    except LLMError as exc:
        low = (exc.body or "").lower() + " " + str(exc).lower()
        if getattr(exc, "status", 0) in (400, 422, 500) and "think" in low:
            for delta in _iter_ollama_stream(url, base_body, timeout):
                yield delta
        else:
            raise


def _open_stream(url: str, payload: dict, timeout: int):
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json", "Accept": "text/event-stream"},
        method="POST",
    )
    try:
        return urllib.request.urlopen(req, timeout=timeout)
    except urllib.error.HTTPError as exc:
        try:
            body = exc.read().decode("utf-8", "replace")
        except Exception:  # noqa: BLE001
            body = ""
        raise LLMError("HTTP %d" % exc.code, exc.code, body) from exc
    except urllib.error.URLError as exc:
        raise LLMError("无法连接 %s（%s）" % (url, exc.reason)) from exc


def _iter_ollama_stream(url: str, payload: dict, timeout: int):
    """Ollama 的流是 NDJSON：每行一个完整 JSON，含 message.content 增量。"""
    resp = _open_stream(url, payload, timeout)
    acc = ""
    sent = 0
    with resp:
        for raw in resp:
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except Exception:  # noqa: BLE001
                continue
            if obj.get("error"):
                raise LLMError("ollama error", 0, str(obj["error"]))
            piece = (obj.get("message") or {}).get("content") or ""
            if not piece:
                if obj.get("done"):
                    break
                continue
            acc += piece
            vis = visible_part(acc)
            if len(vis) > sent:
                yield vis[sent:]
                sent = len(vis)
            if obj.get("done"):
                break


def _iter_openai_stream(url: str, payload: dict, timeout: int):
    """OpenAI 兼容接口的流是 SSE：`data: {...}` 行，结束标记 `data: [DONE]`。"""
    resp = _open_stream(url, payload, timeout)
    acc = ""
    sent = 0
    with resp:
        for raw in resp:
            line = raw.decode("utf-8", "replace").strip()
            if not line or not line.startswith("data:"):
                continue
            chunk = line[5:].strip()
            if chunk == "[DONE]":
                break
            try:
                obj = json.loads(chunk)
            except Exception:  # noqa: BLE001
                continue
            if obj.get("error"):
                raise LLMError("upstream error", 0, str(obj["error"]))
            choices = obj.get("choices") or []
            piece = ((choices[0].get("delta") or {}).get("content") if choices else "") or ""
            if not piece:
                continue
            acc += piece
            vis = visible_part(acc)
            if len(vis) > sent:
                yield vis[sent:]
                sent = len(vis)


def describe_llm_error(exc: BaseException, provider: str, base: str, model: str, models) -> str:
    """把上游的 404 / 连接失败 / 超时翻成「下一步该做什么」。"""
    base = _norm_base(provider, base)
    names = [m["name"] for m in models if m.get("name")]
    status = getattr(exc, "status", 0)
    body = (getattr(exc, "body", "") or "")
    low = (str(exc) + " " + body).lower()
    if str(exc) == "timeout" or "timed out" in low:
        hint = ("模型「%s」超时没返回。首次调用要把模型读进内存，4B 约 20–60 秒；"
                "推理模型（qwen3 / deepseek-r1）思考很久时也会超时，可换更小的模型" % model)
        others = [n for n in names if n != model]
        if others:
            hint += "，例如 " + others[0]
        return hint + "。"
    if status == 404 or "not found" in low or "no such model" in low:
        if names:
            return ("模型「%s」不存在。本机已安装：%s。把设置里的模型名改成其中之一；"
                    "或用命令 ollama pull %s 拉取。" % (model, "、".join(names), model))
        return ("模型「%s」不存在，本机还没有任何模型。先执行 ollama pull qwen3.5:4b，"
                "再回来点「检测本地大模型」。" % model)
    if any(k in low for k in ("connection refused", "connect", "refused", "无法连接", "10061")):
        return ("连不上 %s。Ollama 没有在运行——打开 Ollama 应用，或在终端执行 ollama serve，"
                "看到监听 11434 后再试。" % base)
    detail = (body or str(exc)).strip().replace("\n", " ")[:160]
    return "本地大模型返回错误：%s" % detail


def llm_reachable(provider: str, base: str) -> bool:
    provider = (provider or "ollama").lower()
    try:
        if provider == "openai":
            _get_json(_norm_base(provider, base) + "/v1/models", timeout=4)
        else:
            _get_json(_norm_base(provider, base) + "/api/tags", timeout=4)
        return True
    except Exception:  # noqa: BLE001
        return False


# ---------------- 静音硬门（第 0 层）----------------
# 幻觉只在「没有语音」或「语音糊到听不懂」时发生。因此最彻底的做法不是事后过滤，
# 而是让这种音频根本不进模型：解出 PCM 先量一下有多响，安静到不可能有人说话就直接
# 返回空。这一层不依赖模型行为，是「不会再复现」的地基。
_SILENT_PEAK = 0.008        # 峰值 ≈ -42dBFS：连远场人声都到不了这么低
_SILENT_RMS = 0.0016        # 均方根
_SILENT_RATIO = 0.04        # |x| > 0.01 的采样占比（真实语音通常 > 0.2）


def wav_stats(data: bytes):
    """解析 16-bit 单声道 WAV，返回 (peak, rms, loud_ratio)；不是这种格式就返回 None。

    客户端发的是 floatToWav() 打包的 WAV（mono / 16bit / RIFF），这里只做只读解析，
    解析不出来（比如旧版页面的 WebM 片）就跳过硬门，交给模型的 VAD。
    """
    if len(data) < 44 or data[:4] != b"RIFF" or data[8:12] != b"WAVE":
        return None
    pos, channels, bits, body = 12, 1, 16, None
    while pos + 8 <= len(data):
        cid = data[pos:pos + 4]
        size = struct.unpack("<I", data[pos + 4:pos + 8])[0]
        chunk = data[pos + 8:pos + 8 + size]
        if cid == b"fmt " and len(chunk) >= 16:
            fmt, channels, _rate = struct.unpack("<HHI", chunk[:8])
            bits = struct.unpack("<H", chunk[14:16])[0]
            if fmt != 1 or channels != 1 or bits != 16:
                return None            # 只处理最简 PCM，其他格式不猜
        elif cid == b"data":
            body = chunk
            break
        pos += 8 + size + (size & 1)
    if body is None or len(body) < 320:
        return None
    pcm = array.array("h")
    pcm.frombytes(body[:len(body) // 2 * 2])
    if not pcm:
        return None
    peak, total, loud = 0.0, 0.0, 0
    for v in pcm:
        a = abs(v) / 32768.0
        if a > peak:
            peak = a
        total += a * a
        if a > 0.01:
            loud += 1
    return peak, (total / len(pcm)) ** 0.5, loud / len(pcm)


def is_silent_audio(stats) -> bool:
    if not stats:
        return False
    peak, rms, ratio = stats
    return peak < _SILENT_PEAK or rms < _SILENT_RMS or ratio < _SILENT_RATIO


def segment_trustworthy(seg) -> bool:
    """看 Whisper 自己给的置信度标记，丢掉「其实没语音」的分段。

    no_speech_prob 是模型对「这段有没有人说话」的判断概率：幻觉段实测在 0.73~0.89，
    真实语音通常 < 0.3。compression_ratio 超过 2.4 是 Whisper 自带的复读判据。
    """
    nsp = getattr(seg, "no_speech_prob", 0.0) or 0.0
    lp = getattr(seg, "avg_logprob", 0.0) or 0.0
    cr = getattr(seg, "compression_ratio", 1.0) or 1.0
    if cr >= 2.4:
        return False
    if nsp >= 0.75:
        return False
    if nsp >= 0.6 and lp <= -0.6:
        return False
    return True


_NOTICE_SILENT = "音频几乎无语音（静音/底噪），已跳过，未计入转写。"


def transcribe(data: bytes, content_type: str, prev_text: str = ""):
    """返回 (文本, 提示)。无法解码的分片按静音处理，不打断连续收音。

    prev_text：流式听写时传入「前文已确认的文本」。它作为 initial_prompt 的上下文
    提示，帮助模型接住跨窗口的句子（专有名词、语序），不会把前文重复输出。
    注意：只有真实前文才配当提示词；静态的「介绍一下这是段什么对话」绝不能放进去。
    """
    path = None
    try:
        # 第 0 层：静音硬门 —— 不值得送的音频不送，从源头断掉幻觉
        if is_silent_audio(wav_stats(data)):
            return "", _NOTICE_SILENT
        with tempfile.NamedTemporaryFile(suffix=suffix_for(content_type), delete=False) as f:
            f.write(data)
            path = f.name
        prev_text = (prev_text or "").strip()
        # 有真实前文才用 initial_prompt；否则只给热词表（无句式，模型续不出句子）
        kwargs = dict(
            language="zh",
            beam_size=BEAM,
            best_of=BEAM,
            temperature=0.0,
            vad_filter=VAD_ON,
            # 模型自己判「无语音」的门槛（默认 0.6 更严）；真正的过滤在 segment_trustworthy
            no_speech_threshold=0.7,
            log_prob_threshold=-1.0,
            condition_on_previous_text=False,
        )
        if prev_text:
            kwargs["initial_prompt"] = prev_text[-60:]
        elif HOTWORDS:
            kwargs["hotwords"] = HOTWORDS
        # 分片之间互相独立，禁止沿用上一片文本，避免串句和幻觉
        segments, info = MODEL.transcribe(path, **kwargs)
        parts, dropped = [], 0
        for seg in segments:                 # 第 1 层：分段置信度过滤
            if not segment_trustworthy(seg):
                dropped += 1
                continue
            parts.append(seg.text)
        text = "".join(parts).strip()
        if not text:
            return "", (_NOTICE_SILENT if dropped else "")
        if looks_like_hallucination(text):   # 第 2 层：台词黑名单
            return "", "已滤除一段疑似静音幻觉（Whisper 在静音/噪声段会脑补片尾口播类台词），未计入转写。"
        if looks_like_prompt_echo(text):     # 第 3 层：提示词回声
            return "", "已滤除一段疑似提示词回声（模型把提示语当成台词续写），未计入转写。"
        if looks_like_loop(text):            # 第 4 层：复读
            return "", "已滤除一段疑似复读幻觉（同一小段被反复输出），未计入转写。"
        return text, ""
    except Exception as exc:  # noqa: BLE001
        msg = "%s %s" % (type(exc).__name__, exc)
        if any(h.lower() in msg.lower() for h in _DECODE_HINTS):
            return "", "音频分片无法解码（已按静音跳过）。通常是收到了不完整的 WebM 分片；请把页面刷新到最新版，现在浏览器会发送 WAV 分片。"
        raise
    finally:
        if path and os.path.exists(path):
            try:
                os.remove(path)
            except OSError:
                pass


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def _send(self, code, payload, content_type="application/json; charset=utf-8"):
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8") if not isinstance(payload, bytes) else payload
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self._send(200, {})

    # 流式输出用 chunked：长度未知，不能靠 Content-Length；
    # 用 Connection: close 收尾虽然也行，但会逼客户端每次重连，还容易被中间层攒住。
    def _start_stream(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream; charset=utf-8")
        self.send_header("Cache-Control", "no-cache, no-transform")
        self.send_header("X-Accel-Buffering", "no")
        self.send_header("Transfer-Encoding", "chunked")
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, OPTIONS")
        self.send_header("Access-Control-Allow-Headers", "Content-Type")
        self.end_headers()

    def _chunk(self, obj):
        data = ("data: " + json.dumps(obj, ensure_ascii=False) + "\n\n").encode("utf-8")
        self.wfile.write(("%x\r\n" % len(data)).encode("ascii") + data + b"\r\n")
        self.wfile.flush()

    def _end_stream(self):
        self.wfile.write(b"0\r\n\r\n")
        self.wfile.flush()

    def _handle_generate(self):
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 64 * 1024:
            self._send(400, {"error": "empty or oversized request"})
            return
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
        except Exception:
            self._send(400, {"error": "invalid json"})
            return
        provider = data.get("provider") or LLM_PROVIDER
        base = data.get("base") or LLM_BASE
        # 传空串 = 用户 deliberately 留空（自动选本机模型）；字段缺失才回落到环境默认值
        want = data.get("model")
        if want is None:
            want = LLM_MODEL
        want = (want or "").strip()
        prompt = (data.get("prompt") or "").strip()
        system = (data.get("system") or "").strip()
        if not prompt:
            self._send(400, {"error": "empty prompt"})
            return
        # 先把「设置里写的模型名」换成「本机真有的模型名」，避免 Ollama 直接 404
        model, models, note = resolve_model(provider, base, want)
        if data.get("stream"):
            self._handle_generate_stream(prompt, system, provider, base, model, models, note)
            return
        try:
            text = call_llm(prompt, system, provider, base, model)
            payload = {"text": text, "model": model}
            if note:
                payload["note"] = note
            self._send(200, payload)
        except Exception as exc:  # noqa: BLE001
            # 上游的 404 只说明「模型名不对」，真正要告诉用户的是「本机有哪几个可用」
            self._send(200, {
                "error": describe_llm_error(exc, provider, base, model, models),
                "model": model,
                "models": [m["name"] for m in models],
            })

    def _handle_generate_stream(self, prompt, system, provider, base, model, models, note):
        """逐块把模型输出推给前端。首帧先报「实际用的模型」，出错也走同一通道。"""
        try:
            self._start_stream()
        except Exception:  # noqa: BLE001
            return
        acc = []
        try:
            meta = {"model": model}
            if note:
                meta["note"] = note
            self._chunk(meta)
            for delta in call_llm_stream(prompt, system, provider, base, model):
                if not delta:
                    continue
                acc.append(delta)
                self._chunk({"d": delta})
            self._chunk({"done": True, "text": strip_thinking("".join(acc))})
        except (BrokenPipeError, ConnectionResetError):
            return                       # 页面关了 / 换了题，正常
        except Exception as exc:  # noqa: BLE001
            try:
                self._chunk({"error": describe_llm_error(exc, provider, base, model, models)})
            except Exception:  # noqa: BLE001
                return
        finally:
            try:
                self._end_stream()
            except Exception:  # noqa: BLE001
                pass

    def do_GET(self):
        if self.path.startswith("/health"):
            self._send(200, {
                "ok": True, "model": MODEL_SIZE, "device": DEVICE,
                "compute": COMPUTE, "beam": BEAM, "local_model": MODEL_PATH != MODEL_SIZE,
                "accepts": "audio/wav, audio/webm",
                "vad": VAD_ON, "hotwords": HOTWORDS,
                "guards": ["silence", "segment", "hallucination", "prompt_echo", "loop"],
                "llm": {"provider": LLM_PROVIDER, "base": LLM_BASE, "model": LLM_MODEL},
            })
        elif self.path.startswith("/llm_health"):
            # 支持 ?provider=&base=&model=：检测用户「刚在设置里填的」那一组，而不是进程默认值
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query)
            provider = (qs.get("provider") or [LLM_PROVIDER])[0]
            base = (qs.get("base") or [LLM_BASE])[0]
            want = (qs.get("model") or [LLM_MODEL])[0]
            models = list_models(provider, base)
            model, models, note = resolve_model(provider, base, want)
            self._send(200, {
                "ok": True, "provider": provider, "base": base,
                "reachable": bool(models) or llm_reachable(provider, base),
                "running": llm_reachable(provider, base),
                "configured": want, "model": model, "note": note,
                "models": models,
            })
        else:
            self._send(404, {"error": "not found"})

    def do_POST(self):
        global _warned_decode
        if self.path.startswith("/generate"):
            self._handle_generate()
            return
        if not self.path.startswith("/transcribe"):
            self._send(404, {"error": "not found"})
            return
        try:
            length = int(self.headers.get("Content-Length", "0"))
        except ValueError:
            length = 0
        if length <= 0 or length > 20 * 1024 * 1024:
            self._send(400, {"error": "empty or oversized audio"})
            return
        data = self.rfile.read(length)
        # 流式听写：前端把「已确认的前文」放在 ?prompt= 里传过来，作为上下文提示
        prev_text = ""
        try:
            parsed = urllib.parse.urlparse(self.path)
            qs = urllib.parse.parse_qs(parsed.query)
            prev_text = (qs.get("prompt") or [""])[0][:120]
        except Exception:  # noqa: BLE001
            prev_text = ""
        try:
            with LOCK:
                text, notice = transcribe(data, self.headers.get("Content-Type", ""), prev_text)
            payload = {"text": text}
            if notice:
                payload["notice"] = notice
                # 只在第一次过滤时提示一行，证明防护在工作；之后静默，不刷屏
                if not _warned_decode:
                    print("提示：" + notice + "（同类过滤不再重复打印）", flush=True)
                    _warned_decode = True
            self._send(200, payload)
        except Exception as exc:  # noqa: BLE001
            self._send(500, {"error": clean_error(exc)})

    def log_message(self, fmt, *args):
        if os.environ.get("ITP_VERBOSE"):
            super().log_message(fmt, *args)


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", PORT), Handler)
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
        server.shutdown()
