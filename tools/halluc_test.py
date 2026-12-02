#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""静音幻觉回归测试：把「请在下方留言评论」「这些问题是关于工作经济的问题」钉死在不会复现。

跑法：
    /usr/local/bin/python3 tools/halluc_test.py            # 默认用 VAD（最接近线上）
    ITP_VAD=0 /usr/local/bin/python3 tools/halluc_test.py  # 关掉 VAD 的极限情况

为什么值得跑两遍：关掉 VAD 时噪声会真的进模型解码（等价于旧版/极端工况），
这时只有 segment 置信度门 + 词表 + 回声检测在挡，能证明「层层兜底」都有效。
"""
import os
import struct
import sys
import wave
import math
import random
import tempfile

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))
import asr_server as A  # noqa: E402  （导入即加载模型，测试用的就是线上同一份代码）

SR = 16000
random.seed(11)

fails = []


def check(name, cond, extra=""):
    if cond:
        print("  ok   %s" % name)
    else:
        print("  FAIL %s %s" % (name, extra))
        fails.append(name)


def wav_bytes(samples):
    tmp = tempfile.mktemp(suffix=".wav")
    with wave.open(tmp, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(b"".join(
            struct.pack("<h", max(-32768, min(32767, int(max(-1.0, min(1.0, v)) * 32767))))
            for v in samples))
    with open(tmp, "rb") as f:
        data = f.read()
    os.remove(tmp)
    return data


def silence(n):
    return [0.0] * n


def noise(n, amp):
    return [random.uniform(-amp, amp) for _ in range(n)]


def clicks(n):
    out = [random.uniform(-1e-4, 1e-4) for _ in range(n)]
    for t in range(0, n, SR // 3):
        for i in range(200):
            if t + i < n:
                out[t + i] += random.uniform(-0.35, 0.35) * math.exp(-i / 40)
    return out


def hum(n):
    return [0.02 * math.sin(2 * math.pi * 50 * t / SR) + random.uniform(-0.004, 0.004) for t in range(n)]


def speechish(n):
    out, env = [], 0.0
    for _ in range(n):
        env = env * 0.995 + random.uniform(0, 1) * 0.05
        out.append(random.uniform(-1, 1) * min(1.0, env) * 0.15)
    return out


print("\n[1] 三类假文本，任意一类都必须被判掉（等价于 transcribe 里的顺序）")


def ghost(t):
    return A.looks_like_hallucination(t) or A.looks_like_prompt_echo(t) or A.looks_like_loop(t)


BAD = [
    "请在下方留言评论",
    "请在下方留言评论。",
    "好的，请在下方留言评论，我们下期再见。",
    "这些问题是关于工作经济的问题。",
    "这些问题是关于工作经历的问题。",
    "接下来的问题是关于项目经历的问题",
    "感谢观看，记得点赞订阅。",
    "字幕由某某字幕组提供",
    "请留意,请留意,请留意",
]
for s in BAD:
    check("判掉：%s" % s, ghost(s))

print("\n[2] 不能误伤真实面试提问")
GOOD = [
    "你怎么看待 AI 原生工作流这个方向",
    "你之前那个项目里具体负责哪部分",
    "能说说你的订阅制产品是怎么设计的吗",
    "这个功能的验收标准是什么",
    "你们团队有多少人，汇报关系是怎样的",
    "为什么想换工作",
    "介绍一下你做的这个视频产品",
    "这些问题是关于你的项目的吗，能展开说说",
    "接下来的问题是关于你上一份工作的",
]
for s in GOOD:
    check("不误伤：%s" % s, not ghost(s), "（被误判为幻觉）")

print("\n[3] 提示词回声检测：骨架像提示语、话题词被换掉的句子要抓到")
ECHO = ["这些问题是关于工作经济的问题", "这些问题是关于工作经历的问题。",
        "接下来的问题是关于项目经历的问题", "这些问题都是关于工作的"]
for s in ECHO:
    check("回声命中：%s" % s, A.looks_like_prompt_echo(s))
# 反过来：带着「你」的真提问不能被当成回声
NOT_ECHO = ["接下来的问题是关于你上一份工作的", "这些问题是关于你的项目的吗，能展开说说",
            "这些问题都是关于你的项目的吗"]
for s in NOT_ECHO:
    check("真提问不算回声：%s" % s, not A.looks_like_prompt_echo(s))
for s in GOOD:
    check("回声不误伤：%s" % s, not A.looks_like_prompt_echo(s))

print("\n[4] 静音硬门：安静到不可能有人在说话的音频，直接判静音")
cases = {
    "全零 3s": (silence(SR * 3), True),
    "极低噪声 amp=1e-4": (noise(SR * 3, 1e-4), True),
    "底噪 amp=0.002": (noise(SR * 3, 0.002), True),
    "人声状噪声 8s": (speechish(SR * 8), False),
    "强噪声 amp=0.02": (noise(SR * 8, 0.02), False),
    # 纯敲击键盘、没人说话：占比只有 3%~4%，属于「该拦」的一类（曾被它触发出幻觉）
    "纯键盘声 8s（无语音）": (clicks(SR * 8), True),
    "50Hz 哼声 8s": (hum(SR * 8), False),
}
for name, (samples, want_silent) in cases.items():
    got = A.is_silent_audio(A.wav_stats(wav_bytes(samples)))
    check("%s → 静音=%s" % (name, want_silent), got == want_silent, "（实得 %s）" % got)

print("\n[5] 非 WAV 输入不能误判静音（旧版 WebM 片仍交给模型 VAD）")
check("WebM 头不判静音", not A.is_silent_audio(A.wav_stats(b"\x1aE\xdf\xa3" + b"\x00" * 200)))

print("\n[6] 分段置信度门：幻觉段的元数据特征要被丢掉")


class Seg(object):
    def __init__(self, text, nsp, lp, cr):
        self.text, self.no_speech_prob, self.avg_logprob, self.compression_ratio = text, nsp, lp, cr


check("真实语音 nsp=0.10 lp=-0.30 cr=1.4 保留",
      A.segment_trustworthy(Seg("你之前那个项目负责什么", 0.10, -0.30, 1.4)))
check("幻觉 nsp=0.85 lp=-0.80 丢弃",
      not A.segment_trustworthy(Seg("这些问题是关于工作经济的问题。", 0.85, -0.80, 1.61)))
check("幻觉 nsp=0.81 cr=19.5 丢弃",
      not A.segment_trustworthy(Seg("颜色 颜色 颜色", 0.81, -0.07, 19.55)))
check("边界 nsp=0.65 lp=-0.20 保留（只是有点犹豫）",
      A.segment_trustworthy(Seg("然后呢", 0.65, -0.20, 1.2)))

print("\n[7] 端到端：同样的音频喂 transcribe()，输出不能带幻觉台词")
for name, samples in (("50Hz 哼声 8s", hum(SR * 8)), ("人声状噪声 8s", speechish(SR * 8)),
                      ("强噪声 8s", noise(SR * 8, 0.02)), ("键盘声 8s", clicks(SR * 8))):
    txt, notice = A.transcribe(wav_bytes(samples), "audio/wav")
    ok = (not txt) or (not A.looks_like_hallucination(txt)
                       and not A.looks_like_prompt_echo(txt)
                       and not A.looks_like_loop(txt))
    check("%s → 输出干净" % name, ok, "（输出了 %r）" % txt)

print("\n[8] 线上配置自检")
check("不再有整句 initial_prompt", not hasattr(A, "BASE_PROMPT"))
check("热词表不含句末标点", not any(c in A.HOTWORDS for c in "。，！？"))
check("热词表非空", bool(A.HOTWORDS.strip()))

print("\n结果：%d 项失败" % len(fails))
if fails:
    for f in fails:
        print("  - " + f)
    sys.exit(1)
print("全部通过（VAD=%s）" % ("on" if A.VAD_ON else "off"))
