(function () {
  'use strict';

  var E = window.MatchEngine;
  var $ = function (id) { return document.getElementById(id); };
  var LS_CARDS = 'itp.cards.v3';   // v3：题库切换为通用 STAR 骨架题库 34 张；换 key 让旧的 145 道存档失效
  var LS_SETTINGS = 'itp.settings.v1';

  var DEFAULTS = {
    autoTimer: true,
    autoMatch: true,
    followUp: true,
    settle: 600,            // 句末最终定稿前的短暂缓冲（毫秒），实时逐字已提前匹配，这里只做确认
    chunk: 18000,           // 最长单句时长（毫秒）：超过则强制切分，避免一句话憋太久
    vadSilence: 1000,       // 句间静音判定（毫秒）：超过阈值才认为这一问说完了（太小会把句中换气误判成说完）
    font: 18,
    loopback: false,        // 外放回环默认关闭：会把对方声音播第二遍，产生重音/啸叫
    showAnswer: true,       // 匹配后默认展开完整推荐回答
    preferAnswered: true,   // 匹配时优先显示写了完整回答的卡片
    live: true,             // 关闭「流式听写」时才走的分段预览（旧逻辑保留作兜底）
    stream: true,           // 流式听写：不等整句说完，边说边把新音频增量送模型、文字持续追加
    newQSilence: 3200,      // 上一问已定稿后，静默超过此值再开口 = 新问题（毫秒）
    // 题库里没有能对上的卡（未命中 / 匹配度低）时，自动用本地大模型生成一段回答。
    // 默认开：面试中没人有空去设置里点开关，没答案就是没有。可在设置里关掉。
    autoGenerate: true,
    llmProvider: 'ollama',  // ollama | openai（OpenAI 兼容接口，会走网络）
    llmBase: 'http://127.0.0.1:11434',
    llmModel: ''              // 留空 = 自动用本机已装的模型（名字对不上时服务端会纠偏）
  };

  var S = {
    cards: [], index: null,
    running: false, paused: false,
    streams: [], audioCtx: null, loopAudio: null,
    tabStream: null, tabLabel: '', picking: false,
    levelCtx: null, levelSource: null, levelAnalyser: null, levelRaf: null,
    serviceOk: null, serviceChecking: false, asrLastError: '',
    pcm: null, asrQueue: [], asrBusy: false,
    recognition: null, recorder: null, srToken: 0,
    utterance: '', settleTimer: null, lastWhisper: '',
    liveText: '', liveBusy: false, liveUtterance: '', liveGen: 0,
    liveEmitted: '', livePrevHyp: '',
    // 流式听写状态：增长窗口 + 前缀确认，文字只增不改
    committed: '', segText: '', prevHyp: '',
    segStart: 0, decodeAt: 0, streamBusy: false, needFinalize: false,
    streamGen: 0, streamMatched: false, lastSpeechEnd: 0, streamLastAt: 0, streamMatchLen: 0,
    finalizedLen: 0, everFinalized: false, needOverlapTrim: false,
    interimLine: null,
    results: [], activeResult: 0, currentCard: null,
    activeBullet: 0, doneBullets: [], hidden: false,
    timerStart: 0, timerElapsed: 0, timerRunning: false, timerTick: null,
    pipWin: null, pipMode: '', pipDetail: false, pipAnswer: true, lastPipSig: '',
    pipEdit: null,          // 提词器里正在手改的问题草稿（null = 跟随识别结果）
    pipSearch: false,       // 提词器问题框被当成搜索框在用（打字中），列表显示搜索结果
    pipComposing: false,    // 小窗问题框正在用输入法拼字（此时禁止重绘）
    qBackup: '',            // 点框清空前的问题原文（Esc 可放回）
    qHold: false,           // 用户已接管问题框：识别文字不回填、不自动定稿换卡
    qPin: false,            // 问题框「粘住」上一问：下一问匹配成功前不清空、不逐字覆盖
    lastFinalText: '',      // 已落进转写区的最后一句（接管期间用它去重）
    qPendingTurn: false,    // 上一问刚定稿：等新的一句来判断「新一问」还是「同一问继续」
    lastGapMs: 0,           // 上一次「从静音到开口」的停顿时长（判定新一问用）
    lastSpeechLen: 0,       // 最后一帧「有声音」的缓冲位置（定稿时把窗口切在这里）
    cutAt: 0,               // 已检测到停顿：待定稿时把音频窗口切到这个位置
    didCut: false,          // 本段已经切过窗口（提交时别再按缓冲末尾覆盖）
    manualLock: false,      // 手动改过问题后锁定问题框，别被识别文字立刻盖掉
    dockOpen: false, quickList: [], lastDockSig: '',
    learn: {},              // 「这句话 → 这张卡」的人工纠正记录（选中即学习）
    lastQuery: '',          // 上一次送去匹配的原话（选候选时用来记学习）
    showDetail: true, detailMode: 'full',
    vad: null, prevSpeechAt: 0,
    generating: false, generated: '', genError: '', genNote: '', genModel: '',
    genSeq: 0,              // 生成请求序号：连问两句时，旧请求回来不许盖掉新答案
    genFor: '',             // 这段答案是针对哪句话生成的（同一句不重复烧模型）
    genBuf: '',             // 已收到、还没“打”到屏幕上的字（逐字显示的缓冲）
    genStreamDone: false,   // 流已经结束，只等缓冲打完就能收尾
    typeTimer: 0,           // 逐字显示的定时器
    aiOn: false,            // AI 兜底块是否在显示（主界面 + 悬浮窗共用这一个开关）
    settings: Object.assign({}, DEFAULTS),
    editingId: null
  };

  /* ---------------- 数据 ---------------- */

  function clone(o) { return JSON.parse(JSON.stringify(o)); }

  /* 题库里的「说法」升级过（keysVersion）时，把本地缓存里对应卡片的 keys 换成新版。
     为什么只换 keys：旧版的 keys 是标题被机械切碎的碎片（442 条里只有 17 条是真说法），
     面试官换个说法就匹配不上；而 bullets / shortAnswer 可能是用户自己改过的答案，
     丢掉不可接受。所以按 id 对齐，只覆盖说法和版本号，其余字段原样保留。 */
  function migrateKeys(cards) {
    var kv = window.DEFAULT_STORIES.keysVersion || 0;
    if (!kv) return cards;
    var byId = {};
    window.DEFAULT_STORIES.cards.forEach(function (c) { byId[c.id] = c; });
    var n = 0;
    cards.forEach(function (c) {
      var d = byId[c.id];
      if (!d || !d.keys || (c.kv || 0) >= kv) return;
      if (JSON.stringify(c.keys) === JSON.stringify(d.keys)) { c.kv = kv; return; }
      c.keys = d.keys.slice();
      c.kv = d.kv || kv;
      n++;
    });
    if (n) {
      // 注意：这里不能用 saveCards() —— loadCards 还没返回，S.cards 仍是空数组，
      // saveCards 会把整个题库写成 []（本地题库被清空）。直接写这份已迁移的数据。
      try { localStorage.setItem(LS_CARDS, JSON.stringify({ version: 1, cards: cards })); } catch (e) { /* 忽略 */ }
      setTimeout(function () { toast('题库说法已更新（' + n + ' 张卡）：同一道题换了说法也能认出来'); }, 800);
    }
    return cards;
  }

  /* 题库在源文件里补了题（比如新加一个 JD 模块）、或者某张卡的标准答案被重写过：
     这里把新增的卡追加进本地题库，并把「没被你手改过」的旧卡内容换成新版。

     为什么要这一步：本地题库存在 localStorage 里，有存档就完全不看内置题库，
     不然你改了 data/stories.js，浏览器里还是老存档的题。
     手改过的卡带 kv=1e9（见 saveEditor），一律不动 —— 那是你自己的版本。
     只在 bankVersion 变大时跑一次，所以你自己删掉的题不会被反复加回来。 */
  var LS_BANK_VER = 'itp.bank.ver';

  function qkey(s) {
    return String(s || '').replace(/\s+/g, '').replace(/[「」“”"'？?！!，,。.]/g, '').trim();
  }

  function mergeBank(cards) {
    var def = window.DEFAULT_STORIES;
    var bv = def.bankVersion || 1;
    var seen = 0;
    try { seen = Number(localStorage.getItem(LS_BANK_VER) || 0) || 0; } catch (e) { seen = bv; }
    if (seen >= bv) return cards;

    var byId = {};
    def.cards.forEach(function (c) { byId[c.id] = c; });
    var have = {};
    cards.forEach(function (c) { have[qkey(c.q)] = 1; });

    var refreshed = 0, added = 0;
    cards = cards.map(function (c) {
      var d = byId[c.id];
      if (!d || !d.detail) return c;
      if ((c.kv || 0) >= 1e9) return c;                  // 你手改过：不覆盖
      if (qkey(c.q) !== qkey(d.q)) return c;             // 题干被你改过：也算手改
      if (c.detail === d.detail && c.shortAnswer === d.shortAnswer &&
          c.tip === d.tip && c.jd === d.jd) return c;
      refreshed++;
      return Object.assign({}, c, {
        bullets: (d.bullets || []).slice(),
        secs: d.secs,
        jd: d.jd,
        tip: d.tip,
        detail: d.detail,
        shortAnswer: d.shortAnswer
      });
    });

    def.cards.forEach(function (d) {
      if (have[qkey(d.q)]) return;
      if (cards.some(function (c) { return c.id === d.id; })) return;
      cards.push(clone(d));
      added++;
    });

    if (added || refreshed) {
      // 同 migrateKeys：这里是 loadCards 途中，不能用 saveCards()（S.cards 还是空的）
      try { localStorage.setItem(LS_CARDS, JSON.stringify({ version: 1, cards: cards })); } catch (e) { /* 忽略 */ }
      setTimeout(function () {
        var msg = [];
        if (added) msg.push('新增 ' + added + ' 道题');
        if (refreshed) msg.push('更新 ' + refreshed + ' 张标准答案');
        toast('题库已同步：' + msg.join('、'));
      }, 1000);
    }
    try { localStorage.setItem(LS_BANK_VER, String(bv)); } catch (e) { /* 忽略 */ }
    return cards;
  }

  function loadCards() {
    try {
      var raw = localStorage.getItem(LS_CARDS);
      if (raw) {
        var d = JSON.parse(raw);
        if (d && Array.isArray(d.cards) && d.cards.length) return mergeBank(migrateKeys(d.cards));
      }
    } catch (e) { /* 忽略损坏的本地数据 */ }
    return clone(window.DEFAULT_STORIES.cards);
  }

  function saveCards() {
    try { localStorage.setItem(LS_CARDS, JSON.stringify({ version: 1, cards: S.cards })); }
    catch (e) { toast('本地保存失败：' + e.message); }
  }

  var LS_SETTINGS_VER = 'itp.settings.ver';

  function loadSettings() {
    try {
      var raw = localStorage.getItem(LS_SETTINGS);
      if (raw) Object.assign(S.settings, JSON.parse(raw));
    } catch (e) { /* 忽略 */ }
    /* v2：兜底生成从「默认关」改成「默认开」。
       老存档里那个 false 是出厂默认值，不是用户主动关的（旧界面根本不会有人去开），
       所以升级时置为开；之后用户自己在设置里关掉，会带 ver=2 存回去，不再被改。 */
    try {
      if (Number(localStorage.getItem(LS_SETTINGS_VER) || 1) < 2) {
        S.settings.autoGenerate = true;
        localStorage.setItem(LS_SETTINGS_VER, '2');
        saveSettings();
      }
    } catch (e) { /* 忽略 */ }
  }

  function saveSettings() {
    try { localStorage.setItem(LS_SETTINGS, JSON.stringify(S.settings)); } catch (e) { /* 忽略 */ }
  }

  /* ---------------- 选中即学习 ----------------
     引擎再准也有「同一句话、题库里没有」的时候。但你每按一次 1/2/3（或点速查里的某张卡），
     就等于告诉我们「这个说法 = 这张卡」。这里把它记在本地（不出网），下次同样的说法直接置顶。
     只做「加分」不做「减分」：学错了最多是置顶一张卡，点别的候选就会覆盖掉。 */
  var LS_LEARN = 'itp.learn.v1';
  var LEARN_MAX = 400;

  /* 归一化「说法」：去标点空白、统一小写、去掉常见的口语前缀 */
  function fingerprint(q) {
    var t = E.normalize(E.cleanText(q))
      .replace(/^(那个|就是|然后|嗯|呃|哦|好的|好|那么|所以|这些问题|这些|那)+/g, '')
      .replace(/[^\u4e00-\u9fa5a-z0-9]/g, '');
    return t.length >= 3 ? t : '';
  }

  function loadLearn() {
    try {
      var raw = localStorage.getItem(LS_LEARN);
      var d = raw ? JSON.parse(raw) : null;
      if (d && typeof d === 'object') S.learn = d;
    } catch (e) { /* 忽略 */ }
  }

  function saveLearn() {
    try {
      var keys = Object.keys(S.learn);
      if (keys.length > LEARN_MAX) {           // 只留最近用过的，别把 localStorage 撑爆
        keys.sort(function (a, b) { return (S.learn[a].at || 0) - (S.learn[b].at || 0); })
          .slice(0, keys.length - LEARN_MAX)
          .forEach(function (k) { delete S.learn[k]; });
      }
      localStorage.setItem(LS_LEARN, JSON.stringify(S.learn));
    } catch (e) { /* 忽略 */ }
  }

  /* 记一条「这句话 → 这张卡」。同一句话改选另一张卡时直接覆盖（后一次更可信）。 */
  function rememberPick(q, card) {
    if (!card || !card.id) return;
    var f = fingerprint(q);
    if (!f) return;
    var old = S.learn[f];
    S.learn[f] = {
      id: card.id,
      n: (old && old.id === card.id ? (old.n || 1) : 0) + 1,
      at: Date.now()
    };
    saveLearn();
    dbg('learn', f.slice(0, 12) + ' → ' + card.id);
  }

  /* 把学到的结果提到候选最前面；完全没进候选时补一张（这次识别太脏，但你之前确认过） */
  function applyLearned(q, res) {
    var f = fingerprint(q);
    if (!f) return res;
    var hit = S.learn[f];
    if (!hit) return res;
    var card = S.cards.filter(function (c) { return c.id === hit.id; })[0];
    if (!card) return res;
    var idx = -1;
    for (var i = 0; i < res.length; i++) if (res[i].card === card) { idx = i; break; }
    if (idx === 0) { res[0].learned = true; return res; }
    if (idx > 0) {
      var moved = res.splice(idx, 1)[0];
      moved.learned = true;
      moved.confidence = '高';                 // 你自己确认过的，直接给最高置信度
      res.unshift(moved);
      return res;
    }
    res.unshift({
      card: card, score: res.length ? res[0].score : 0, confidence: '中',
      gap: 0, hasAnswer: E.hasAnswer(card), learned: true
    });
    return res.slice(0, 3);
  }

  function rebuildIndex() {
    S.index = E.build(S.cards);
    var answered = S.cards.filter(E.hasAnswer).length;
    $('cardCount').textContent = S.cards.length + ' 张 · ' + answered + ' 有完整回答';
    buildQuickList();
  }

  /* 待命状态下悬浮窗要显示的「高频题速查」，避免开出一片空白的窗口。
     优先挑写了完整回答的卡，避免一点开就是空壳题。 */
  function buildQuickList() {
    var hints = ['自我介绍', '离职原因', '核心优势', '职业规划', '薪资',
      '想问我们', '复盘', '没做好', '内容模型', '审核流', 'AI 能力', '短板'];
    var answered = S.cards.filter(E.hasAnswer);
    var pool = answered.concat(S.cards.filter(function (c) { return !E.hasAnswer(c); }));
    var picked = [], used = {};
    hints.forEach(function (h) {
      var c = pool.find(function (x) { return !used[x.id] && x.q.indexOf(h) !== -1; });
      if (c) { used[c.id] = 1; picked.push(c); }
    });
    pool.some(function (c) {
      if (picked.length >= 10) return true;
      if (!used[c.id]) { used[c.id] = 1; picked.push(c); }
      return false;
    });
    S.quickList = picked.map(function (c) {
      return { id: c.id, q: c.q, cat: c.cat, hasAnswer: E.hasAnswer(c) };
    });
  }

  /* ---------------- 通用 UI ---------------- */

  var toastTimer = null;
  function toast(msg, ms) {
    var el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.hidden = true; }, ms || 2400);
  }

  function setStatus(text, active, foot) {
    var b = $('statusBadge');
    b.textContent = text;
    b.className = 'pill' + (active ? ' active' : '');
    $('footStatus').textContent = foot || text;
  }

  function setEngineStatus(text) { $('engineStatus').textContent = text; }

  function fmtTime(sec) {
    var m = Math.floor(sec / 60), s = sec % 60;
    return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  function escapeHtml(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---------------- 转写显示 ---------------- */

  function clearTranscript() {
    var box = $('transcript');
    Array.prototype.slice.call(box.children).forEach(function (ch) {
      if (ch.id !== 'emptyHint') ch.remove();
    });
    S.interimLine = null;
    $('emptyHint').hidden = false;
  }

  function appendTranscript(text, isFinal) {
    var box = $('transcript');
    $('emptyHint').hidden = true;
    if (!isFinal) {
      if (!S.interimLine) {
        S.interimLine = document.createElement('p');
        S.interimLine.className = 't-line interim';
        box.appendChild(S.interimLine);
      }
      S.interimLine.innerHTML = '<span class="t-time">…</span>' + escapeHtml(text);
      box.scrollTop = box.scrollHeight;
      return;
    }
    if (S.interimLine) { S.interimLine.remove(); S.interimLine = null; }
    var p = document.createElement('p');
    p.className = 't-line final';
    var d = new Date();
    var hh = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    p.innerHTML = '<span class="t-time">' + hh + '</span>' + escapeHtml(text);
    box.appendChild(p);
    while (box.children.length > 60) box.removeChild(box.firstChild);
    box.scrollTop = box.scrollHeight;
  }

  /* ---------------- 问题分段与匹配 ---------------- */

  function trimOverlap(prev, cur) {
    if (!prev || !cur) return cur;
    var max = Math.min(prev.length, cur.length, 20);
    for (var n = max; n >= 2; n--) {
      if (prev.slice(-n) === cur.slice(0, n)) return cur.slice(n);
    }
    return cur;
  }

  function feedText(text, isFinal, settleMs) {
    var t = E.cleanText(text).replace(/[，。！？,.!?；;]+$/g, '');
    if (!t) return;
    if (!isFinal) { appendTranscript(t, false); return; }
    appendTranscript(t, true);
    S.utterance = E.cleanText((S.utterance ? S.utterance + ' ' : '') + t);
    if (S.utterance.length > 160) S.utterance = S.utterance.slice(-160);
    clearTimeout(S.settleTimer);
    S.settleTimer = setTimeout(settle, settleMs || S.settings.settle);
    $('matchInfo').textContent = '正在听…';
  }

  function settle() {
    S.liveGen++;                 // 最终定稿：作废本次句子中仍在途的实时(逐字)结果
    var q = E.cleanText(S.utterance);
    S.utterance = '';
    if (!q || q.length < 2) return;
    S.qPin = false;
    setQuestionValue(q, true);   // 一整句说完并定稿 = 新问题，整块换掉（不经过空白）
    if (S.qHold) return;                 // 用户正在自己写问题，别抢卡片

    if (S.settings.followUp && S.currentCard && E.detectFollowUp(q)) {
      nextBullet();
      $('matchInfo').textContent = '追问 · 沿用当前卡片';
      toast('识别为追问，已跳到下一条要点');
      return;
    }
    if (!S.settings.autoMatch) {
      $('matchInfo').textContent = '已捕获，按 Enter 匹配';
      toast('已捕获问题，确认后再匹配');
      return;
    }
    matchQuestion(q);
  }

  /* 手动确认一个问题（主问题框回车、提词器里回车、点「立即匹配」都走这里）
     - 识别还在进行时手动改：锁住问题框，避免下一份逐字结果把用户改的字盖掉；
       对方又往下说（文字超过当前长度）时自动解锁，恢复正常跟读。 */
  function commitQuestion(v) {
    var t = E.cleanText(v);
    S.pipEdit = null;
    S.pipSearch = false;
    S.qBackup = '';
    S.qHold = false;                          // 用户已经给出结论，退出接管状态
    S.qPin = false;                           // 用户手动给了问题：解除「粘住上一问」
    if (!t) { toast('先输入或识别一个问题'); return false; }
    $('questionInput').value = t;
    var live = (S.running && questionText());
    if (live) {
      S.streamMatched = true;                 // 别再被静音自动定稿一次
      S.manualLock = true;
      S.finalizedLen = questionText().length; // 后续新内容超过这个长度 → 解锁
      S.everFinalized = true;                 // 允许「静默够久再开口」判定为新问题
    } else {
      S.manualLock = false;
    }
    matchQuestion(t, { deep: true });   // 手动搜索：题目 + 答案一起搜
    return true;
  }

  /* 写问题框：只要用户「接管」了问题框（点过、正在改），识别文字一律不写。
     qHold 的意义：点一下清空之后，即使焦点跑到别处（点卡片、点别的窗口），
     也不会被下一句识别结果重新填满——直到他回车、Esc 或下一问开始。
     qPin 的意义：上一问已经匹配展示，下一问还在听的过程中，问题框不自动清空、
     也不被「半截新问题」逐字覆盖；只有新问题真的匹配上了才整块换掉（force=true）。 */
  function setQuestionValue(t, force) {
    var el = $('questionInput');
    if (!el) return;
    if (force) S.qPin = false;              // 定稿/手动结论 = 这一问有结果了，解除粘住
    if (S.qHold || S.manualLock) return;
    if (S.qPin) return;
    if (document.activeElement === el) return;
    el.value = t;
  }

  /* 是否有某个问题框正被用户编辑（主框 / 页内悬浮 / 独立小窗） */
  function questionEditing() {
    var main = $('questionInput'), dock = $('dockQ');
    if (main && document.activeElement === main) return true;
    if (dock && document.activeElement === dock) return true;
    try {
      if (S.pipWin && !S.pipWin.closed) {
        var d = S.pipWin.document, p = d.getElementById('pq');
        if (p && d.activeElement === p) return true;
      }
    } catch (e) { /* 窗口已关 */ }
    return false;
  }

  /* 点一下问题框 = 直接清空，整句重打；原问题留一份，Esc 可放回。
     同时进入「接管」状态：识别文字不再回填，也不再自动定稿换卡。 */
  function beginQuestionEdit(el) {
    if (!el) return;
    S.qHold = true;
    S.pipSearch = false;
    S.qPin = false;                 // 用户点框 = 主动清空，之后照常跟读
    var cur = el.value;
    if (cur) { S.qBackup = cur; el.value = ''; }
    if (el.id !== 'questionInput') S.pipEdit = '';
    if (S.running && questionText()) {
      S.streamMatched = true;                 // 别让静音自动定稿把卡片换走
      S.finalizedLen = questionText().length;
      S.everFinalized = true;                 // 保留「静默够久再开口」的自动交还
    }
  }

  /* Esc：把原问题放回，并交还给识别流程 */
  function restoreQuestionEdit(el) {
    if (!el) return false;
    var v = S.qBackup || '';
    if (!v) return false;
    el.value = v;
    S.qHold = false;
    S.pipSearch = false;
    S.streamMatched = false;
    S.manualLock = false;
    if (el.id !== 'questionInput') S.pipEdit = v;
    else S.pipEdit = null;
    return true;
  }

  /* Esc：有原文就放回去；没有原文但用户还占着问题框 → 交还给识别流程
     （把识别到的问题重新填回框里，恢复自动跟读与自动匹配） */
  function escQuestionEdit(el) {
    if (restoreQuestionEdit(el)) return true;
    if (S.qHold || S.manualLock) {
      S.qHold = false;
      S.manualLock = false;
      S.streamMatched = false;
      S.pipEdit = null;
      S.pipSearch = false;
      S.qPin = false;                    // 交还给识别流程：恢复逐字跟读
      var t = questionText();
      if (t) {
        var main = $('questionInput');
        if (main) main.value = t;      // 交还后立即显示识别到的问题，不必等下一句
        if (el && el.id !== 'questionInput') el.value = t;
      }
      return true;
    }
    return false;
  }

  function matchQuestion(q, opts) {
    opts = opts || {};
    q = E.cleanText(q);
    if (!q) { if (!opts.live) toast('先输入或识别一个问题'); return; }
    S.lastQuery = q;
    var res = E.search(S.index, q, 3, {
      preferAnswered: S.settings.preferAnswered !== false,
      // 手动搜（提词器里打字 / 主框回车）时把「答案正文」也算进来：
      // 只记得答案里那句话、想不起题目怎么问的时候也能命中。
      answers: opts.deep ? 0.55 : 0
    });
    // 你之前手动选过「这句话 = 哪张卡」：直接把那张卡提到最前（本地学习，见 rememberPick）
    res = applyLearned(q, res);
    // 流式听写出字期间会高频重算：命中同一张卡就只刷新匹配信息，
    // 不重置当前要点进度（否则用户正在看的那一条会被反复打回第一条）。
    if (opts.live && res.length && S.results[0] && res[0].card === S.results[0].card) {
      S.results = res;
      $('matchInfo').textContent = '识别中 · 匹配度 ' + confLabel(res[0].confidence) +
        (res[0].score ? ' · ' + res[0].score : '') +
        (res[0].answerHit ? ' · 答案命中' : '') +
        (res[0].hasAnswer ? ' · 有完整回答' : ' · 无完整回答');
      renderAltTabs();
      return;
    }
    S.results = res;
    if (!res.length) {
      S.activeResult = 0;
      if (opts.live) {
        $('matchInfo').textContent = '识别中…（暂未命中，继续听）';
        renderAltTabs();
        return;
      }
      $('matchInfo').textContent = '未命中卡片';
      renderAltTabs();
      // 没命中就自动兜底（设置里可关）：面试中没人有空再点一次按钮。
      // noGen 是「同一问又定稿了一次」，这时别把已经在跑的生成再打一遍。
      if (!opts.noGen) maybeGenerate(q, undefined);
      return;
    }
    /* 证据不足就不换卡：匹配度「低」意味着这句和题库里任何一题都对不上（认错字、闲话、
       只说了半截、或者题库里根本没这题）。这时换卡只会给你一张不相干的答案，
       观感就是「问题与答案不匹配」。所以只把候选摆出来（按 1/2/3 可手动选），主卡继续停在
       上一题 —— 你正在讲的内容不会被打断。
       例外：还没有任何主卡（本次第一问）、或你手动匹配（回车 / 立即匹配 / 搜答案），
       这两种情况必须给结果，哪怕分数低。 */
    if (res[0].confidence === '低' && S.currentCard && !opts.deep) {
      S.activeResult = -1;                    // 候选只是候选，不高亮成「已选中」
      $('matchInfo').textContent = '没听清 · 候选 ' + res.length + ' 张（按 1/2/3 选，或再说一遍）';
      renderAltTabs();
      if (!opts.live) toast('这句没听清，没换卡；要的话按 1/2/3 选最近的候选');
      return;
    }
    S.activeResult = 0;
    S.activeBullet = 0;
    S.doneBullets = [];
    S.currentCard = res[0].card;
    $('matchInfo').textContent = (opts.live ? '识别中 · 匹配度 ' : '匹配度 ') + confLabel(res[0].confidence) +
      (res[0].score ? ' · ' + res[0].score : '') +
      (res[0].answerHit ? ' · 答案命中' : '') +
      (res[0].hasAnswer ? ' · 有完整回答' : ' · 无完整回答');
    renderCard();
    // 实时(逐字)预览只更新卡片、不计时、不自动生成；最终定稿时才做这些
    if (opts.live) return;
    if (S.settings.autoTimer && !opts.noTimer) startTimer();
    if (!opts.noGen) maybeGenerate(q, res[0].confidence);
  }

  function confLabel(c) { return c === '高' ? '高' : c === '中' ? '中' : c === '低' ? '低' : '备选'; }

  function selectResult(i) {
    if (!S.results[i]) return;
    S.activeResult = i;
    S.currentCard = S.results[i].card;
    // 你亲手选的这张卡 = 对「上一次那句话」的标准答案，记下来下次直接用
    if (!S.results[i].learned) rememberPick(S.lastQuery, S.results[i].card);
    S.activeBullet = 0;
    S.doneBullets = [];
    $('matchInfo').textContent = '匹配度 ' + confLabel(S.results[i].confidence) + ' · ' + S.results[i].score +
      (E.hasAnswer(S.results[i].card) ? ' · 有完整回答' : ' · 无完整回答');
    renderCard();
    dropPendingGen();               // 你亲手挑了卡，AI 草稿就该让位
    if (S.settings.autoTimer) startTimer();
  }

  /* ---------------- 本地大模型兜底生成 ---------------- */

  function buildProfile() {
    var cats = {};
    S.cards.forEach(function (c) { if (c.cat) cats[c.cat] = 1; });
    var list = Object.keys(cats);
    return '候选人准备过的主题：' + (list.length ? list.join('、') : '（未分类）') + '。';
  }

  /* 调本地大模型代理（流式）。服务端会把「设置里写的模型名」换成「本机真有的模型名」，
     并把实际用的模型回在首帧里 —— 不能假装用户配的那个在跑。

     onMeta({model, note})：首帧时报「真正用的是哪个模型」；
     onDelta(文字)：每收到一小段就回调一次，页面据此边生成边显示。 */
  function callLLM(prompt, onMeta, onDelta) {
    var url = serviceUrl() + '/generate';
    return fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' },
      body: JSON.stringify({
        prompt: prompt,
        system: SYSTEM_PROMPT + '\n' + buildProfile(),
        provider: S.settings.llmProvider,
        base: S.settings.llmBase,
        model: S.settings.llmModel,
        stream: true
      })
    }).then(function (res) {
      // 服务端在开流之前就失败（没启动 / 模型不存在）时回的是普通 JSON
      var ctype = res.headers.get('content-type') || '';
      if (!/text\/event-stream/.test(ctype)) {
        return res.text().then(function (raw) {
          var p = {};
          try { p = JSON.parse(raw); } catch (e) { /* 非 JSON */ }
          var msg = p.error || ('HTTP ' + res.status);
          if (/Failed to fetch|ECONN|refused|连接中断/i.test(msg)) {
            msg = '本地 Whisper 服务未运行（兜底生成由它一同托管）。请先启动 python3 asr_server.py。';
          }
          var e = new Error(msg); e.kind = res.ok ? 'llm' : 'offline'; throw e;
        });
      }
      if (!res.body || !res.body.getReader) {
        // 极老的浏览器没有流式响应体：退回「整段读取」，功能不受影响，只是不逐字
        return res.text().then(function (raw) {
          var meta = { model: '', note: '', text: '' };
          raw.split('\n\n').forEach(function (blk) {
            blk.split('\n').forEach(function (ln) {
              if (ln.indexOf('data:') !== 0) return;
              var obj = null;
              try { obj = JSON.parse(ln.slice(5).trim()); } catch (e) { return; }
              if (obj.error) { var e = new Error(obj.error); e.kind = 'llm'; throw e; }
              if (obj.model !== undefined) { meta.model = obj.model || ''; meta.note = obj.note || ''; }
              if (obj.d) meta.text += obj.d;
              if (obj.done) meta.text = obj.text != null ? obj.text : meta.text;
            });
          });
          if (onMeta) onMeta(meta);
          if (meta.text && onDelta) onDelta(meta.text);
          return meta;
        });
      }
      var reader = res.body.getReader();
      var dec = new TextDecoder('utf-8');
      var buf = '', acc = '', meta = { model: '', note: '' };
      function handle(obj) {
        if (obj.error) { var e = new Error(obj.error); e.kind = 'llm'; throw e; }
        if (obj.model !== undefined) {
          meta.model = obj.model || '';
          if (obj.note) meta.note = obj.note;
          if (onMeta) onMeta(meta);
        }
        if (obj.d) { acc += obj.d; onDelta(obj.d); }
        if (obj.done) { meta.text = obj.text != null ? obj.text : acc; }
      }
      function pump() {
        return reader.read().then(function (r) {
          if (r.done) return meta;
          buf += dec.decode(r.value, { stream: true });
          // SSE：事件之间用空行分隔，逐条解析，半条留在 buf 里等下一块
          var i;
          while ((i = buf.indexOf('\n\n')) >= 0) {
            var raw = buf.slice(0, i); buf = buf.slice(i + 2);
            var lines = raw.split('\n');
            for (var k = 0; k < lines.length; k++) {
              var ln = lines[k];
              if (ln.indexOf('data:') !== 0) continue;
              var payload = ln.slice(5).trim();
              if (!payload) continue;
              var obj = null;
              try { obj = JSON.parse(payload); } catch (e) { continue; }
              handle(obj);
            }
          }
          return pump();
        });
      }
      return pump();
    });
  }

  var SYSTEM_PROMPT =
    '你是一名资深面试辅导助手。请针对面试官的问题给出回答要点。' +
    '请基于他准备过的主题，针对面试官的问题，给出一段结构清晰的中文回答要点：先给结论，再分 2–4 点展开，控制在 150 字以内。' +
    '要求：不要编造候选人没有的具体数据、项目或公司；如主题不直接相关，给一个通用但得体的回答框架。语气自然，像候选人在讲自己的经历。';

  /* 悬浮窗（置顶小窗 / 页内悬浮）跟着主界面一起刷新。
     syncPip 内部会顺带 renderDock，所以这里只调一处，避免两边重复重绘。 */
  function syncFloat() {
    try { syncPip(true); } catch (e) { /* 窗还没开，忽略 */ }
  }

  function renderAi(state) {
    S.aiOn = state !== 'idle';
    // 右栏切「AI 模式」：收起完整回答、把剩余高度留给 AI 答案，
    // 否则 AI 块排在最后会被挤出视口（详见 app.css 里 .ai-mode 的说明）
    var panel = $('cardPanel');
    if (panel) panel.classList.toggle('ai-mode', S.aiOn);
    var box = $('aiBox');
    var spinner = $('aiSpinner'), text = $('aiText'), note = $('aiNote');
    // 状态栏跟着 AI 走：不覆盖原来的「匹配度 中 · 5.8」这些信息，只在后面挂一段
    var mi = $('matchInfo');
    if (mi && state !== 'idle') {
      if (state === 'generating') {
        S.matchBase = (mi.textContent || '')
          .replace(/ · (本地大模型生成中|已给 AI 参考|AI 生成失败)$/, '');
      }
      var suffix = state === 'generating' ? ' · 本地大模型生成中'
        : state === 'done' ? ' · 已给 AI 参考' : ' · AI 生成失败';
      mi.textContent = (S.matchBase || '') + suffix;
    }
    if (box) {
      box.hidden = state === 'idle';
      box.classList.toggle('typing', state === 'generating');
      if (state === 'generating') {
        if (spinner) spinner.hidden = false;
        // 已经开始出字了就别再显示「正在生成…」的占位文案，直接把已有的字摆出来
        if (text) text.textContent = S.generated || '本地大模型正在生成…（约 10–20 秒，首次加载模型会再慢些）';
        if (note) note.textContent = '';
      } else if (state === 'done') {
        if (spinner) spinner.hidden = true;
        if (text) text.textContent = S.generated;
        if (note) note.textContent = '由本地 ' + (S.genModel || S.settings.llmModel || '大模型') + ' 生成'
          + (S.genNote ? '（' + S.genNote + '）' : '')
          + ' · 仅供参考，请结合你的真实经历润色后再讲。';
      } else if (state === 'error') {
        if (spinner) spinner.hidden = true;
        // 错误信息本身已经是「下一步做什么」了，直接放在正文区，便于照着做
        if (text) text.textContent = S.genError;
        if (note) note.textContent = '可在设置 → 本地大模型里点「检测本地大模型」，确认本机装了哪个模型。';
      }
    }
    syncFloat();
  }

  /* 逐字显示：模型一次可能吐回十几个字，一屏蹦出来读着累、也看不出还在生成。
     收到的增量先进缓冲，再由定时器一个字一个字放到屏幕上。

     积压越多一次吐的字越多（但至少 1 个），这样模型很快时最多约 1 秒追上，
     不会出现「模型早就答完了，屏幕还在慢慢打字」的脱节感。 */
  var TYPE_TICK = 24;                     // 毫秒/次

  function stopTyper() {
    if (S.typeTimer) { clearInterval(S.typeTimer); S.typeTimer = 0; }
  }

  /* 只改文字，不重建 DOM：整体重绘会打断输入法、把悬浮窗的滚动位置弹回顶部 */
  function paintAi() {
    var t = $('aiText');
    if (t && t.textContent !== S.generated) t.textContent = S.generated;
    var nodes = [];
    try {
      if (S.pipWin && !S.pipWin.closed) {
        var el = S.pipWin.document.querySelector('.ai .aitxt');
        if (el) nodes.push(el);
      }
    } catch (e) { /* 小窗刚关，忽略 */ }
    if (S.dockOpen) {
      var el2 = document.querySelector('#dockList .ai .aitxt');
      if (el2 && nodes.indexOf(el2) === -1) nodes.push(el2);
    }
    nodes.forEach(function (el) {
      if (el.textContent !== S.generated) el.textContent = S.generated;
      var box = el.parentElement;
      // 本来就在底部才跟着滚：用户往回看的时候别把他拽下来
      if (box && box.scrollHeight - box.scrollTop - box.clientHeight < 40) {
        box.scrollTop = box.scrollHeight;
      }
    });
  }

  function startTyper(seq) {
    if (S.typeTimer) return;
    S.typeTimer = setInterval(function () {
      if (seq !== S.genSeq) { stopTyper(); return; }   // 已经换了题，这段作废
      var buf = S.genBuf;
      if (!buf) {
        if (S.genStreamDone) { stopTyper(); finishGen(seq); }
        return;
      }
      var n = Math.min(buf.length, Math.max(1, Math.ceil(buf.length / 30)));
      S.generated += buf.slice(0, n);
      S.genBuf = buf.slice(n);
      paintAi();
    }, TYPE_TICK);
  }

  /* 流结束（不是错误）时收尾：光标收掉、落款换成真正的模型名、状态栏改写 */
  function finishGen(seq) {
    if (seq !== S.genSeq) return;
    S.generating = false;
    renderAi('done');
    if (S.genNote) toast(S.genNote, 6000);       // 自动换了模型要说一声
  }

  function generateAnswer(q, force) {
    q = E.cleanText(q);
    if (!q) { toast('先有面试官的问题再生成'); return; }
    /* 同一句话不必再烧一次模型：自动兜底会被「定稿 / 改字 / 重新匹配」反复触发，
       每次都重跑一遍十几秒是白等。手动点「AI 生成」时 force=true，想要新版本就再来一次。 */
    if (!force && S.genFor === q && !S.genError && (S.generating || S.generated)) return;
    var seq = ++S.genSeq;                 // 连问两句时，先发的请求可能后回来，不能盖掉新答案
    stopTyper();
    S.genFor = q;
    S.generating = true;
    S.generated = '';                     // 换问题了：旧答案不能留在屏幕上冒充新答案
    S.genBuf = ''; S.genStreamDone = false;
    S.genError = ''; S.genNote = ''; S.genModel = '';
    S.lastPipSig = '';                    // AI 块要从「一张白纸」重建，别拿旧签名跳过重绘
    renderAi('generating');
    callLLM('面试官的问题：' + q + '\n\n请直接给出回答要点。',
      function (meta) {                   // 首帧：真正在跑的是哪个模型
        if (seq !== S.genSeq) return;
        S.genModel = meta.model || '';
        S.genNote = meta.note || '';
        // 首字要等模型把上下文读完（约 4–6 秒），这段空档里先把模型名摆出来，
        // 让人一眼看到「已经在跑了」，而不是对着一句「正在生成」干等
        var n = $('aiNote');
        if (n && S.generating && S.genModel) n.textContent = '本地 ' + S.genModel + ' 生成中…';
      },
      function (delta) {                  // 每来一段就进缓冲，由打字机一个字一个字放出来
        if (seq !== S.genSeq) return;
        S.genBuf += delta;
        startTyper(seq);
      })
      .then(function (r) {
        if (seq !== S.genSeq) return;
        // 服务端给的全文是权威版本（含思考块清理），用它校正缓冲尾巴
        var full = (r && r.text) || '';
        if (full && full.indexOf(S.generated) === 0) {
          S.genBuf = full.slice(S.generated.length);
        }
        S.genStreamDone = true;
        if (!S.generated && !S.genBuf) {   // 一个字都没吐出来：别停在「生成中」
          S.generating = false;
          S.genError = '本地大模型没有返回内容，请再点一次「AI 生成」或换一个模型试试。';
          renderAi('error');
          return;
        }
        startTyper(seq);                   // 让打字机把缓冲打完，打完了自己收尾（finishGen）
      })
      .catch(function (err) {
        if (seq !== S.genSeq) return;
        stopTyper();
        S.generating = false;
        S.genError = err.message || String(err);
        renderAi('error');
      });
  }

  /* 作废在途的那次生成：匹配到确凿卡片、或你亲手挑了卡，就不需要那份草稿了。
     不这么做的话，几十秒后它才回来，把已经正确的卡片盖成一张过期的 AI 答案。 */
  function dropPendingGen() {
    if (!S.generating && !S.aiOn) return;
    S.genSeq++;
    S.generating = false;
    stopTyper();
    S.genBuf = ''; S.genStreamDone = false;
    renderAi('idle');
  }

  /* 顶栏那个「AI 兜底」滑块：和设置里的复选框是同一个开关（S.settings.autoGenerate），
     两边任何一边改，另一边都要跟着变，否则用户会以为没生效。 */
  function syncAiSwitch() {
    var sw = $('swAiFallback');
    if (sw) sw.checked = !!S.settings.autoGenerate;
  }

  /* 规则（用户明确要求）：**命中了题卡就不显示 AI 回答**，只有一句都对不上时才兜底生成。
     什么算「命中」：匹配度 高 / 中 —— 这两种屏幕上真的换上了一张能代表这一问的卡。
     匹配度「低」不算：引擎对「低」的定义就是「这句和题库里任何一题都对不上」
     （认错字、闲话、只说了半截），它摆出来只是候选，不是答案。
     未命中（topConf 为 undefined）同理。
     这样悬浮窗和 AI 块里永远只有一种内容：要么是卡片要点，要么是 AI 草稿，不会两份挤在一起。 */
  function maybeGenerate(q, topConf) {
    if (topConf === '高' || topConf === '中') {
      dropPendingGen();                 // 命中卡片，AI 草稿让位，在途的也别回来捣乱
      return;
    }
    if (S.settings.autoGenerate) {
      generateAnswer(q);
      return;
    }
    renderAi('idle');
    toast('没有对得上的卡片。打开顶栏的「AI 兜底」滑块可自动生成，或直接点「AI 生成」。');
  }

  /* 检测本地大模型：把「本机实际装了哪些模型」摆出来。
     最常见的故障就是设置里写的模型名本机没有（例如默认 qwen2.5:3b、实际装的是 qwen3.5:4b），
     Ollama 对这种请求只会回一个 404，光看错误码根本不知道该怎么办。 */
  function checkLlm() {
    var state = $('llmState');
    if (!state) return;
    state.textContent = '检测中…';
    state.style.color = '';
    var qs = '?provider=' + encodeURIComponent(S.settings.llmProvider || 'ollama') +
      '&base=' + encodeURIComponent(S.settings.llmBase || '') +
      '&model=' + encodeURIComponent(S.settings.llmModel || '');
    fetch(serviceUrl() + '/llm_health' + qs).then(function (res) {
      return res.text().then(function (raw) {
        var p = {};
        try { p = JSON.parse(raw); } catch (e) { /* */ }
        if (!res.ok) { state.textContent = '检测失败：HTTP ' + res.status; state.style.color = '#b42318'; return; }
        var names = (p.models || []).map(function (m) { return m.name + (m.remote ? '（云端）' : ''); });
        if (!p.running) {
          state.textContent = 'Ollama 没在运行（' + (p.base || '') + '）';
          state.style.color = '#b42318';
          return;
        }
        if (!names.length) {
          state.textContent = '已连上，但本机还没有任何模型：先 ollama pull qwen3.5:4b';
          state.style.color = '#b45309';
          return;
        }
        var configured = (p.configured || '').trim();
        var note = p.note || '';
        var head = '已连上 · 用 ' + (p.model || names[0]);
        state.textContent = head + ' · 本机模型：' + names.join('、') + (note ? '（' + note + '）' : '');
        // 配置的模型名和实际要用的不一致 → 橙色提醒，别让人以为配的在跑
        state.style.color = (note || (configured && configured !== p.model)) ? '#b45309' : '#15803d';
      });
    }).catch(function () {
      state.textContent = '本地服务未运行（需先启动 asr_server.py）';
      state.style.color = '#b42318';
    });
  }

  /* ---------------- 卡片渲染 ---------------- */

  function renderAltTabs() {
    var box = $('altTabs');
    if (!S.results.length) { box.innerHTML = ''; return; }
    box.innerHTML = S.results.map(function (r, i) {
      var ans = E.hasAnswer(r.card);
      return '<button class="alt-tab' + (i === S.activeResult ? ' active' : '') + '" data-i="' + i +
        '" title="' + (ans ? '有完整推荐回答' : '尚未填写完整回答') + '">' +
        '<i class="ans-dot' + (ans ? '' : ' no') + '"></i>' + (i + 1) + '. ' + escapeHtml(r.card.q) + '</button>';
    }).join('');
    Array.prototype.forEach.call(box.querySelectorAll('.alt-tab'), function (b) {
      b.onclick = function () { selectResult(Number(b.dataset.i)); };
    });
  }

  function renderCard() {
    var c = S.currentCard;
    if (!c) return;
    $('cardCat').textContent = c.cat || '未分类';
    var conf = S.results[S.activeResult] ? S.results[S.activeResult].confidence : '备';
    var cls = conf === '高' ? 'conf-high' : conf === '中' ? 'conf-mid' : conf === '低' ? 'conf-low' : '';
    var confEl = $('cardConf');
    confEl.className = 'tag ' + cls;
    confEl.textContent = '匹配 ' + confLabel(conf);
    $('cardTitle').textContent = c.q || '未命名卡片';
    var secs = Number(c.secs) || 90;
    $('cardSecs').textContent = '建议 ' + secs + ' 秒';
    $('cardSecs').dataset.secs = secs;
    $('timerTarget').textContent = '建议 ' + secs + ' 秒';
    renderAltTabs();
    renderBullets();
    renderDetail();
    syncPip();
  }

  /* 完整推荐回答：默认展开（设置里可关），按 D 或点「收起回答」折叠 */
  function renderDetail() {
    var c = S.currentCard;
    var box = $('detailBox');
    if (!box) return;
    box.hidden = !S.showDetail;
    $('btnDetail').textContent = S.showDetail ? '收起回答' : '完整回答';
    var hasFull = !!(c && c.detail && String(c.detail).trim());
    var hasShort = !!(c && c.shortAnswer && String(c.shortAnswer).trim());
    // 当前版本在这张卡上不存在时自动回退，避免点开是一片空
    if (S.detailMode === 'short' && !hasShort) S.detailMode = 'full';
    if (S.detailMode === 'full' && !hasFull && hasShort) S.detailMode = 'short';
    var tabs = '';
    if (hasFull || hasShort) {
      tabs = (hasFull ? '<button class="dt-tab' + (S.detailMode === 'full' ? ' active' : '') + '" data-m="full">标准版</button>' : '') +
        (hasShort ? '<button class="dt-tab' + (S.detailMode === 'short' ? ' active' : '') + '" data-m="short">精简版</button>' : '');
    }
    $('detailTabs').innerHTML = tabs;
    Array.prototype.forEach.call($('detailTabs').querySelectorAll('.dt-tab'), function (b) {
      b.onclick = function () {
        S.detailMode = b.dataset.m; renderDetail(); syncPip(true); renderDock(true);
      };
    });
    var text = S.detailMode === 'short' ? (c && c.shortAnswer) : (c && c.detail);
    var empty = !text || !String(text).trim();
    $('detailText').textContent = empty
      ? (!c ? '等待提问：匹配到卡片后，这里会直接显示完整推荐回答。也可以先在下方「手动输入」敲一道题练一遍。'
            : '这张卡还没有完整回答。点左下「编辑当前」，在「完整推荐回答」里补上；补完后匹配时会被优先显示。')
      : text;
    $('detailText').className = 'detail-text' + (empty ? ' detail-empty' : '');
    var jd = c && c.jd ? '　考察点：' + c.jd : '';
    $('detailMeta').textContent = (S.detailMode === 'short' ? '精简版' : '标准版') + '完整回答' + jd;
  }

  function renderBullets() {
    var ul = $('bullets');
    var c = S.currentCard;
    if (!c || !c.bullets || !c.bullets.length) {
      ul.innerHTML = '<li class="bullets-empty">这张卡还没有要点。<br><span class="muted small">点左下「编辑当前」补上。</span></li>';
      syncPip();
      return;
    }
    ul.style.setProperty('--bullet-size', S.settings.font + 'px');
    ul.className = 'bullets' + (S.hidden ? ' hidden-mode' : '');
    ul.innerHTML = c.bullets.map(function (b, i) {
      var cls = i === S.activeBullet ? 'active' : (S.doneBullets.indexOf(i) !== -1 ? 'done' : '');
      return '<li class="' + cls + '" data-i="' + i + '"><span class="idx">' + (i + 1) + '</span><span class="txt">' + escapeHtml(b) + '</span></li>';
    }).join('');
    Array.prototype.forEach.call(ul.querySelectorAll('li[data-i]'), function (li) {
      li.onclick = function () { setBullet(Number(li.dataset.i)); };
    });
    var act = ul.querySelector('li.active');
    if (act) act.scrollIntoView({ block: 'nearest' });
    syncPip();
  }

  function setBullet(i) {
    if (!S.currentCard) return;
    var n = S.currentCard.bullets.length;
    if (!n) return;
    i = Math.max(0, Math.min(n - 1, i));
    if (S.activeBullet < i && S.doneBullets.indexOf(S.activeBullet) === -1) S.doneBullets.push(S.activeBullet);
    S.activeBullet = i;
    renderBullets();
  }
  function nextBullet() { setBullet(S.activeBullet + 1); }
  function prevBullet() { setBullet(S.activeBullet - 1); }

  /* 防窥：要点和完整回答一起藏，避免答案还留在屏幕上 */
  function togglePrivacy() {
    S.hidden = !S.hidden;
    var show = S.hidden ? false : (S.settings.showAnswer !== false);
    S.showDetail = show;
    S.pipAnswer = show;
    renderBullets(); renderDetail(); syncPip(true); renderDock(true);
    toast(S.hidden ? '要点已隐藏，Esc 恢复' : '要点已显示');
  }

  /* ---------------- 计时 ---------------- */

  function startTimer() {
    S.timerElapsed = 0;
    S.timerStart = Date.now();
    S.timerRunning = true;
    $('btnTimer').textContent = '重置';
    if (!S.timerTick) S.timerTick = setInterval(tickTimer, 200);
    tickTimer();
  }
  function resetTimer() {
    S.timerRunning = false;
    S.timerElapsed = 0;
    $('btnTimer').textContent = '开始计时';
    tickTimer();
  }
  function tickTimer() {
    var sec = S.timerRunning ? Math.floor((Date.now() - S.timerStart) / 1000) : S.timerElapsed;
    var target = Number($('cardSecs').dataset.secs) || 90;
    $('timer').textContent = fmtTime(sec);
    var over = sec > target;
    $('timer').className = 'timer' + (over ? ' over' : '');
    var pct = Math.min(100, Math.round(sec / target * 100));
    $('progressFill').style.width = pct + '%';
    $('progressFill').className = 'progress-fill' + (over ? ' over' : '');
  }
  function toggleTimer() { S.timerRunning ? resetTimer() : startTimer(); }

  /* ---------------- 音源选择 / 音频采集 ----------------
     关键约束：getDisplayMedia() 必须在用户点击的「同步调用栈」里发起。
     一旦前面出现过 await（例如先弹麦克风授权），浏览器的 transient user
     activation 就过期了，会报 "must be called from a user gesture handler"。
     因此：① 把共享请求拆成独立的一次点击并缓存流；② 即使直接点
     「开始聆听」，也先同步发起 getDisplayMedia，再 await，麦克风放到后面
     （getUserMedia 不要求用户手势）。                                   */

  function isEmbedded() {
    try { return window.top !== window.self; } catch (e) { return true; }
  }

  function hasDisplayMedia() {
    return !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);
  }

  function envProblem() {
    if (isEmbedded()) return 'embedded';
    if (!hasDisplayMedia()) return 'no-api';
    if (/Electron/i.test(navigator.userAgent)) return 'electron';
    return '';
  }

  function explainCaptureError(err) {
    var name = (err && err.name) || '';
    var msg = (err && err.message) || String(err);
    if (name === 'NotAllowedError' || /gesture|user activation|permission|denied/i.test(msg)) {
      var p = envProblem();
      if (p === 'embedded') return '当前页面嵌在预览面板里，浏览器不允许弹出共享选择器。请点上方「在浏览器打开」，用真实窗口打开后再点「① 选择要听的标签页」。';
      if (p === 'no-api') return '当前环境没有提供标签页共享能力。请改用 Chrome / Edge 的真实窗口打开本页。';
      return '浏览器要求「选择标签页」必须由一次真实点击直接触发：请点「① 选择要听的标签页」按钮（不要用快捷键或脚本触发），并确认页面窗口处于前台。';
    }
    if (name === 'NotReadableError') return '系统拒绝了屏幕录制：macOS 请在「系统设置 → 隐私与安全性 → 屏幕录制」里给 Chrome / Edge 打勾，然后重启浏览器。';
    if (name === 'AbortError' || /cancel|abort/i.test(msg)) return '已取消选择，没有改动音源。';
    return msg;
  }

  function displayConstraints() {
    // 对标签页音频不能做回声消除/降噪，否则对方声音会被削弱
    return {
      video: { frameRate: 5 },
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      selfBrowserSurface: 'exclude',   // 不把提词器自己列进候选，避免选错形成回声
      surfaceSwitching: 'include',     // 允许在共享条上切换标签页
      systemAudio: 'exclude',
      suppressLocalAudioPlayback: false
    };
  }

  // 同步发起，调用者不得在此之前 await 任何东西
  function requestDisplayMedia() {
    var md = navigator.mediaDevices;
    if (!md || !md.getDisplayMedia) {
      throw new Error('当前环境不支持标签页共享（getDisplayMedia 不可用），请用 Chrome / Edge 的真实窗口打开。');
    }
    try {
      return md.getDisplayMedia(displayConstraints());
    } catch (err) {
      // 老版本浏览器不认识新约束时会同步抛 TypeError，降级到最小约束
      if (err && err.name === 'TypeError') return md.getDisplayMedia({ video: true, audio: true });
      throw err;
    }
  }

  function setSourceInfo(text, kind) {
    var el = $('sourceInfo');
    if (!el) return;
    el.textContent = text;
    el.className = 'source-state' + (kind ? ' ' + kind : '');
    el.title = text;
  }

  function shortLabel(s) {
    s = String(s || '').trim();
    return s.length > 44 ? s.slice(0, 44) + '…' : (s || '共享画面');
  }

  function attachTabStream(stream, silent) {
    var v = stream.getVideoTracks()[0] || null;
    var aud = stream.getAudioTracks();
    if (!aud.length) {
      stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* 忽略 */ } });
      setSourceInfo('这个来源没有声音 · 请重新选择', 'err');
      if (!silent) toast('没收到音频：在弹窗里切到「Chrome 标签页」，选中会议标签页，并打开左下角「分享标签页音频」。macOS 共享「整个屏幕」不带声音。', 6500);
      return false;
    }
    var surface = '';
    try { surface = (v && v.getSettings() || {}).displaySurface || ''; } catch (e) { /* 忽略 */ }
    var label = (v && v.label) || '标签页音频';
    S.tabStream = stream;
    S.tabLabel = label;
    var suffix = surface === 'monitor' ? '（整个屏幕 · 可能无声）' : surface === 'browser' ? '（标签页）' : '';
    setSourceInfo('已选：' + shortLabel(label) + suffix + ' · 音轨 ' + aud.length, 'ok');
    $('btnClearTab').hidden = false;
    $('btnPickTab').textContent = '① 换一个标签页';
    stream.getTracks().forEach(function (t) {
      t.addEventListener('ended', function () {
        if (S.tabStream !== stream) return;
        releaseTabStream(false);
        if (S.running) { toast('对方停止了共享，已停止聆听'); stopAll(); }
        else setSourceInfo('共享已结束 · 请重新选择', 'err');
      });
    });
    startLevelMeter(stream);
    if (!silent) toast('音源已就绪，现在点「开始聆听」');
    return true;
  }

  function releaseTabStream(stopTracks) {
    stopLevelMeter();
    var s = S.tabStream;
    S.tabStream = null;
    S.tabLabel = '';
    if (s && stopTracks) s.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* 忽略 */ } });
    $('btnClearTab').hidden = true;
    $('btnPickTab').textContent = '① 选择要听的标签页';
    setSourceInfo('尚未选择音源', 'idle');
  }

  function pickTabSource() {
    if (S.picking) return;
    if (S.running) { toast('请先点「停止」，再更换音源'); return; }
    releaseTabStream(true);
    var p;
    try { p = requestDisplayMedia(); }
    catch (err) { toast(explainCaptureError(err), 5500); return; }
    S.picking = true;
    setSourceInfo('等待浏览器选择器…', 'wait');
    p.then(function (stream) {
      S.picking = false;
      attachTabStream(stream, false);
    }).catch(function (err) {
      S.picking = false;
      setSourceInfo('未选择 · 可以再试一次', 'err');
      toast(explainCaptureError(err), 6000);
    });
  }

  function ensureLevelContext() {
    // 在用户手势里创建并 resume，避免后续 autoplay 策略把电平表冻住
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    try {
      if (!S.levelCtx || S.levelCtx.state === 'closed') S.levelCtx = new AC();
      if (S.levelCtx.state === 'suspended') S.levelCtx.resume().catch(function () { /* 忽略 */ });
    } catch (e) { return null; }
    return S.levelCtx;
  }

  function startLevelMeter(stream) {
    var ctx = S.levelCtx || ensureLevelContext();
    if (!ctx || !stream.getAudioTracks().length) return;
    stopLevelMeter();
    try {
      var src = ctx.createMediaStreamSource(new MediaStream(stream.getAudioTracks()));
      var an = ctx.createAnalyser();
      an.fftSize = 512;
      src.connect(an);
      S.levelSource = src;
      S.levelAnalyser = an;
      var buf = new Uint8Array(an.fftSize);
      function loop() {
        if (!S.levelAnalyser) return;
        an.getByteTimeDomainData(buf);
        var peak = 0;
        for (var i = 0; i < buf.length; i++) { var d = Math.abs(buf[i] - 128); if (d > peak) peak = d; }
        var pct = Math.min(100, Math.round(peak / 128 * 100 * 3));
        $('levelFill').style.width = pct + '%';
        $('levelText').textContent = pct > 4 ? '有声音' : '静音';
        S.levelRaf = requestAnimationFrame(loop);
      }
      loop();
    } catch (e) { /* 电平表不可用不影响收音 */ }
  }

  function stopLevelMeter() {
    if (S.levelRaf) cancelAnimationFrame(S.levelRaf);
    S.levelRaf = null;
    try { if (S.levelSource) S.levelSource.disconnect(); } catch (e) { /* 忽略 */ }
    S.levelSource = null;
    S.levelAnalyser = null;
    $('levelFill').style.width = '0%';
    $('levelText').textContent = '音量 —';
  }

  async function acquireStream() {
    var src = $('sourceSel').value;
    var needTab = src !== 'mic';
    var needMic = src !== 'tab';

    // ① 同步发起共享请求（手势内）；已通过「选择标签页」缓存则直接复用
    var disp = null;
    if (needTab) disp = S.tabStream ? Promise.resolve(S.tabStream) : requestDisplayMedia();

    // ② 等选择器返回。getUserMedia 不要求手势，放在 await 之后是安全的，
    //    也避免两个权限弹窗同时弹出互相抢焦点。
    var displayStream = disp ? await disp : null;
    if (displayStream && !displayStream.getAudioTracks().length) {
      displayStream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* 忽略 */ } });
      throw new Error('这个来源没有音频轨道。请点「① 选择要听的标签页」，在弹窗里选「Chrome 标签页」并打开「分享标签页音频」。');
    }
    if (displayStream && !S.tabStream) attachTabStream(displayStream, true);

    var micStream = needMic ? await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
    }) : null;

    var streams = [];
    if (displayStream) streams.push(displayStream);
    if (micStream) streams.push(micStream);
    S.streams = streams;
    streams.forEach(function (s) {
      s.getAudioTracks().forEach(function (t) {
        t.addEventListener('ended', function () {
          if (S.running) { toast('音源已断开，已停止聆听'); stopAll(); }
        });
      });
    });
    return streams;
  }

  function audioOnlyStream(streams) {
    var tracks = [];
    streams.forEach(function (s) { s.getAudioTracks().forEach(function (t) { tracks.push(t); }); });
    if (streams.length === 1) return new MediaStream(tracks);
    // 多路用 WebAudio 混音
    var ctx = new (window.AudioContext || window.webkitAudioContext)();
    S.audioCtx = ctx;
    var dest = ctx.createMediaStreamDestination();
    streams.forEach(function (s) {
      try { ctx.createMediaStreamSource(new MediaStream(s.getAudioTracks())).connect(dest); } catch (e) { /* 忽略单路失败 */ }
    });
    return dest.stream;
  }

  function enableLoopback(streams) {
    // 浏览器语音识别只能听默认麦克风：把标签页声音外放，由麦克风二次拾取
    try {
      var d = streams.filter(function (s) { return s.getVideoTracks().length; })[0];
      if (!d) return;
      var a = new Audio();
      a.srcObject = d;
      a.muted = false;
      a.volume = 0.5;
      a.play().catch(function () { /* 需用户手势，忽略 */ });
      S.loopAudio = a;
      toast('已开启外放回环：对方声音会被播第二遍，请调低系统音量或戴耳机；建议改用本地 Whisper', 5000);
    } catch (e) { /* 回环失败不影响主流程，建议改用本地 Whisper */ }
  }

  /* ---------------- 引擎：浏览器识别 ---------------- */

  function startBrowserEngine(streams) {
    var SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (!SR) throw new Error('当前浏览器不支持语音识别，请用 Chrome / Edge，或切换到本地 Whisper 服务。');
    if ($('sourceSel').value !== 'mic' && S.settings.loopback) enableLoopback(streams);
    var r = new SR();
    r.lang = 'zh-CN';
    r.continuous = true;
    r.interimResults = true;
    r.maxAlternatives = 1;
    // Chrome 的 ev.results 是从会话开始累积的，resultIndex 偶尔还会回退。
    // 不去重就会把已提交的 final 片段反复累加 → 文字重复、问题被拼两遍。
    var committed = 0;
    var token = ++S.srToken;
    r.onresult = function (ev) {
      if (S.paused || S.srToken !== token) return;
      var interim = '', finalText = '';
      for (var i = ev.resultIndex; i < ev.results.length; i++) {
        var res = ev.results[i];
        if (res.isFinal) {
          if (i >= committed) { finalText += res[0].transcript; committed = i + 1; }
        } else {
          interim += res[0].transcript;
        }
      }
      // 先落最终行再画半句，避免互相覆盖
      if (finalText) feedText(finalText, true);
      if (interim) {
        feedText(interim, false);
        // 浏览器引擎本身就有流式 interim：同样做「边说边匹配」预览
        var qi = E.cleanText(interim);
        if (qi.length >= 2) { setQuestionValue(qi); matchQuestion(qi, { live: true }); }
      }
    };
    r.onerror = function (ev) {
      if (ev.error === 'no-speech' || ev.error === 'aborted') return;
      if (ev.error === 'network') setEngineStatus('网络异常 · 建议改用本地 Whisper');
      else if (ev.error === 'not-allowed') { setEngineStatus('麦克风被拒绝'); toast('请允许麦克风权限'); }
      else setEngineStatus('识别异常：' + ev.error);
    };
    r.onend = function () {
      if (S.srToken !== token || S.recognition !== r || !S.running || S.paused) return;
      // 延时重启，避开 pause/resume 竞态叠出两个识别实例
      setTimeout(function () {
        if (S.srToken !== token || S.recognition !== r || !S.running || S.paused) return;
        committed = 0;
        try { r.start(); } catch (e) { /* 忽略重复启动 */ }
      }, 180);
    };
    S.recognition = r;
    r.start();
    setEngineStatus('浏览器识别 · 聆听中');
  }

  /* ---------------- 引擎：本地 Whisper ---------------- */

  function serviceUrl() {
    return ($('whisperUrl').value || '').replace(/\/+$/, '') || 'http://127.0.0.1:8787';
  }

  function setServiceState(ok, text) {
    var el = $('serviceState');
    el.textContent = text;
    el.className = 'svc-state' + (ok === true ? ' ok' : ok === false ? ' err' : '');
  }

  function showServiceHelp(show, mode) {
    $('serviceHelp').hidden = !show;
    if (!show) return;
    mode = mode || 'offline';
    $('serviceHelpAddr').textContent = serviceUrl();
    $('serviceHelpTitle').textContent = mode === 'error'
      ? '本地服务在线，但音频转写失败'
      : '本地 Whisper 服务未连接';
    $('serviceCmds').hidden = (mode === 'error');
    $('serviceDiag').hidden = (mode !== 'error');
    $('serviceRunHint').textContent = mode === 'error'
      ? '服务保持运行即可；排除原因后点「停止」再「开始聆听」重试，转写成功会自动收起这条提示。'
      : '服务要留在另一个终端窗口里跑着，别关掉。改完记得把「识别引擎」切回「本地 Whisper 服务」。';
    if (mode === 'error') {
      $('serviceDiag').textContent = S.asrLastError || '服务返回了错误，但 HTTP 连接正常。';
      $('serviceTip').innerHTML = '服务<b>已经连上了</b>（HTTP 有应答），失败发生在转写环节，<b>不需要重新启动服务</b>。可点「停止」后再「开始聆听」重试；若持续报错，把下面这行信息发给我。';
    } else {
      $('serviceTip').innerHTML = $('sourceSel').value === 'mic'
        ? '当前是<b>现场 / 外放麦克风</b>，其实<b>完全不需要这个服务</b>：直接切回「浏览器实时识别」即可，零配置、延迟更低。'
        : '当前是<b>线上会议 / 标签页音频</b>，浏览器自带识别听不到指定的音频流，所以才需要这个本地服务。';
    }
  }

  // 只在引擎切换 / 手动点检测时跑，绝不放到 startAll 的 await 链里，
  // 否则会破坏 getDisplayMedia 需要的用户手势。
  function copyText(t) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = t; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select();
      try { document.execCommand('copy'); toast('命令已复制'); }
      catch (e) { toast('复制失败，请手动选中命令复制'); }
      document.body.removeChild(ta);
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(function () { toast('命令已复制'); }, fallback);
    } else fallback();
  }

  function markServiceOnline() {
    S.serviceOk = true;
    S.asrLastError = '';
    setServiceState(true, '已连接');
    showServiceHelp(false);
  }

  // manual = 手动点击（给 toast）；quiet = 后台轮询（不闪「检测中」、不重复弹指引）
  function checkService(manual, quiet) {
    if (S.serviceChecking) return;
    S.serviceChecking = true;
    if (!quiet) setServiceState(null, '检测中…');
    var url = serviceUrl();
    var ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctrl ? setTimeout(function () { try { ctrl.abort(); } catch (e) { /* 忽略 */ } }, 1800) : null;
    function done() { clearTimeout(timer); S.serviceChecking = false; }
    try {
      fetch(url + '/health', ctrl ? { signal: ctrl.signal, cache: 'no-store' } : { cache: 'no-store' })
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          markServiceOnline();
          if (manual) toast('本地服务已连接，可以开始聆听了');
        })
        .catch(function () {
          S.serviceOk = false;
          setServiceState(false, '未连接');
          if (!quiet) showServiceHelp(true, 'offline');
          if (manual) toast('还是没连上。请按下面的命令在终端启动服务，等出现「模型就绪」再检测。', 4500);
        })
        .then(done, done);
    } catch (e) {
      done();
      S.serviceOk = false;
      setServiceState(false, '未连接');
      if (!quiet) showServiceHelp(true, 'offline');
    }
  }

  async function transcribeBlob(blob, opts) {
    opts = opts || {};
    var url = serviceUrl();
    // 流式听写：把「已确认的前文」当上下文提示传给服务端，跨窗口接句更顺
    var qs = opts.prompt ? ('?prompt=' + encodeURIComponent(String(opts.prompt).slice(-60))) : '';
    var res;
    try {
      res = await fetch(url + '/transcribe' + qs, {
        method: 'POST',
        headers: { 'Content-Type': blob.type || 'audio/wav' },
        body: blob
      });
    } catch (e) {
      var ne = new Error('无法访问 ' + url + '（' + (e.message || '网络错误') + '）');
      ne.kind = 'offline';
      throw ne;
    }
    // 只要 HTTP 有回应，服务就是在线的。500 属于「转写失败」，
    // 旧版把它一律标成「未连接」，才会出现终端已就绪、界面仍喊没连上。
    var raw = await res.text();
    if (res.ok) markServiceOnline();
    else { S.serviceOk = true; setServiceState(true, '已连接 · 转写出错'); }
    var payload = {};
    try { payload = JSON.parse(raw); } catch (e) { /* 非 JSON 响应 */ }
    if (!res.ok) {
      var he = new Error('服务返回 ' + res.status + '：' + String(payload.error || raw || '未知错误').slice(0, 120));
      he.kind = 'server';
      throw he;
    }
    return E.cleanText(payload.text || '');
  }

  /* ---- 采集原始 PCM，自己打包 WAV 分片 ----
     MediaRecorder 的 WebM 只有第一片带 EBML 容器头，后续分片是裸 Cluster，
     单独 POST 给 faster-whisper 会报 "Invalid data found when processing input"。
     每个 WAV 片都自带完整 RIFF 头，因此任意一片都能被独立解码。 */
  var PCM_WORKLET_CODE = [
    'class PcmTap extends AudioWorkletProcessor {',
    '  process(inputs) {',
    '    var ch = inputs[0] && inputs[0][0];',
    '    if (ch && ch.length) {',
    '      var c = new Float32Array(ch.length); c.set(ch);',
    '      this.port.postMessage(c, [c.buffer]);',
    '    }',
    '    return true;',
    '  }',
    '}',
    'registerProcessor("itp-pcm-tap", PcmTap);'
  ].join('\n');

  function floatToWav(samples, rate) {
    var n = samples.length;
    var buf = new ArrayBuffer(44 + n * 2);
    var v = new DataView(buf);
    function s4(off, s) { for (var i = 0; i < 4; i++) v.setUint8(off + i, s.charCodeAt(i)); }
    s4(0, 'RIFF'); v.setUint32(4, 36 + n * 2, true); s4(8, 'WAVE');
    s4(12, 'fmt '); v.setUint32(16, 16, true); v.setUint16(20, 1, true);
    v.setUint16(22, 1, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * 2, true); v.setUint16(32, 2, true); v.setUint16(34, 16, true);
    s4(36, 'data'); v.setUint32(40, n * 2, true);
    for (var i = 0, off = 44; i < n; i++, off += 2) {
      var x = Math.max(-1, Math.min(1, samples[i]));
      v.setInt16(off, x < 0 ? x * 0x8000 : x * 0x7FFF, true);
    }
    return new Blob([buf], { type: 'audio/wav' });
  }

  function onSilenceSlice() {
    if (!S.running || S.paused) return;
    // 转写结果为空：这一片本来就是静音；若之前有半截待匹配文本，立刻断句
    if (E.cleanText(S.utterance)) { clearTimeout(S.settleTimer); settle(); }
    S.lastWhisper = '';
  }

  function setLevel(rms) {
    var pct = Math.min(100, Math.round(rms / 0.06 * 100));
    var el = $('levelFill');
    if (el) el.style.width = pct + '%';
    var tx = $('levelText');
    if (tx) tx.textContent = pct > 4 ? '有声音' : '静音';
  }

  /* VAD 端点切分：用实时音量判定「一句话是否说完」，说完再整段送转写。
     相比旧版固定每 2.5s 切一刀，好处是：
       - 一句话 = 一段，问题边界更准，匹配不再被半句/多句污染；
       - 减少模型调用次数（静音不送），实时性更好；
       - 长问题不会卡在分片里反复误断句。 */
  /* VAD 端点切分：一句话 = 一段，整段送转写；静音段直接丢弃，不送模型。
     三重静音判定（峰值 / RMS / 语音占空比）是消除 Whisper「请不吝点赞…」类
     静音幻觉的第一道防线 —— 静音段必出幻觉，所以干脆不送。 */
  function flushSegment() {
    if (!S.pcm) return;
    var p = S.pcm;
    if (!p.len || !p.speaking) { p.blocks = []; p.len = 0; p.speaking = false; return; }
    var merged = new Float32Array(p.len), off = 0, peak = 0, sum = 0, speech = 0;
    p.blocks.forEach(function (b) { merged.set(b, off); off += b.length; });
    for (var i = 0; i < merged.length; i++) {
      var a = Math.abs(merged[i]);
      if (a > peak) peak = a;
      sum += a * a;
      if (a > p.vadThresh) speech++;
    }
    p.blocks = []; p.len = 0; p.speaking = false;
    var rms = Math.sqrt(sum / merged.length);
    var speechRatio = speech / merged.length;
    // 任一过低都视为静音/噪声：不送模型，避免 Whisper 在空白段脑补片尾口播。
    if (peak < 0.006 || rms < 0.0015 || speechRatio < 0.12) {
      onSilenceSlice();
      return;
    }
    if (S.asrQueue.length >= 3) S.asrQueue.shift();   // 模型慢于实时时丢最旧，避免堆积
    S.asrQueue.push(floatToWav(merged, p.rate));
    pumpAsr();
  }

  function handleAsrText(txt) {
    if (!S.running || S.paused) return;
    // 前端双保险：即使是没重启的旧版服务端，也不会把「请不吝点赞…」「这些问题是关于…」
    // 这类幻觉当问题
    if (txt && isGhost(txt)) {
      S.lastWhisper = '';
      if (S.liveEmitted.length >= 2) { S.utterance = S.liveEmitted; }  // 用实时已确认文本兜底定稿
      onSilenceSlice();
      return;
    }
    if (!txt) { onSilenceSlice(); return; }
    var delta = trimOverlap(S.lastWhisper, txt);
    S.lastWhisper = txt;
    // 实时逐字已经在说话期间持续匹配；句末这段只做权威定稿，缓冲短一点即可
    var settleMs = Number(S.settings.settle) || 600;
    if (delta && delta.length > 1) feedText(delta, true, settleMs);
  }

  function handleAsrError(err) {
    if (err.kind === 'offline') {
      S.serviceOk = false;
      setServiceState(false, '未连接');
      showServiceHelp(true, 'offline');
      setEngineStatus('本地服务连不上');
      toast('本地服务连接中断：请确认终端里的 asr_server.py 仍在运行。', 5200);
    } else {
      // 服务在线、只是转写失败：不要再让人去「启动服务」
      S.asrLastError = err.message;
      setServiceState(true, '已连接 · 转写出错');
      showServiceHelp(true, 'error');
      setEngineStatus('转写失败：' + err.message);
      toast('服务在线，但这一片转写失败：' + err.message, 5000);
    }
  }

  async function pumpAsr() {
    if (S.asrBusy) return;
    var blob = S.asrQueue.shift();
    if (!blob) return;
    S.asrBusy = true;
    try {
      handleAsrText(await transcribeBlob(blob));
    } catch (err) {
      handleAsrError(err);
    } finally {
      S.asrBusy = false;
      if (S.running && !S.paused && S.asrQueue.length) pumpAsr();
    }
  }

  /* ---------------- 流式听写（不切音频：文字持续追加到当前问题） ----------------
     用户要的是「逐字听写」：对方一开口文字就往当前问题里长，匹配随时可点。
     实现上不能用「每 0.7s 切一小段单独转写再拼起来」——小窗口缺上下文，
     Whisper 会复读、会在拼接处重复（实测「先简单介绍一下自己﹐然后…」刷屏）。

     这里用「增长窗口 + 前缀确认」：
       1) 一段话从开口到结束只用【一个不断增长的音频窗口】送模型（上限 12s）；
       2) 每约 0.8s 重解一次这个窗口，得到新的整段假设；
       3) 只在【上次假设】与【本次假设】的公共前缀上「确认」文字 → 已确认的字只增不改；
       4) 显示 = 已确认文本，观感是稳定地一段段冒出来，绝不回退/重排；
       5) 一段超过 12s 就切段：把已确认部分并入累计文本，窗口从当前位置重开。
     静音只用来「定稿（匹配 + 计时）」，不再用来切音频；长静默后再次开口 = 新问题。 */

  /* 取出音频缓冲的绝对区间 [from, to)（样本数），不复制多余数据 */
  function pcmSlice(p, from, to) {
    from = Math.max(0, Math.min(p.len, from | 0));
    to = Math.max(from, Math.min(p.len, to | 0));
    var out = new Float32Array(to - from), off = 0, idx = 0;
    for (var i = 0; i < p.blocks.length; i++) {
      var b = p.blocks[i], bEnd = idx + b.length;
      if (bEnd > from && idx < to) {
        var s = Math.max(0, from - idx), e = Math.min(b.length, to - idx);
        out.set(b.subarray(s, e), off); off += e - s;
      }
      idx = bEnd;
      if (idx >= to) break;
    }
    return out;
  }

  function windowEnergy(samples) {
    var peak = 0, sum = 0, loud = 0;
    for (var i = 0; i < samples.length; i++) {
      var a = Math.abs(samples[i]);
      if (a > peak) peak = a;
      sum += a * a;
      if (a > 0.012) loud++;
    }
    return {
      peak: peak,
      rms: Math.sqrt(sum / (samples.length || 1)),
      speechRatio: samples.length ? loud / samples.length : 0
    };
  }

  /* 是不是「几乎全是静音/底噪」的一段：真实麦克风有底噪，只看绝对 RMS 会把底噪
     当语音送进模型，Whisper 就会陷入「请留意,请留意…」的复读幻觉。
     所以用「峰值 + 语音占比」双重判断，宁可少送一次，也不能喂空白。 */
  function mostlySilence(en) {
    return en.peak < 0.015 || en.rms < 0.004 || en.speechRatio < 0.08;
  }

  /* 当前问题的完整文字 = 之前各段已确认 + 本段已确认 */
  function joinText(a, b) {
    a = a || ''; b = b || '';
    if (!a) return b;
    if (!b) return a;
    // 中文之间不加空格（「你之前在那个项目里，然后具体负责哪部分」），
    // 只有两边都是英文/数字时才补一个空格
    var sep = /[A-Za-z0-9]$/.test(a) && /^[A-Za-z0-9]/.test(b) ? ' ' : '';
    return a + sep + b;
  }

  function questionText() {
    return E.cleanText(joinText(S.committed, S.segText).trim());
  }

  /* 裁掉首尾静音：窗口里夹着的长停顿不送模型，解码更快也更不容易幻觉 */
  function trimSilenceBuf(samples, th) {
    if (!samples.length) return samples;
    var first = -1, last = -1;
    for (var i = 0; i < samples.length; i++) {
      if (Math.abs(samples[i]) > th) { if (first < 0) first = i; last = i; }
    }
    if (first < 0) return samples.subarray(0, 0);
    var pad = Math.round(th * 1000);          // 少量留白，避免切掉字头字尾
    return samples.subarray(Math.max(0, first - pad), Math.min(samples.length, last + pad));
  }

  /* 一段太长（>12s）就切段：把本段最新的完整假设并入累计文本，窗口从当前位置重开。
     注意提交的是 prevHyp（最新一次整段假设）而不是 segText（已确认前缀）——
     后者总是慢一两拍，切段时若只提交它，会把句尾一段字直接丢掉。
     新窗口带 1s 重叠音频，下一段假设开头会重复上一段结尾的字，由 handleHyp 裁掉。 */
  function breakSeg() {
    var last = S.prevHyp || S.segText;
    // 窗口被硬切时模型常在末尾补一个句号/逗号，属于截断产物，去掉再接
    if (last) last = last.replace(/[，。！？；、,.!?;]+$/, '');
    if (last) S.committed = E.cleanText(joinText(S.committed, last).trim());
    S.segText = ''; S.prevHyp = '';
    S.needOverlapTrim = true;                        // 新窗口带 1s 重叠，下一段要裁重复字
    if (S.pcm) {
      var stop = Math.min(S.pcm.len, S.cutAt || S.pcm.len);   // 冻结时别把起点推到切点之后
      S.segStart = Math.max(0, stop - Math.round(S.pcm.rate * 1.0));
    }
  }

  /* 调试用：仅在页面被注入 window.__itpDbg 数组时记录调度决策，生产环境零开销 */
  function dbg(tag, extra) {
    if (typeof window === 'undefined' || !window.__itpDbg) return;
    window.__itpDbg.push({ t: Math.round(performance.now()), tag: tag, extra: extra || null });
  }

  /* 把当前「整段音频」送模型重解一次；不依赖静音切分。
     节奏策略：只要没在解码、且新增音频够一小口，就立刻再解一次（解完即接下一个），
     让文字尽量贴着说话速度长出来；配合 MPS float16，8s 窗口约 2s 出结果。 */
  function pumpStream(force) {
    var p = S.pcm;
    if (!p || !p.len || S.streamBusy) { dbg('skip', S.streamBusy ? 'busy' : 'nopcm'); return; }
    var hop = p.rate * (force ? 0.1 : 0.45);
    // 已检测到停顿（还没定稿完）时把窗口「冻」在语音结束处：
    // 解码比说话慢一两拍，如果窗口继续往后长，下一句的开头会被卷进这一窗里，
    // 模型就会把两个问题当成一句输出。冻住之后，下一问的音频一定在切点之后。
    var end = p.len;
    if (S.cutAt > 0 && S.cutAt < end) { end = S.cutAt; dbg('frozen', (end / p.rate).toFixed(1)); }
    if (end - S.decodeAt < hop) {
      dbg('skip', 'hop');
      if (force && S.needFinalize) finalizeStream(true);
      return;
    }
    // 窗口上限 12s：典型面试问题都在 12s 内，全程单一窗口 → 不切段、没有边界损失。
    // 超过才切段（长独白场景），切段处会有轻微边界误差，但长段落不影响匹配。
    var maxWin = Math.round(p.rate * 12);
    if (end - S.segStart > maxWin) breakSeg();
    var seg = pcmSlice(p, S.segStart, end);
    var tail = pcmSlice(p, S.decodeAt, end);         // 只用「新增部分」判断有没有语音
    S.decodeAt = end;
    var en = windowEnergy(tail);
    // 能量门：新增部分几乎没声音（纯静音/气口/底噪）就不送模型，避免 Whisper 脑补口播
    if (mostlySilence(en)) {
      dbg('skip', 'energy ' + en.rms.toFixed(4) + '/' + en.speechRatio.toFixed(2));
      if (force && S.needFinalize) finalizeStream(true);
      return;
    }
    S.streamBusy = true;
    dbg('send', Math.round((end - S.segStart) / p.rate * 10) / 10 +
      ' [seg=' + (S.segStart / p.rate).toFixed(1) + ' end=' + (end / p.rate).toFixed(1) +
      ' cut=' + (S.cutAt / p.rate).toFixed(1) + ' spk=' + (p.speaking ? 1 : 0) + ']');
    var gen = S.streamGen;
    var audio = trimSilenceBuf(seg, 0.01);           // 首尾静音不送，解码更快
    if (audio.length < p.rate * 0.25) {
      dbg('skip', 'tooshort');
      S.streamBusy = false;
      return;
    }
    transcribeBlob(floatToWav(audio, p.rate))
      .then(function (txt) {
        S.streamBusy = false;
        handleHyp(txt, gen);
        // 定稿请求还挂着：先看尾巴有没有没解的音频，解完再定稿（否则会漏掉最后几个字）
        if (S.needFinalize) finalizeStream(false);
        else pumpStream();                           // 解完立刻接下一口，别等下一个音频回调
      })
      .catch(function (err) {
        S.streamBusy = false;
        dbg('error', String(err && err.message || err));
        if (err && err.kind === 'offline') handleAsrError(err);
        if (S.needFinalize) finalizeStream(true);
      });
  }

  /* 前缀确认（LocalAgreement-2）：只提交相邻两次假设的公共前缀，已确认文字只增不改 */
  function handleHyp(txt, gen) {
    if (gen !== S.streamGen) return;                 // 已开新问题：过期结果丢弃
    var h = E.cleanText(txt || '');
    if (!h) return;
    if (isGhost(h)) { S.prevHyp = ''; return; }
    // 只有「超长硬切段」才存在音频重叠，这时才需要裁掉开头重复的字
    if (S.needOverlapTrim && !S.prevHyp && S.committed) {
      S.needOverlapTrim = false;
      var cut = trimOverlap(S.committed, h);
      if (cut !== h) {
        h = E.cleanText(cut);
        if (!h) return;
      }
    }
    var l = E.lcpLen(S.prevHyp, h);                  // 与上次假设的公共前缀 = 已稳定的部分
    if (!S.prevHyp) {
      // 新音频段的第一份假设：没有可比的前缀，直接作为本段起点（窗口很短、边界干净）
      if (h.length > S.segText.length) S.segText = h;
    } else if (l > S.segText.length) {
      S.segText = h.slice(0, l);
    } else if (l < 2 && h.length >= (S.segText || '').length + 3) {
      // 两次假设几乎毫无公共前缀，且新的这句明显更长：前一句其实是幻觉/残句，
      // 直接采用最新的假设，否则错误的一小句会把整段文字钉死（后面再准也接不上）。
      S.segText = h;
      dbg('rehyp', h.slice(0, 12));
    }
    S.prevHyp = h;
    S.streamLastAt = performance.now();
    // 上一问已定稿：这一句是新的一问，还是同一问被打断后继续？
    // 是新的一问就把上一问的文字摘掉 —— 否则问题框会变成「上一问 + 这一问」的拼接。
    if (S.qPendingTurn && (S.segText || '').length >= 3) {
      S.qPendingTurn = false;
      var prevQ = S.committed || '';
      if (prevQ && E.isNewTurn(prevQ, S.segText, S.lastGapMs)) {
        S.committed = '';
        S.streamMatched = false; S.everFinalized = false;
        S.finalizedLen = 0; S.streamMatchLen = 0;
        S.lastFinalText = ''; S.needOverlapTrim = false;
        // 问题框里先留着上一问，等这一问匹配上了再整块换掉（不闪空白、不显示半截新句）
        S.qPin = !!($('questionInput').value || '').trim();
        dbg('newturn', prevQ.slice(-8) + ' → ' + S.segText.slice(0, 8));
      }
    }
    // 定稿后文字又长出了新内容（对方停顿后又接着问）：解除定稿标记，
    // 让下一次停顿能再定稿一次，匹配到更完整的问题。
    // 自动定稿后文字又长出新内容：解除定稿标记，等下次停顿再定稿一次。
    // 但用户手动改过问题（manualLock）时不解锁——那时要以他写的为准，
    // 直到下一问开始（resetStreamState）或他按 Esc 主动交还。
    if (!S.manualLock && S.streamMatched &&
        questionText().length > (S.finalizedLen || 0)) {
      S.streamMatched = false;
    }
    paintStream();
  }

  /* 把当前问题实时画到「转写区 + 问题框 + 候选卡」 */
  function paintStream() {
    // 待判定期间只显示「新这一句」，不要先把上一问拼上去闪一下
    var t = S.qPendingTurn ? (S.segText || '') : questionText();
    if (!t) return;
    appendTranscript(t, false);                     // 转写区随说随长（滚动行）
    // 问题框「粘住」上一问（qPin）：下一问还在听的过程中，只往转写区里长，
    // 既不清空问题框、也不拿半截新句子去逐字覆盖、先不换卡；
    // 等这一问说完定稿、真的匹配上了，问题框和卡片再一起整块换掉（见 finalizeStream）。
    if (S.qPin) {
      if (t.length >= 2) $('matchInfo').textContent = '正在听下一问…（说完自动换）';
      return;
    }
    // 用户手动改过问题（并回车匹配）时，问题框以他改的字为准，不被识别文字立刻盖掉
    if (!S.manualLock) setQuestionValue(t);
    // 已定稿且没有新内容：保持定稿后的匹配信息，别被刷回「识别中」
    if (S.streamMatched) return;
    if (t.length - (S.streamMatchLen || 0) < 3) return;   // 每多 3 个字才重算，避免抖动
    S.streamMatchLen = t.length;
    matchQuestion(t, { live: true });               // 边说边出候选（不定稿）
  }

  /* 定稿：停顿后把当前问题正式匹配一次（计时 / 兜底生成在这里发生）
     force=false 时若还有没解码的音频尾巴，先补解一次再定稿，免得丢掉最后几个字。 */
  function finalizeStream(force) {
    var p = S.pcm;
    // 还有解码在飞：等它回来再定稿，否则会用「半截文本」去匹配（问题还没说完就跳卡）
    if (!force && S.streamBusy) { dbg('fin', 'wait-busy'); S.needFinalize = true; return; }
    if (!force && p && !S.streamBusy && p.len - S.decodeAt > p.rate * 0.3) {
      dbg('fin', 'wait-tail');
      S.needFinalize = true;
      pumpStream(true);
      return;
    }
    S.needFinalize = false;
    // 不管这一次的文字出来没出来，先把音频窗口切到「语音结束处」。
    // 文字可能还在解码（慢一两拍），但音频不能继续往里堆 —— 堆进去了，下一个问题
    // 就会跟这一问的旧音频被同一个窗口解出来，问题框出现「上一问 + 这一问」的拼接。
    if (p && S.cutAt > 0 && S.cutAt <= p.len) {
      dbg('cut', (S.segStart / p.rate).toFixed(1) + '→' + (S.cutAt / p.rate).toFixed(1));
      S.segStart = S.cutAt;
      if (S.decodeAt < S.cutAt) S.decodeAt = S.cutAt;
      S.cutAt = 0;
      S.didCut = true;
    }
    var cutDone = S.didCut;
    // 定稿时把最后一次完整假设也用上（它比「已确认部分」更靠后，整段质量最好）
    var h = S.prevHyp || '';
    if (h && h.length > (S.segText || '').length &&
        E.lcpLen(S.segText || '', h) >= (S.segText || '').length) {
      S.segText = h;
    }
    var q = questionText();
    // 用户接管了问题框（正在自己写问题）：照常把这一句落进转写区，
    // 但不回填问题框、不换卡、不计时，等他按回车给出结论。
    if (S.qHold) {
      if (q && q.length >= 2 && q !== S.lastFinalText) {
        S.lastFinalText = q;
        appendTranscript(q, true);
      }
      S.didCut = false;
      return;
    }
    if (!q || q.length < 2 || S.streamMatched) { dbg('fin', 'skip q=' + q + ' m=' + S.streamMatched); return; }
    var again = S.everFinalized;                    // 同一问的第 2 次及以后定稿
    S.streamMatched = true; S.everFinalized = true;
    S.finalizedLen = q.length;
    appendTranscript(q, true);                      // 落一行最终文本，便于事后回看
    setQuestionValue(q, true);                      // 新问题定稿并匹配 → 整块换掉（不经过空白）
    // 定稿即一段结束：文字并入 committed，音频窗口从当前位置重开。
    // 下一句只解新音频 → 单次解码始终很短、出字快；文字继续累积不清空。
    S.committed = q; S.segText = ''; S.prevHyp = '';
    // 切点之后可能又解出过一点音频：下一段假设开头若回抄了这一问的结尾，裁掉
    S.needOverlapTrim = true;
    S.qPendingTurn = true;                           // 下一句新话要判断是不是新的一问
    if (p && !cutDone) {                             // 没切过（无停顿信息）→ 退回缓冲末尾
      S.segStart = p.len; S.decodeAt = p.len;
    }
    S.didCut = false;
    if (p) dbg('commit', 'seg=' + (S.segStart / p.rate).toFixed(1) + ' len=' + (p.len / p.rate).toFixed(1) + ' q=' + q.slice(0, 10));
    if (S.settings.followUp && S.currentCard && E.detectFollowUp(q)) {
      nextBullet();
      $('matchInfo').textContent = '追问 · 沿用当前卡片';
      toast('识别为追问，已跳到下一条要点');
      return;
    }
    if (!S.settings.autoMatch) {
      $('matchInfo').textContent = '已捕获，点「立即匹配」或按 Enter';
      return;
    }
    // 追问补句会再定稿一次：这时别再重置计时、也别重复调大模型
    matchQuestion(q, { noTimer: again, noGen: again });
  }

  /* 清空流式听写的累积状态（文本 + 音频缓冲 + 代号） */
  function resetStreamState(clearInput) {
    S.committed = ''; S.segText = ''; S.prevHyp = '';
    S.segStart = 0; S.decodeAt = 0; S.streamBusy = false; S.needFinalize = false;
    S.needOverlapTrim = false;
    S.streamGen++; S.streamMatched = false; S.everFinalized = false;
    S.manualLock = false; S.pipEdit = null; S.qHold = false; S.lastFinalText = ''; S.pipSearch = false;
    S.qPin = false;
    S.qPendingTurn = false; S.lastGapMs = 0; S.cutAt = 0; S.lastSpeechLen = 0; S.didCut = false;
    S.streamMatchLen = 0; S.lastSpeechEnd = 0; S.streamLastAt = 0;
    S.liveText = ''; S.liveUtterance = ''; S.liveEmitted = ''; S.livePrevHyp = '';
    S.lastWhisper = ''; S.utterance = '';
    clearTimeout(S.settleTimer);
    if (S.pcm) {
      S.pcm.blocks = []; S.pcm.len = 0; S.pcm.speaking = false;
      S.pcm.lastSpeech = 0; S.pcm.liveBytesSent = 0;
    }
    S.asrQueue = [];
    if (S.interimLine) { S.interimLine.remove(); S.interimLine = null; }
    if (clearInput !== false) setQuestionValue('');
  }

  /* 新一次开口：只判断「是不是新问题」，不再动音频窗口。
     窗口的重开统一放在定稿里做（见 finalizeStream 末尾），避免两套边界互相打架。 */

  /* 新问题：清空音频缓冲与文本，让下一句从零开始「逐字长出来」。
     唯一例外是问题框：里面的上一问不清空（否则看到一半答案、问题就被刷成空白），
     先「粘住」着，等下一问真的匹配上了再整块换掉；用户点一下框可立即清空重打。 */
  function startNewQuestion() {
    var keep = ($('questionInput').value || '').trim();
    resetStreamState(false);          // 不传 true：别清问题框
    S.qPin = !!keep;                  // 有上一问就粘住，匹配成功后自动替换
  }

  /* 从累积缓冲里裁掉首尾静音（仅关闭流式听写时的旧路径使用） */
  function sliceSpeech(p) {
    if (!p.len) return null;
    var merged = new Float32Array(p.len), off = 0;
    p.blocks.forEach(function (b) { merged.set(b, off); off += b.length; });
    var th = p.vadThresh * 0.7;              // 略放宽，接得住偏轻的语音
    var first = -1, last = -1;
    for (var i = 0; i < merged.length; i++) {
      if (Math.abs(merged[i]) > th) { if (first < 0) first = i; last = i; }
    }
    if (first < 0) return null;
    if (last - first < p.rate * 0.25) return null;   // 不足 0.25s 语音，别送（易幻觉）
    var pad = Math.round(p.rate * 0.12);
    return merged.subarray(Math.max(0, first - pad), Math.min(merged.length, last + pad));
  }

  /* 实时 PCM 回调：
     - 流式听写（默认）：不等静音，持续把新增音频增量送转写，文字只追加；
       静音只用于「定稿」，长静默后的再次开口判定为新问题。
     - 关闭流式时：退回旧的 VAD 端点切分（整段送模型）。 */
  function onPcmChunk(chunk) {
    if (!S.running || S.paused || !S.pcm) return;
    var p = S.pcm;
    var wasSpeaking = p.speaking;
    p.blocks.push(chunk);
    p.len += chunk.length;
    var sum = 0;
    for (var i = 0; i < chunk.length; i++) { var v = chunk[i]; sum += v * v; }
    var rms = Math.sqrt(sum / chunk.length);
    setLevel(rms);
    var now = performance.now();
    var vadMs = Number(S.settings.vadSilence) || 700;
    var useStream = S.settings.stream !== false;

    if (rms > p.vadThresh) {
      if (!wasSpeaking) {
        // gap 从「最后一次发声」算起，而不是从「检测到停顿」算起：
        // 检测本身要等 vadMs 才触发，用它算会把真实停顿少算 0.7s。
        var gap = p.lastSpeech ? (now - p.lastSpeech) : 0;
        S.lastGapMs = gap;                           // 新一问/同一问的判定依据
        if (useStream && S.everFinalized && gap >= (Number(S.settings.newQSilence) || 3200)) {
          startNewQuestion();                      // 上一问已定稿且停顿够久 → 新问题
        } else if (useStream && !S.segText && !S.streamBusy) {
          // 这一窗里还没解出任何字（等于窗口开头全是静音）：把起点直接挪到这一口语音上。
          // 少喂静音既不容易出「请留意…」这类幻觉，解码也更快。
          var pad = Math.round(p.rate * 0.15);
          S.segStart = Math.max(0, p.len - chunk.length - pad);
          if (S.decodeAt < S.segStart) S.decodeAt = S.segStart;
        }
        if (!useStream && !questionText()) {
          S.liveText = ''; S.liveUtterance = ''; S.liveEmitted = ''; S.livePrevHyp = '';
          S.lastWhisper = ''; S.liveBusy = false; p.liveBytesSent = 0; S.liveGen++;
        }
      }
      p.speaking = true;
      p.lastSpeech = now;
      S.lastSpeechLen = p.len;                      // 记下「真正说完」的位置
    }

    if (useStream) {
      pumpStream();                                // 有新增音频就送，完全不等静音
      if (p.speaking && (now - p.lastSpeech) >= vadMs) {
        p.speaking = false;
        S.lastSpeechEnd = now;
        // 切点取「最后一帧有声」的位置，而不是当前缓冲末尾：中间那 1s 静音不该留在窗口里，
        // 否则下一个问题会跟这段旧音频一起被解码，两个问题就拼成一句话。
        S.cutAt = S.lastSpeechLen || p.len;
        dbg('pause', ((now - p.lastSpeech) | 0) + 'ms|' + questionText());
        finalizeStream();                          // 停顿 → 定稿匹配
      }
      // 缓冲上限 60s（文本保留），防止长会话里内存/耗时膨胀
      if (p.len >= p.rate * 60) {
        p.blocks = []; p.len = 0;
        S.segStart = 0; S.decodeAt = 0; S.prevHyp = '';
        S.lastSpeechLen = 0; S.cutAt = 0;
      }
      return;
    }

    /* ---- 以下为关闭「流式听写」时的旧路径：VAD 端点切分 ---- */
    if (p.speaking && !S.liveBusy && S.settings.live !== false) {
      var newBytes = p.len - p.liveBytesSent;
      if (newBytes >= p.rate * 0.7 && p.len < p.rate * 4 && (now - p.lastSpeech) <= 300) {
        var segL = sliceSpeech(p);
        if (segL && segL.length >= p.rate * 0.3) {
          S.liveBusy = true;
          p.liveBytesSent = p.len;
          pumpLive(floatToWav(segL, p.rate));
        } else {
          p.liveBytesSent = p.len;
        }
      }
    }
    if (p.speaking && (now - p.lastSpeech) >= vadMs) {
      flushSegment();
      return;
    }
    if (p.len >= p.target) flushSegment();
  }

  function pumpLive(blob) {
    var gen = S.liveGen;
    transcribeBlob(blob).then(function (txt) {
      if (gen !== S.liveGen) return;            // 已切到新句子或已最终定稿：过期结果丢弃
      S.liveBusy = false;
      handleLiveText(txt, gen);
    }).catch(function () {
      if (gen !== S.liveGen) return;
      S.liveBusy = false;                        // 单次失败不阻塞，下一段再试
    });
  }

  /* 一眼就是假的转写：静音幻觉台词（请在下方留言评论…）、提示词回声
     （这些问题是关于…的问题）、复读（请留意,请留意,请留意…）。
     三处过滤共用同一个判断，避免某条链路漏掉某一类。 */
  function isGhost(t) {
    return !t || E.looksLikeHallucination(t) || E.looksLikePromptEcho(t) || E.looksLikeLoop(t);
  }

  function handleLiveText(txt, gen) {
    if (gen !== S.liveGen) return;
    var t = E.cleanText(txt || '');
    if (isGhost(t)) return;                          // 空 / 幻觉 / 回声 / 复读：丢弃，不显示
    // 仅在「上一次假设」与「本次假设」的公共前缀上提交，保证已显示文本单调；
    // 末 1 个字留作「不确定尾巴」，避免把可能被改写的尾字提前锁死。
    var l = E.lcpLen(S.livePrevHyp, t);
    var commitLen = l > 0 ? l - 1 : 0;
    if (commitLen > S.liveEmitted.length) S.liveEmitted = t.slice(0, commitLen);
    S.livePrevHyp = t;
    // 显示 = 已确认前缀 + 当前这次的不稳定尾巴（尾巴不参与已确认，随时可被改写）
    var display = S.liveEmitted;
    if (t.length > display.length && E.lcpLen(display, t) >= display.length) {
      display = display + t.slice(display.length);
    }
    if (display.length < 2) return;
    S.liveUtterance = display;
    appendTranscript(display, false);            // 逐字显示在转写区
    setQuestionValue(display);                   // 当前问题框同步预览（识别中，用户正在改则不写）
    matchQuestion(display, { live: true });      // 边说边匹配，候选卡片实时刷新
  }

  /* 实时 PCM 回调：累积音频块，用 VAD 判定一句话是否说完。
     - 检测到语音(rms>阈值)即开始「实时逐字识别」：边说边把已说的整段送模型、边匹配；
     - 末段静音超过 vadSilence 才做句末权威定稿（整段转写 + 最终匹配 + 计时）；
     - 句子边界准了，问题匹配才不会被半句/多句污染，也顺带提速（静音不送）。 */
  
  async function startPcmCapture(streams) {
    var ctx = ensureLevelContext();
    if (!ctx) throw new Error('当前环境不支持 Web Audio，无法采集音频。请用 Chrome / Edge 的真实浏览器窗口打开。');
    var tracks = [];
    streams.forEach(function (s) { s.getAudioTracks().forEach(function (t) { tracks.push(t); }); });
    if (!tracks.length) throw new Error('音源里没有音频轨道，请重新选择标签页并勾选「分享标签页音频」。');
    var rate = ctx.sampleRate || 48000;
    var sink = ctx.createGain();
    sink.gain.value = 0;
    sink.connect(ctx.destination);
    var node = null, mode = '';
    if (ctx.audioWorklet && window.AudioWorkletNode && ctx.audioWorklet.addModule) {
      try {
        var modUrl = URL.createObjectURL(new Blob([PCM_WORKLET_CODE], { type: 'application/javascript' }));
        await ctx.audioWorklet.addModule(modUrl);
        try { URL.revokeObjectURL(modUrl); } catch (e) { /* 忽略 */ }
        node = new AudioWorkletNode(ctx, 'itp-pcm-tap', {
          numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1]
        });
        node.port.onmessage = function (ev) { onPcmChunk(new Float32Array(ev.data)); };
        mode = 'AudioWorklet';
      } catch (e) { node = null; }
    }
    if (!node) {
      node = ctx.createScriptProcessor(4096, 1, 1);
      node.onaudioprocess = function (ev) { onPcmChunk(new Float32Array(ev.inputBuffer.getChannelData(0))); };
      mode = 'ScriptProcessor';
    }
    var sources = [];
    tracks.forEach(function (t) {
      try {
        var src = ctx.createMediaStreamSource(new MediaStream([t]));
        src.connect(node);
        sources.push(src);
      } catch (e) { /* 单路失败不阻断其它路 */ }
    });
    node.connect(sink);
    S.pcm = {
      blocks: [], len: 0, rate: rate,
      target: Math.max(6000, Math.round(rate * (Number(S.settings.chunk) || 18000) / 1000)),
      speaking: false, lastSpeech: 0, vadThresh: 0.012, peak: 0, liveBytesSent: 0,
      node: node, sources: sources, sink: sink, mode: mode
    };
    return mode;
  }

  async function startWhisperEngine(streams) {
    S.asrQueue = []; S.asrBusy = false; S.lastWhisper = '';
    var mode = await startPcmCapture(streams);
    setEngineStatus('本地 Whisper · ' + mode + ' · WAV 分片转写中');
  }

  /* ---------------- 启停 ---------------- */

  async function startAll() {
    if (S.running) return;
    var engine = $('engineSel').value;
    // 旧版在这里硬拦：状态没刷新就完全点不动。现在改成「提示 + 悄悄重探 + 放行」，
    // 真正的连接判断交给 transcribeBlob 的错误分类，避免服务明明起着却被挡住。
    if (engine === 'whisper' && S.serviceOk === false) {
      showServiceHelp(true, 'offline');
      checkService(false, true);
      toast('上次检测服务未连接，已重新检测并继续启动。现场麦克风可点「改用浏览器实时识别」；线上会议请按上方命令启动服务。', 5000);
    }
    ensureLevelContext();   // 用户手势的同步栈内解锁 AudioContext
    resetStreamState(false); // 新一轮收音：清空上一轮的流式缓冲（保留输入框里手动填的内容）
    try {
      var streams = await acquireStream();
      if (engine === 'browser') startBrowserEngine(streams);
      else await startWhisperEngine(streams);
    } catch (err) {
      toast(explainCaptureError(err), 6000);
      cleanupAudio();
      setEngineStatus('启动失败 · ' + (err && err.name ? err.name : '未取得音源'));
      return;
    }
    S.running = true;
    S.paused = false;
    $('btnStart').disabled = true;
    $('btnPause').disabled = false;
    $('btnStop').disabled = false;
    $('btnPause').textContent = '暂停';
    setStatus('聆听中', true, '正在收音 · 所有处理都在本机');
  }

  function togglePause() {
    if (!S.running) return;
    S.paused = !S.paused;
    $('btnPause').textContent = S.paused ? '继续' : '暂停';
    if (S.recognition) {
      try { S.paused ? S.recognition.stop() : S.recognition.start(); } catch (e) { /* 忽略 */ }
    }
    if (S.paused) {
      if (S.pcm) { S.pcm.blocks = []; S.pcm.len = 0; S.pcm.speaking = false; S.pcm.lastSpeech = 0; }
      S.asrQueue = [];
      // 暂停时把已收到的音频作废，继续后从零累积，避免把暂停前后的音频拼在一起
      S.segStart = 0; S.decodeAt = 0; S.prevHyp = ''; S.streamGen++; S.needFinalize = false;
    }
    setStatus(S.paused ? '已暂停' : '聆听中', !S.paused, S.paused ? '已暂停收音' : '正在收音 · 所有处理都在本机');
    setEngineStatus(S.paused ? '已暂停' : '聆听中');
  }

  function cleanupAudio() {
    S.srToken++;   // 让旧识别实例的延时重启 / onresult 全部失效
    try { if (S.recognition) { S.recognition.onend = null; S.recognition.stop(); } } catch (e) { /* 忽略 */ }
    try { if (S.recorder && S.recorder.state !== 'inactive') S.recorder.stop(); } catch (e) { /* 忽略 */ }
    if (S.pcm) {
      try {
        if (S.pcm.node) {
          if (S.pcm.node.port) S.pcm.node.port.onmessage = null;
          S.pcm.node.onaudioprocess = null;
          S.pcm.node.disconnect();
        }
        S.pcm.sources.forEach(function (s) { try { s.disconnect(); } catch (e) { /* 忽略 */ } });
        S.pcm.sink.disconnect();
      } catch (e) { /* 忽略 */ }
      S.pcm = null;
    }
    S.asrQueue = []; S.asrBusy = false;
    if (S.loopAudio) { try { S.loopAudio.pause(); S.loopAudio.srcObject = null; } catch (e) { /* 忽略 */ } }
    S.streams.forEach(function (s) { s.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* 忽略 */ } }); });
    if (S.audioCtx) { try { S.audioCtx.close(); } catch (e) { /* 忽略 */ } }
    S.recognition = null; S.recorder = null; S.loopAudio = null;
    S.audioCtx = null; S.streams = []; S.lastWhisper = '';
  }

  function stopAll() {
    S.running = false; S.paused = false;
    clearTimeout(S.settleTimer);
    cleanupAudio();              // 会停掉所有轨道，共享随之结束
    releaseTabStream(false);     // 复位音源 UI，下次需重新选一次
    $('btnStart').disabled = false;
    $('btnPause').disabled = true;
    $('btnStop').disabled = true;
    $('btnPause').textContent = '暂停';
    setStatus('已停止', false, '就绪');
    setEngineStatus('引擎已停止');
  }

  /* ---------------- 悬浮画中画 ---------------- */

  var PIP_CSS = [
    '*{box-sizing:border-box}',
    'body{margin:0;background:#ffffff;color:#111827;font-family:-apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;font-size:13px;line-height:1.6;overflow:hidden}',
    '.wrap{height:100vh;display:flex;flex-direction:column;padding:12px 14px;gap:8px}',
    '.top{display:flex;align-items:center;gap:8px;border-bottom:1px solid #e4e7ec;padding-bottom:8px}',
    '.dot{width:7px;height:7px;border-radius:50%;background:#0f766e;flex:none}',
    '.dot.off{background:#8a94a3}',
    '.label{font-size:12px;color:#4b5563;font-weight:600}',
    '.tm{margin-left:auto;font-size:17px;font-weight:600;font-variant-numeric:tabular-nums}',
    '.q{font-size:12px;color:#8a94a3;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.qbox{flex:none}',
    '.qin{width:100%;font:inherit;font-size:12px;color:#4b5563;background:#fafbfc;border:1px solid #e4e7ec;border-radius:6px;padding:5px 8px;outline:none;text-overflow:ellipsis}',
    '.qin::placeholder{color:#a6adba}',
    '.qin:focus{border-color:#bcd4ff;background:#fff;box-shadow:0 0 0 2px rgba(37,99,235,.10)}',
    '.title{font-size:16px;font-weight:600;line-height:1.4;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
    '.list{flex:1;overflow-y:auto;display:flex;flex-direction:column;gap:6px;padding:2px 0}',
    '.it{display:flex;gap:8px;padding:8px 10px;border:1px solid #e4e7ec;border-radius:8px;cursor:pointer;line-height:1.5;font-size:14px}',
    '.it.active{background:#eef4ff;border-color:#bcd4ff}',
    '.it.done{opacity:.42}',
    '.n{flex:none;width:18px;height:18px;border-radius:5px;background:#fafbfc;border:1px solid #e4e7ec;color:#8a94a3;font-size:11px;display:flex;align-items:center;justify-content:center;margin-top:2px}',
    '.it.active .n{background:#2563eb;color:#fff;border-color:#2563eb}',
    '.blur .t{filter:blur(6px)}',
    '.it.quick{font-size:12px;color:#4b5563;padding:6px 10px}',
    '.it.quick .n{background:#eef4ff;border-color:#cfe0ff;color:#1d4ed8}',
    '.it.hit{font-size:12px;color:#4b5563;padding:7px 10px;align-items:flex-start}',
    '.it.hit .n{margin-top:1px}',
    '.snip{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;margin-top:2px;font-size:11px;color:#8a94a3;line-height:1.5}',
    '.snip mark{background:#fff1bf;color:#8a5a00;padding:0 1px;border-radius:2px}',
    '.tag-a{display:inline-block;font-size:9px;line-height:1.5;padding:0 4px;margin-left:5px;border-radius:4px;background:#eef4ff;color:#2563eb;font-weight:600;vertical-align:1px}',
    '.grp{font-size:11px;color:#8a94a3;padding:2px 2px 0}',
    '.foot{border-top:1px solid #e4e7ec;padding-top:8px;display:flex;gap:5px;align-items:center;flex-wrap:wrap}',
    '.tab,.fbtn{font-size:11px;padding:3px 8px;border:1px solid #e4e7ec;border-radius:6px;background:#fff;color:#4b5563;cursor:pointer;max-width:150px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.tab.active{background:#eef4ff;border-color:#bcd4ff;color:#1d4ed8}',
    '.fbtn{max-width:none}',
    '.detail{flex:1;overflow-y:auto;border:1px solid #e4e7ec;border-radius:8px;padding:12px 14px;font-size:14px;line-height:1.9;background:#fafbfc;white-space:pre-wrap}',
    '.answer{flex:0 0 auto;max-height:42%;overflow-y:auto;border:1px solid #dbe6f8;border-radius:8px;background:#f5f9ff;padding:9px 11px;font-size:13px;line-height:1.75;white-space:pre-wrap;color:#243b5e}',
    '.answer .lab{display:block;font-size:10px;font-weight:600;color:#2563eb;letter-spacing:.5px;margin-bottom:3px}',
    // AI 块用绿色，和上面那块蓝色的「完整回答」一眼分得开：蓝的是你自己写的，绿的是模型补的
    '.ai{flex:0 0 auto;max-height:38%;overflow-y:auto;border:1px solid #cfe9d6;border-radius:8px;background:#f1faf4;padding:9px 11px;font-size:13px;line-height:1.7;color:#1f3a28}',
    // 要点 + 完整回答 + AI 三块同时在（AI 排在完整回答下面）时，按 1:1.4:1.3 分高度：
    // 两个 max-height 加起来本来能吃掉整屏（要点被压成 0 高、一个字都看不见），
    // 所以三块都要能收缩、又都得留住几行；完整回答是你要念的那份，份额比 AI 略多。
    '.wrap.hasai .list{flex:1 1 0;min-height:54px}',
    '.wrap.hasai .answer{flex:1.4 1 0;max-height:42%}',
    '.wrap.hasai .ai{flex:1.3 1 0;max-height:46%}',
    // 窗口被拉到 380 高以下时，要点最小高度会吃掉整块空间，先让给「完整回答 + AI」
    '@media (max-height:380px){.wrap.hasai .list{min-height:0}}',
    '.ai .lab{display:block;font-size:10px;font-weight:600;color:#15803d;letter-spacing:.5px;margin-bottom:3px}',
    '.ai .aitxt{white-space:pre-wrap}',
    '.ai.typing .aitxt::after{content:"▍";margin-left:1px;color:#15803d;animation:itp-caret 1s steps(1) infinite}',
    '@keyframes itp-caret{0%,50%{opacity:1}50.01%,100%{opacity:0}}',
    '.ai .wait{color:#6b8577}',
    '.ai.err{border-color:#f3c9c4;background:#fef5f4;color:#a5352c}',
    '.ai.err .lab{color:#a5352c}',
    '.hint{margin-left:auto;font-size:11px;color:#8a94a3}',
    '.warn{font-size:12px;color:#8a94a3;padding:16px;text-align:center;line-height:1.8}'
  ].join('');

  function setFloatStatus(text) {
    var el = $('footPip');
    if (el) el.textContent = '悬浮窗：' + text;
  }

  /* Chrome 会把宿主页面的样式复制进画中画窗口，且顺序不确定。
     每次同步都把我们的 style 移到 head 末尾，确保不被覆盖。 */
  function ensurePipStyle(d) {
    if (!d || !d.head) return;
    var s = d.getElementById('itp-pip-style');
    if (!s) {
      s = d.createElement('style');
      s.id = 'itp-pip-style';
      s.textContent = PIP_CSS;
    }
    d.head.appendChild(s);
  }

  function onPipClosed() {
    S.pipWin = null; S.pipMode = ''; S.lastPipSig = '';
    S.pipComposing = false;
    setFloatStatus(S.dockOpen ? '页内悬浮 · 已打开' : '未打开');
  }

  function onPipClick(ev) {
    var t = ev.target;
    if (!t || !t.closest) return;
    var it = t.closest('.it[data-i]');
    if (it) { setBullet(Number(it.dataset.i)); return; }
    var qi = t.closest('.it[data-q]');
    if (qi) { pickFromHit(qi); syncPip(true); return; }
    var tab = t.closest('.tab[data-i]');
    if (tab) { selectResult(Number(tab.dataset.i)); return; }
    var btn = t.closest('.fbtn');
    if (btn) {
      if (btn.dataset.a === 'detail') { S.pipDetail = !S.pipDetail; syncPip(true); }
      else if (btn.dataset.a === 'answer') { S.pipAnswer = !S.pipAnswer; syncPip(true); renderDock(true); }
      else if (btn.dataset.a === 'close') closePip();
    }
  }

  function initPipDocument(win) {
    var d = win.document;
    if (!d) throw new Error('无法访问窗口文档');
    if (!d.body) {
      d.open();
      d.write('<!DOCTYPE html><html><head></head><body></body></html>');
      d.close();
    }
    d.title = '提词器 · 本机';
    ensurePipStyle(d);
    d.body.innerHTML = '<div class="wrap" id="wrap"></div>';
    try { d.body.style.margin = '0'; } catch (e) { /* 忽略 */ }
    d.body.addEventListener('click', onPipClick);
    d.addEventListener('keydown', onGlobalKey);
    win.addEventListener('pagehide', onPipClosed);
    win.addEventListener('beforeunload', onPipClosed);
    return d.getElementById('wrap');
  }

  function closePip() {
    if (S.pipWin) { try { S.pipWin.close(); } catch (e) { /* 忽略 */ } }
    onPipClosed();
  }

  /* 三级降级：画中画 → 普通弹窗 → 页内悬浮面板 */
  async function openPip() {
    if (S.pipWin && !S.pipWin.closed) { closePip(); return; }
    var win = null, mode = '';
    try {
      if (window.documentPictureInPicture && documentPictureInPicture.requestWindow) {
        win = await documentPictureInPicture.requestWindow({ width: 520, height: 400 });
        mode = '置顶小窗';
      }
    } catch (err) {
      console.warn('[提词器] 画中画不可用：', err && err.message);
    }
    if (!win) {
      try { win = window.open('', 'itp_pip', 'width=520,height=400,menubar=no,toolbar=no'); mode = '独立窗口'; }
      catch (err) { console.warn('[提词器] 弹窗失败：', err && err.message); }
    }
    if (!win) {
      openDock();
      toast('独立窗口被拦截，已改为页内悬浮面板', 4000);
      return;
    }
    try { initPipDocument(win); }
    catch (err) {
      try { win.close(); } catch (e) { /* 忽略 */ }
      openDock();
      toast('独立窗口初始化失败，已改为页内悬浮面板：' + err.message, 4200);
      return;
    }
    S.pipWin = win; S.pipMode = mode; S.lastPipSig = '';
    setFloatStatus(mode + ' · 已打开');
    syncPip(true);
    toast(mode + '已打开，拖到摄像头附近', 3200);
  }

  function pipDetailText(c) {
    if (!c) return '';
    return S.detailMode === 'short' ? (c.shortAnswer || '') : (c.detail || '');
  }

  /* 悬浮窗里的 AI 兜底答案。位置由调用方决定（见 syncPip / renderDock 里的 aiTop 判断）：
     屏幕上有卡就排在「完整回答」下面，只有一张卡都没有时才顶到最前面当主角。
     三种状态都在这里表达：生成中（转圈文案）、成功、失败（失败也要说清下一步）。 */
  function aiBlockHtml() {
    if (!S.aiOn) return '';
    var wait = S.generating;
    var body;
    if (wait) {
      // 已经出字了就显示已有的字（配光标），别再挂着「思考中」把进度浪费掉
      body = S.generated ? escapeHtml(S.generated)
        : '<span class="wait">本地大模型思考中，约 10–20 秒（首次加载模型更慢）</span>';
    } else if (S.genError) {
      body = escapeHtml(S.genError);
    } else {
      body = escapeHtml(S.generated || '');
    }
    if (!body) return '';
    return '<div class="ai' + (S.genError ? ' err' : '') + (wait ? ' typing' : '') + '">' +
      '<span class="lab">AI 兜底回答' + (wait ? ' · 生成中…' : '') + '</span>' +
      '<div class="aitxt">' + body + '</div></div>';
  }

  /* ---------------- 提词器里的搜索：题目 + 答案 ---------------- */

  /* 把命中的词标成 <mark>（先整体转义，再定位，避免 XSS） */
  function markHit(text, hit) {
    var e = escapeHtml(text || '');
    var h = escapeHtml(hit || '');
    if (!h) return e;
    var i = e.indexOf(h);
    if (i < 0) return e;
    return e.slice(0, i) + '<mark>' + h + '</mark>' + e.slice(i + h.length);
  }

  /* 用户正在提词器（小窗 / 页内悬浮）里打的搜索词；没在打字就返回空 */
  function floatQuery() {
    if (!S.pipSearch || S.pipEdit == null) return '';
    return E.cleanText(S.pipEdit);
  }

  function floatHits(q) {
    q = q == null ? floatQuery() : q;
    if (q.length < 2) return [];
    try { return E.searchAll(S.index, q, 8) || []; } catch (e) { return []; }
  }

  /* 点搜索结果里的一条：优先按卡片 id 取原题，避免同题不同卡时点错 */
  function hitCardQ(el) {
    var cid = el && el.dataset ? el.dataset.cid : '';
    if (!cid) return el.dataset.q;
    var hit = S.cards.filter(function (c) { return String(c.id) === cid; })[0];
    return hit ? hit.q : el.dataset.q;
  }

  /* 点搜索结果里的一条：先把这个说法记下来（下次同样说法直接置顶这张卡），再按原题匹配。
     等于你亲手教了它一次：识别得再脏，只要说法像，就会先给你这张卡。 */
  function pickFromHit(el) {
    var cid = el && el.dataset ? el.dataset.cid : '';
    var card = cid ? S.cards.filter(function (c) { return String(c.id) === cid; })[0] : null;
    var typed = floatQuery();
    if (card && typed) rememberPick(typed, card);
    commitQuestion(hitCardQ(el));
  }

  function hitItem(x, i) {
    var snip = x.snippet ? '<span class="snip">' + markHit(x.snippet, x.hitWord) + '</span>' : '';
    // 带答案片段的就标「答案」：说明这条是从回答正文里命中的
    var tag = x.snippet ? '<span class="tag-a">答案</span>' : '';
    return '<div class="it hit" data-cid="' + escapeHtml(String(x.card.id)) + '" data-q="' +
      escapeHtml(x.card.q) + '">' +
      '<span class="n">' + (i + 1) + '</span>' +
      '<span class="t">' + escapeHtml(x.card.q) + tag + snip + '</span></div>';
  }

  function hitListHtml(q, hits) {
    if (!hits.length) {
      return '<div class="warn">搜「' + escapeHtml(q) + '」没有命中。<br>' +
        '换个说法或只打关键词试试；清空后可以从高频题里点。</div>';
    }
    return '<div class="list">' + hits.map(hitItem).join('') + '</div>';
  }

  /* 提词器标题行：搜索时显示命中摘要 */
  function floatTitle(fq, hits, fallback) {
    if (hits == null) return fallback;
    if (!hits.length) return '搜「' + fq + '」· 没有命中';
    return '搜「' + fq + '」· ' + hits.length + ' 条（题目 + 答案）';
  }

  /* 打字时把重绘攒一下，避免每敲一个字就重建一次输入框 */
  var floatRefreshTimer = null;
  function queueFloatRefresh() {
    clearTimeout(floatRefreshTimer);
    floatRefreshTimer = setTimeout(function () {
      renderDock();
      syncPip();
    }, 240);
  }

  function syncPip(force) {
    if (S.dockOpen) renderDock();
    if (!S.pipWin || S.pipWin.closed) return;
    var d, wrap, edFocus = false, edSelA = 0, edSelB = 0;
    try {
      d = S.pipWin.document;
      ensurePipStyle(d);
      wrap = d.getElementById('wrap');
      if (!wrap) wrap = initPipDocument(S.pipWin);
      var tm = d.getElementById('ptm');
      if (tm) tm.textContent = $('timer').textContent;
      // 中文拼字过程中绝不能重绘（会打断输入法），这段时间只更时间
      var ed = d.getElementById('pq');
      if (ed && d.activeElement === ed) {
        if (S.pipComposing) return;
        edFocus = true;
        edSelA = ed.selectionStart || 0;
        edSelB = ed.selectionEnd || 0;
      }
    } catch (err) { return; }
    if (!wrap) return;

    var c = S.currentCard;
    var qRaw = S.pipEdit != null ? S.pipEdit : ($('questionInput').value || '');
    var q = qRaw || '等待提问';
    var detail = pipDetailText(c);
    var sig = JSON.stringify([
      q, c && c.id, c && c.bullets, S.activeBullet, S.doneBullets, S.hidden,
      S.results.map(function (r) { return r.card.id; }), S.activeResult,
      S.pipDetail, S.pipAnswer, detail, c ? null : S.quickList,
      S.running && !S.paused, S.detailMode,
      // AI 兜底答案是异步到的：不放进签名里，生成完成后小窗不会自己重绘
      S.aiOn, S.generating, S.generated, S.genError
    ]);
    if (!force && sig === S.lastPipSig) return;
    S.lastPipSig = sig;

    var answerBlock = (S.pipAnswer && detail && !S.pipDetail)
      ? '<div class="answer"><span class="lab">' +
        (S.detailMode === 'short' ? '精简版回答' : '完整推荐回答') + '</span>' +
        escapeHtml(detail) + '</div>'
      : '';
    var body;
    var fq = floatQuery();
    var hits = fq.length >= 2 ? floatHits(fq) : null;
    if (hits) {
      // 正在提词器里搜东西：题目 + 答案一起搜，边打边出
      body = hitListHtml(fq, hits);
    } else if (S.pipDetail && detail) {
      body = '<div class="detail">' + escapeHtml(detail) + '</div>';
    } else if (c && c.bullets && c.bullets.length) {
      body = '<div class="list' + (S.hidden ? ' blur' : '') + '">' + c.bullets.map(function (b, i) {
        var cls = 'it' + (i === S.activeBullet ? ' active' : (S.doneBullets.indexOf(i) !== -1 ? ' done' : ''));
        return '<div class="' + cls + '" data-i="' + i + '"><span class="n">' + (i + 1) +
          '</span><span class="t">' + escapeHtml(b) + '</span></div>';
      }).join('') + '</div>' + answerBlock;
    } else {
      body = '<div class="grp">题库速查 · 可搜题目和答案（共 ' + S.cards.length + ' 张）</div>' +
        '<div class="list">' + S.quickList.map(function (x, i) {
          return '<div class="it quick" data-q="' + escapeHtml(x.q) + '"><span class="n">' +
            (i + 1) + '</span><span class="t">' + escapeHtml(x.q) + '</span></div>';
        }).join('') + '</div>';
    }

    var tabs = S.results.map(function (r, i) {
      return '<button class="tab' + (i === S.activeResult ? ' active' : '') + '" data-i="' + i + '">' +
        (i + 1) + '. ' + escapeHtml(r.card.q) + '</button>';
    }).join('');
    var detailBtn = detail ? '<button class="fbtn" data-a="detail">' +
      (S.pipDetail ? '返回要点' : '全文') + '</button>' : '';
    var answerBtn = (detail && !S.pipDetail) ? '<button class="fbtn" data-a="answer">' +
      (S.pipAnswer ? '隐藏答案' : '显示答案') + '</button>' : '';
    // 正在搜题时列表是搜索结果的天下，别拿 AI 块挤掉它
    var aiHtml = hits ? '' : aiBlockHtml();
    // 有卡时 AI 兜底回答排在「完整回答」下面：先看你自己写的那份，再往下才是模型补的。
    // 连卡都没有（题库速查态）才顶到最前面——那时没有完整回答可排，
    // 底下又是一长串题目，放末尾得滚半天才看得见。
    var aiTop = !!aiHtml && !c;
    try { wrap.classList.toggle('hasai', !!aiHtml && !!c); } catch (e) { /* 忽略 */ }

    wrap.innerHTML =
      '<div class="top"><span class="dot' + (S.running && !S.paused ? '' : ' off') + '"></span>' +
      '<span class="label">提词器</span><span class="tm" id="ptm">' + $('timer').textContent + '</span></div>' +
      '<div class="qbox" title="点一下清空重打，回车匹配答案（Esc 放回原问题）">' +
      '<input class="qin" id="pq" type="text" spellcheck="false" autocomplete="off" ' +
      'placeholder="搜题目或答案：输入关键词回车匹配；点一下清空重打" value="' + escapeHtml(qRaw) + '">' +
      '</div>' +
      '<div class="title">' +
        escapeHtml(floatTitle(fq, hits, c ? c.q : '等待面试官提问')) + '</div>' +
      (aiTop ? aiHtml : '') +
      body +
      (aiTop ? '' : aiHtml) +
      '<div class="foot">' + tabs + detailBtn + answerBtn +
      '<button class="fbtn" data-a="close">关闭</button>' +
      '<span class="hint">↑↓ 要点 · 1/2/3 换卡</span></div>';

    // 小窗里的问题框：点一下直接清空重打；回车 = 用这句去匹配答案
    var pq = wrap.querySelector('#pq');
    if (pq) {
      pq.addEventListener('pointerdown', function () { beginQuestionEdit(pq); });
      pq.addEventListener('input', function () { S.pipEdit = pq.value; S.pipSearch = true; queueFloatRefresh(); });
      pq.addEventListener('keydown', onPipQuestionKey);
      pq.addEventListener('compositionstart', function () { S.pipComposing = true; });
      pq.addEventListener('compositionend', function () {
        S.pipComposing = false; S.pipEdit = pq.value; S.pipSearch = true; queueFloatRefresh();
      });
      pq.addEventListener('blur', function () {
        S.pipComposing = false;
        // 接管期间（点过并清空）必须保留空草稿，否则重绘会拿识别文字把它填满
        if (S.pipEdit === '' && !S.qHold) S.pipEdit = null;
      });
      // 刚才是用户在这个框里打字：重绘后把焦点和光标还给他
      if (edFocus) {
        pq.focus();
        try { pq.setSelectionRange(edSelA, edSelB); } catch (e) { /* 忽略 */ }
      }
    }
  }

  /* 小窗问题框的按键：Enter 匹配、Esc 放回原问题
     （中文输入法拼字过程中的 Enter 是选词，要放行） */
  function onPipQuestionKey(ev) {
    if (ev.isComposing || ev.keyCode === 229) return;
    if (ev.key === 'Enter') {
      ev.preventDefault();
      ev.stopPropagation();
      var v = this.value;
      this.blur();                 // 先失焦，否则下一次 syncPip 会因「正在编辑」跳过重绘
      commitQuestion(v);
      syncPip(true); renderDock(true);
    } else if (ev.key === 'Escape') {
      ev.preventDefault();
      ev.stopPropagation();        // 别让全局 Esc 顺手切隐私态
      if (!escQuestionEdit(this)) S.pipEdit = null;
      this.blur();
      syncPip(true);
    } else if (!this.value && ev.key >= '1' && ev.key <= '3') {
      // 空框时按 1/2/3：当成换备选卡，而不是往框里打个数字
      ev.preventDefault(); ev.stopPropagation();
      selectResult(Number(ev.key) - 1);
    }
  }

  /* 页内悬浮面板：在预览面板 iframe、Safari 等无法开独立窗口时的兜底 */
  function openDock() {
    S.dockOpen = true;
    $('dockPanel').hidden = false;
    S.lastDockSig = '';
    setFloatStatus('页内悬浮 · 已打开');
    renderDock();
  }
  function closeDock() {
    S.dockOpen = false;
    $('dockPanel').hidden = true;
    setFloatStatus(S.pipWin ? S.pipMode + ' · 已打开' : '未打开');
  }
  function renderDock(force) {
    if (!S.dockOpen) return;
    var c = S.currentCard;
    var q = S.pipEdit != null ? S.pipEdit : ($('questionInput').value || '');
    $('dockTimer').textContent = $('timer').textContent;
    var detail = pipDetailText(c);
    var sig = JSON.stringify([q, c && c.id, c && c.bullets, S.activeBullet,
      S.doneBullets, S.hidden, S.results.map(function (r) { return r.card.id; }),
      c ? null : S.quickList, S.pipAnswer, S.detailMode, detail, S.activeResult,
      S.aiOn, S.generating, S.generated, S.genError]);
    if (!force && sig === S.lastDockSig) return;
    S.lastDockSig = sig;
    // 正在输入时不要回写，否则光标会被顶到末尾；其余情况跟着识别结果走
    var dq = $('dockQ');
    if (dq && document.activeElement !== dq) dq.value = q;
    var fq = floatQuery();
    var hits = fq.length >= 2 ? floatHits(fq) : null;
    $('dockTitle').textContent = hits
      ? '搜索「' + fq + '」· ' + hits.length + ' 条（题目 + 答案）'
      : (c ? c.q : '题库速查 · 可搜题目和答案（共 ' + S.cards.length + ' 张）');
    var html;
    if (hits) {
      html = hits.length ? hits.map(hitItem).join('')
        : '<div class="grp">搜「' + escapeHtml(fq) + '」· 没有命中，换个说法或只打关键词</div>';
    } else if (c && c.bullets && c.bullets.length) {
      html = c.bullets.map(function (b, i) {
        var cls = 'it' + (i === S.activeBullet ? ' active' : (S.doneBullets.indexOf(i) !== -1 ? ' done' : ''));
        return '<div class="' + cls + '" data-i="' + i + '"><span class="n">' + (i + 1) +
          '</span><span class="t">' + escapeHtml(b) + '</span></div>';
      }).join('');
    } else {
      html = S.quickList.map(function (x, i) {
        return '<div class="it quick" data-q="' + escapeHtml(x.q) + '"><span class="n">' +
          (i + 1) + '</span><span class="t">' + escapeHtml(x.q) + '</span></div>';
      }).join('');
    }
    if (c && S.pipAnswer && detail) {
      html += '<div class="dock-answer"><span class="lab">' +
        (S.detailMode === 'short' ? '精简版回答' : '完整推荐回答') + '</span>' +
        escapeHtml(detail) + '</div>';
    }
    // 搜题时不挤占列表；有卡时 AI 排在「完整回答」下面，没卡（题库速查态）才摆最上面
    var aiBlk = (!hits && S.aiOn) ? aiBlockHtml() : '';
    if (aiBlk) { if (c) html += aiBlk; else html = aiBlk + html; }
    $('dockList').innerHTML = html;
    // 三块同时在时收紧完整回答和 AI 的高度，别把要点挤出可见区
    $('dockList').classList.toggle('hasai', !!(aiBlk && c));
    // 面板本身也放宽一点：要点 + 完整回答 + AI 三块叠起来比平时高，
    // 只留 62vh 会把最下面的 AI 块切掉半行（见 app.css 里的 #dockPanel.hasai）
    var dockEl = $('dockPanel');
    if (dockEl) dockEl.classList.toggle('hasai', !!(aiBlk && c));
    $('dockTabs').innerHTML = S.results.map(function (r, i) {
      return '<button class="tab' + (i === S.activeResult ? ' active' : '') + '" data-tab="' + i + '">' +
        (i + 1) + '. ' + escapeHtml(r.card.q) + '</button>';
    }).join('') + (c && detail ? '<button class="tab" data-a="answer">' +
      (S.pipAnswer ? '隐藏答案' : '显示答案') + '</button>' : '');
    var ab = $('dockTabs').querySelector('.tab[data-a="answer"]');
    if (ab) ab.onclick = function () { S.pipAnswer = !S.pipAnswer; renderDock(true); syncPip(true); };
  }

  function bindDockEvents() {
    var dock = $('dockPanel'), handle = $('dockHandle'), dragging = false, ox = 0, oy = 0;
    handle.addEventListener('mousedown', function (ev) {
      if (ev.target.tagName === 'BUTTON') return;
      var r = dock.getBoundingClientRect();
      dragging = true; ox = ev.clientX - r.left; oy = ev.clientY - r.top;
      dock.style.right = 'auto'; dock.style.bottom = 'auto';
      dock.style.left = r.left + 'px'; dock.style.top = r.top + 'px';
      ev.preventDefault();
    });
    document.addEventListener('mousemove', function (ev) {
      if (!dragging) return;
      dock.style.left = Math.max(0, Math.min(window.innerWidth - 120, ev.clientX - ox)) + 'px';
      dock.style.top = Math.max(0, Math.min(window.innerHeight - 40, ev.clientY - oy)) + 'px';
    });
    document.addEventListener('mouseup', function () { dragging = false; });
    $('btnDockClose').onclick = closeDock;
    $('dockList').addEventListener('click', function (ev) {
      var t = ev.target; if (!t || !t.closest) return;
      var it = t.closest('.it[data-i]');
      if (it) { setBullet(Number(it.dataset.i)); return; }
      var qi = t.closest('.it[data-q]');
      if (qi) { pickFromHit(qi); renderDock(true); syncPip(true); }
    });
    $('dockTabs').addEventListener('click', function (ev) {
      var b = ev.target.closest ? ev.target.closest('.tab') : null;
      if (b && !b.dataset.a) selectResult(Number(b.dataset.tab));
    });
    // 页内悬浮里的问题框：点一下直接清空重打，回车用新问题匹配，Esc 放回原问题
    var dq = $('dockQ');
    dq.addEventListener('pointerdown', function () { beginQuestionEdit(dq); });
    dq.addEventListener('input', function () { S.pipEdit = dq.value; S.pipSearch = true; queueFloatRefresh(); });
    dq.addEventListener('keydown', function (ev) {
      if (ev.isComposing || ev.keyCode === 229) return;
      if (ev.key === 'Enter') {
        ev.preventDefault();
        var v = dq.value;
        dq.blur();
        commitQuestion(v);
        renderDock(true); syncPip(true);
      } else if (ev.key === 'Escape') {
        ev.preventDefault();
        if (!escQuestionEdit(dq)) { S.pipEdit = null; dq.value = $('questionInput').value || ''; }
        dq.blur();
        renderDock(true);
      } else if (!dq.value && ev.key >= '1' && ev.key <= '3') {
        // 空框时按 1/2/3：换成「切换备选卡」，不是打了个数字
        ev.preventDefault();
        selectResult(Number(ev.key) - 1);
        renderDock(true); syncPip(true);
      }
      ev.stopPropagation();   // 别让全局快捷键（↑↓/空格/D）跟着动手
    });
  }

  /* ---------------- 卡片编辑 ---------------- */

  function openEditor(card, isNew) {
    S.editingId = card ? card.id : null;
    $('editorTitle').textContent = isNew ? '新增答题卡' : '编辑答题卡';
    $('edCat').value = card ? (card.cat || '') : '';
    $('edQ').value = card ? (card.q || '') : '';
    $('edKeys').value = card ? (card.keys || []).join('\n') : '';
    $('edBullets').value = card ? (card.bullets || []).join('\n') : '';
    $('edSecs').value = card ? (card.secs || 90) : 90;
    $('edJd').value = card ? (card.jd || '') : '';
    $('edDetail').value = card ? (card.detail || '') : '';
    $('edShort').value = card ? (card.shortAnswer || '') : '';
    $('btnDeleteCard').hidden = !!isNew;
    $('editorModal').hidden = false;
  }
  function closeEditor() { $('editorModal').hidden = true; S.editingId = null; }

  function saveEditor() {
    var q = $('edQ').value.trim();
    if (!q) { toast('示例问法不能为空'); return; }
    // 以原卡为底，保留导入时带来的完整回答等扩展字段
    var base = {};
    if (S.editingId) {
      var found = S.cards.find(function (c) { return c.id === S.editingId; });
      if (found) base = clone(found);
    }
    var obj = Object.assign(base, {
      id: S.editingId || ('u' + Date.now()),
      cat: $('edCat').value.trim() || '自定义',
      q: q,
      keys: $('edKeys').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean),
      bullets: $('edBullets').value.split('\n').map(function (s) { return s.trim(); }).filter(Boolean),
      secs: Math.max(10, Number($('edSecs').value) || 90),
      jd: $('edJd').value.trim(),
      detail: $('edDetail').value.trim(),
      shortAnswer: $('edShort').value.trim(),
      // 手改过的卡就是「你自己的卡」：把说法版本推到一个极大的值，
      // 以后题库再升级也不会用内置说法覆盖你手写的（见 migrateKeys）
      kv: 1e9
    });
    if (S.editingId) {
      var i = S.cards.findIndex(function (c) { return c.id === S.editingId; });
      if (i >= 0) S.cards[i] = obj; else S.cards.push(obj);
    } else {
      S.cards.push(obj);
    }
    saveCards();
    rebuildIndex();
    closeEditor();
    S.currentCard = obj;
    S.results = [{ card: obj, score: 0, confidence: '备' }];
    S.activeResult = 0; S.activeBullet = 0; S.doneBullets = [];
    renderCard();
    toast('已保存到本机题库');
  }

  function deleteCard() {
    if (!S.editingId) return;
    if (!confirm('确定删除这张答题卡？此操作不可撤销。')) return;
    S.cards = S.cards.filter(function (c) { return c.id !== S.editingId; });
    saveCards(); rebuildIndex(); closeEditor();
    toast('已删除');
  }

  function exportCards() {
    var blob = new Blob([JSON.stringify({ version: 1, cards: S.cards }, null, 2)], { type: 'application/json' });
    var a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = '我的面试答题卡.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 2000);
    toast('已导出，建议按岗位各存一份');
  }

  function importCards(file) {
    var fr = new FileReader();
    fr.onload = function () {
      try {
        var d = JSON.parse(fr.result);
        var arr = Array.isArray(d) ? d : d.cards;
        if (!Array.isArray(arr) || !arr.length) throw new Error('文件里没有 cards 数组');
        var clean = arr.filter(function (c) { return c && c.q; }).map(function (c, i) {
          var o = Object.assign({}, c, {
            id: c.id || ('i' + Date.now() + i),
            cat: c.cat || '导入', q: String(c.q),
            keys: Array.isArray(c.keys) ? c.keys.map(String) : [],
            bullets: Array.isArray(c.bullets) ? c.bullets.map(String) : [],
            secs: Number(c.secs) || 90
          });
          return o;
        });
        if (!clean.length) throw new Error('没有可用的卡片');
        var merge = confirm('点「确定」把这 ' + clean.length + ' 张追加到现有题库；\n点「取消」则替换整个题库。');
        S.cards = merge ? S.cards.concat(clean) : clean;
        S.learn = {};              // 题库变了，卡片 id 也可能变，学习记录一并作废
        saveLearn();
        saveCards(); rebuildIndex();
        S.lastPipSig = ''; S.lastDockSig = ''; syncPip(true);
        toast((merge ? '已追加 ' : '已替换为 ') + clean.length + ' 张卡片，共 ' + S.cards.length + ' 张', 3200);
      } catch (err) { toast('导入失败：' + err.message, 4000); }
    };
    fr.readAsText(file, 'utf-8');
  }

  /* ---------------- 设置 / 说明 ---------------- */

  function openSettings() {
    $('setAutoTimer').checked = S.settings.autoTimer;
    $('setAutoMatch').checked = S.settings.autoMatch;
    $('setFollowUp').checked = S.settings.followUp;
    $('setLoopback').checked = !!S.settings.loopback;
    $('setShowAnswer').checked = S.settings.showAnswer !== false;
    $('setPreferAnswered').checked = S.settings.preferAnswered !== false;
    $('setLive').checked = S.settings.stream !== false;
    $('setVadSilence').value = S.settings.vadSilence;
    $('setNewQ').value = S.settings.newQSilence;
    $('setChunk').value = S.settings.chunk;
    $('setFont').value = S.settings.font;
    $('setAutoGenerate').checked = !!S.settings.autoGenerate;
    $('setLlmProvider').value = S.settings.llmProvider || 'ollama';
    $('setLlmBase').value = S.settings.llmBase || 'http://127.0.0.1:11434';
    $('setLlmModel').value = S.settings.llmModel || '';
    $('settingsModal').hidden = false;
  }
  function saveSettingsFromUI() {
    S.settings.autoTimer = $('setAutoTimer').checked;
    S.settings.autoMatch = $('setAutoMatch').checked;
    S.settings.followUp = $('setFollowUp').checked;
    S.settings.loopback = $('setLoopback').checked;
    var prevPrefer = S.settings.preferAnswered !== false;
    S.settings.showAnswer = $('setShowAnswer').checked;
    S.settings.preferAnswered = $('setPreferAnswered').checked;
    S.settings.stream = $('setLive').checked;
    S.settings.live = S.settings.stream;   // 旧字段保留同步，避免老配置读到关闭状态
    S.settings.vadSilence = Math.max(300, Math.min(2500, Number($('setVadSilence').value) || 1000));
    S.settings.newQSilence = Math.max(1200, Math.min(9000, Number($('setNewQ').value) || 3200));
    S.settings.chunk = Math.max(6000, Number($('setChunk').value) || 18000);
    S.settings.font = Math.max(14, Math.min(30, Number($('setFont').value) || 18));
    S.settings.autoGenerate = $('setAutoGenerate').checked;
    S.settings.llmProvider = $('setLlmProvider').value || 'ollama';
    S.settings.llmBase = $('setLlmBase').value.trim() || 'http://127.0.0.1:11434';
    S.settings.llmModel = $('setLlmModel').value.trim();   // 允许留空：留空即自动选
    saveSettings();
    S.showDetail = S.settings.showAnswer;
    S.pipAnswer = S.settings.showAnswer;
    syncAiSwitch();                 // 设置里改了兜底开关，顶栏滑块要跟着动
    renderBullets(); renderDetail(); syncPip(true); renderDock(true);
    $('settingsModal').hidden = true;
    toast(prevPrefer !== S.settings.preferAnswered
      ? '设置已保存；「优先有答案」从下一道题开始生效'
      : '设置已保存');
  }

  function changeFont(delta) {
    S.settings.font = Math.max(14, Math.min(30, S.settings.font + delta));
    saveSettings();
    renderBullets();
  }

  function updateEngineHint() {
    var s = $('sourceSel').value, e = $('engineSel').value;
    $('urlField').hidden = e !== 'whisper';
    $('sourceBar').hidden = (s === 'mic');
    $('comboWarn').hidden = !(s !== 'mic' && e === 'browser');
    var msg;
    if (e === 'whisper') {
      msg = '完全离线 · 服务状态看「服务地址」旁的小字 · 首次启动在项目目录执行 ./start.sh --whisper';
      if (S.serviceOk === false) showServiceHelp(true, S.asrLastError ? 'error' : 'offline');
      else { showServiceHelp(false); if (S.serviceOk === null) checkService(false); }
    } else {
      showServiceHelp(false);
      if (s !== 'mic') msg = '浏览器识别收不到标签页音频（外放回环已默认关闭，见上方红条）；线上会议请切到「本地 Whisper 服务」。';
      else msg = '零配置 · 延迟最低，但音频会交由浏览器语音服务处理且需要网络。想完全离线请切到本地 Whisper。';
    }
    if (s !== 'mic') msg += '　← 先点上方的「① 选择要听的标签页」，再点「开始聆听」。';
    $('engineHint').textContent = msg;
  }

  function checkEnvironment() {
    try { $('lnkOpenExternal').href = window.location.href; } catch (e) { /* 忽略 */ }
    var p = envProblem();
    if (!p) { $('embedWarn').hidden = true; return; }
    var t = $('embedWarnText');
    if (p === 'no-api') t.textContent = '当前环境没有提供 getDisplayMedia（标签页共享）能力，只能用麦克风收音。请用 Chrome / Edge 的真实浏览器窗口打开本页。';
    else if (p === 'electron') t.textContent = '检测到当前在应用内嵌窗口里，标签页/屏幕共享常会报 “must be called from a user gesture handler”。请用系统浏览器打开后再操作。';
    else t.textContent = '当前页面嵌在预览面板（iframe）里，浏览器会拦截标签页/屏幕共享，并提示 “must be called from a user gesture handler”。请用真实浏览器窗口打开后再操作。';
    $('embedWarn').hidden = false;
  }

  /* ---------------- 事件绑定 ---------------- */

  /* 全局快捷键：主页面和提词器小窗（独立文档）共用一套。
     小窗有它自己的 document，主页面上的监听收不到它里面的按键，
     所以 initPipDocument 里也会绑一次 —— 否则小窗里按 1/2/3 没反应。 */
  function onGlobalKey(ev) {
    var tag = (ev.target && ev.target.tagName || '').toLowerCase();
    var typing = tag === 'input' || tag === 'textarea' || tag === 'select';
    if (ev.key === 'Escape') {
      if (!$('editorModal').hidden) { closeEditor(); return; }
      if (!$('settingsModal').hidden) { $('settingsModal').hidden = true; return; }
      if (!$('helpModal').hidden) { $('helpModal').hidden = true; return; }
      togglePrivacy();
      return;
    }
    if (typing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowRight') { ev.preventDefault(); nextBullet(); }
    else if (ev.key === 'ArrowUp' || ev.key === 'ArrowLeft') { ev.preventDefault(); prevBullet(); }
    else if (ev.key === ' ') { ev.preventDefault(); togglePause(); }
    else if (ev.key === 't' || ev.key === 'T') { toggleTimer(); }
    else if (ev.key === 'd' || ev.key === 'D') {
      S.showDetail = !S.showDetail; renderDetail(); syncPip(true); renderDock(true);
    }
    else if (ev.key === 'f' || ev.key === 'F') { openPip(); }
    else if (ev.key === 'g' || ev.key === 'G') { S.dockOpen ? closeDock() : openDock(); }
    else if (ev.key >= '1' && ev.key <= '3') { selectResult(Number(ev.key) - 1); }
  }

  function bind() {
    $('btnStart').onclick = startAll;
    $('btnPause').onclick = togglePause;
    $('btnStop').onclick = stopAll;
    $('btnPip').onclick = openPip;
    $('btnDock').onclick = function () { S.dockOpen ? closeDock() : openDock(); };
    bindDockEvents();
    $('sourceSel').onchange = function () {
      if (this.value === 'mic' && S.tabStream && !S.running) releaseTabStream(true);
      updateEngineHint();
    };
    $('engineSel').onchange = function () {
      if (this.value === 'whisper') S.serviceOk = null;   // 每次切过来都重新探测
      updateEngineHint();
    };
    $('whisperUrl').addEventListener('change', function () {
      if ($('engineSel').value === 'whisper') { S.serviceOk = null; checkService(false); }
    });
    $('btnPickTab').onclick = pickTabSource;
    $('btnClearTab').onclick = function () {
      if (S.running) { toast('请先点「停止」，再清除音源'); return; }
      releaseTabStream(true);
      toast('音源已清除');
    };
    $('btnCheckService').onclick = function () { checkService(true); };
    $('btnIgnoreService').onclick = function () {
      S.serviceOk = null;   // 改为「未知」而非 false，开始聆听的短路不再触发
      setServiceState(null, '未检测');
      showServiceHelp(false);
      toast('已放行，现在可以点「开始聆听」；若转写真的失败会再次提示');
    };
    $('btnUseBrowserEngine').onclick = function () {
      $('engineSel').value = 'browser';
      updateEngineHint();
      toast('已切回浏览器实时识别，直接点「开始聆听」即可');
    };
    $('btnComboWhisper').onclick = function () {
      $('engineSel').value = 'whisper';
      S.serviceOk = null;
      updateEngineHint();
      toast('已切到本地 Whisper 服务，按上方提示启动服务与下载模型即可');
    };
    $('btnComboMic').onclick = function () {
      $('sourceSel').value = 'mic';
      if (S.tabStream && !S.running) releaseTabStream(true);
      updateEngineHint();
      toast('已切回麦克风，直接点「开始聆听」即可，不会有重音');
    };
    document.querySelectorAll('[data-copy]').forEach(function (b) {
      b.onclick = function () { copyText($(b.getAttribute('data-copy')).textContent); };
    });
    $('btnClearTranscript').onclick = clearTranscript;

    // 「立即匹配」：随时手动触发。若当前问题来自流式听写，标记为已匹配，
    // 免得随后静音又触发一次自动定稿（重复计时/重复生成）。
    $('btnMatch').onclick = function () { commitQuestion($('questionInput').value); };
    // 点一下问题框 = 清空重打（原问题留底，Esc 可放回）；回车匹配
    $('questionInput').addEventListener('pointerdown', function () { beginQuestionEdit(this); });
    $('questionInput').addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter' && !ev.shiftKey) {
        ev.preventDefault();
        commitQuestion(this.value);
      } else if (ev.key === 'Escape') {
        if (escQuestionEdit(this)) { ev.preventDefault(); ev.stopPropagation(); }
      }
    });
    $('btnManual').onclick = function () {
      var v = $('manualInput').value.trim();
      if (!v) return;
      commitQuestion(v);
      $('manualInput').value = '';
    };
    $('manualInput').addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') $('btnManual').click();
    });

    $('btnTimer').onclick = toggleTimer;
    $('btnDetail').onclick = function () {
      S.showDetail = !S.showDetail; renderDetail(); syncPip(true); renderDock(true);
    };
    $('btnDetailClose').onclick = function () {
      S.showDetail = false; renderDetail(); syncPip(true); renderDock(true);
    };
    $('btnFontUp').onclick = function () { changeFont(1); };
    $('btnFontDown').onclick = function () { changeFont(-1); };
    $('btnHide').onclick = togglePrivacy;

    // 手动点 = 我要一份新的（即使这句话刚才已经生成过）
    $('btnAiGen').onclick = function () { generateAnswer($('questionInput').value, true); };

    // 顶栏滑块：开 / 关自动兜底。关掉时把在途的那次也作废，
    // 否则关完十几秒后它才回来，看着像开关没生效。
    $('swAiFallback').onchange = function () {
      S.settings.autoGenerate = this.checked;
      saveSettings();
      syncAiSwitch();
      if (this.checked) {
        toast('AI 兜底已开启：没命中题卡时自动用本机模型生成一份');
      } else {
        dropPendingGen();
        toast('AI 兜底已关闭：没命中题卡时只留题库速查；手动点「AI 生成」仍可用', 3600);
      }
      renderDock(true); syncPip(true);
    };
    $('btnAiClose').onclick = function () {
      // 收起只是收起：把「生成过哪句」也清掉，下一问该生成还会生成
      S.genFor = ''; S.generated = '';
      renderAi('idle');
    };
    $('btnCheckLlm').onclick = checkLlm;

    $('btnAddCard').onclick = function () { openEditor(null, true); };
    $('btnEditCard').onclick = function () { openEditor(S.currentCard, false); };
    $('btnImport').onclick = function () { $('importFile').click(); };
    $('importFile').onchange = function () { if (this.files[0]) importCards(this.files[0]); this.value = ''; };
    $('btnExport').onclick = exportCards;
    $('btnReset').onclick = function () {
      if (!confirm('恢复默认题库会覆盖你在本机做的修改，确定吗？建议先「导出」备份。')) return;
      localStorage.removeItem(LS_CARDS);
      S.cards = clone(window.DEFAULT_STORIES.cards);
      rebuildIndex();
      toast('已恢复默认 ' + S.cards.length + ' 张卡片（通用题库）');
      S.currentCard = null; S.results = []; S.lastPipSig = ''; S.lastDockSig = '';
      S.genFor = ''; S.generated = ''; S.genSeq++;     // 作废掉还在路上的那次生成
      renderAi('idle');
      $('cardTitle').textContent = '等待面试官提问';
      $('cardCat').textContent = '—';
      $('altTabs').innerHTML = '';
      renderBullets(); renderDetail(); syncPip(true);
    };

    $('btnEditorClose').onclick = closeEditor;
    $('btnEditorCancel').onclick = closeEditor;
    $('btnEditorSave').onclick = saveEditor;
    $('btnDeleteCard').onclick = deleteCard;
    $('editorModal').onclick = function (ev) { if (ev.target === this) closeEditor(); };

    $('btnSettings').onclick = openSettings;
    $('btnSettingsClose').onclick = function () { $('settingsModal').hidden = true; };
    $('btnSettingsSave').onclick = saveSettingsFromUI;
    $('settingsModal').onclick = function (ev) { if (ev.target === this) this.hidden = true; };

    $('btnHelp').onclick = function () { $('helpModal').hidden = false; };
    $('btnHelpClose').onclick = function () { $('helpModal').hidden = true; };
    $('btnHelpOk').onclick = function () { $('helpModal').hidden = true; };
    $('helpModal').onclick = function (ev) { if (ev.target === this) this.hidden = true; };

    document.addEventListener('keydown', onGlobalKey);

    setInterval(function () { syncPip(); }, 800);
    // 服务是在终端里另起的，页面收不到通知：没连上就安静地每 3 秒重探一次，
    // 连上后自动把「未连接」改成「已连接」并收起启动指引，不需要手动点「重新检测」。
    setInterval(function () {
      if ($('engineSel').value !== 'whisper' || S.serviceOk === true) return;
      checkService(false, true);
    }, 3000);
    document.addEventListener('visibilitychange', function () {
      if (!document.hidden && $('engineSel').value === 'whisper' && S.serviceOk !== true) checkService(false, true);
    });
    window.addEventListener('beforeunload', function () { if (S.running) cleanupAudio(); });
  }

  /* ---------------- 启动 ---------------- */

  function init() {
    loadSettings();
    loadLearn();
    S.showDetail = S.settings.showAnswer !== false;
    S.pipAnswer = S.settings.showAnswer !== false;
    S.cards = loadCards();
    rebuildIndex();
    bind();
    syncAiSwitch();                 // 顶栏滑块按存档里的状态初始化
    updateEngineHint();
    checkEnvironment();
    setServiceState(null, '未检测');
    tickTimer();
    setStatus('未开始', false, '就绪 · ' + S.cards.length + ' 张卡片已加载（' + (window.DEFAULT_STORIES.source || '本地题库') + '）');
    setEngineStatus('引擎未启动');
    setFloatStatus('未打开');
    renderBullets();
    renderDetail();
    if (!localStorage.getItem('itp.seenHelp.v2')) {
      try { localStorage.setItem('itp.seenHelp.v2', '1'); } catch (e) { /* 忽略 */ }
      $('helpModal').hidden = false;
    }
  }

  init();

  // 调试探针：仅在地址栏带 ?debug=1 时暴露内部状态，便于自动化验证流式听写
  try {
    if (typeof location !== 'undefined' && /[?&]debug=1/.test(location.search)) {
      window.__itp = S;
      window.__itpApi = { questionText: questionText, matchQuestion: matchQuestion, finalizeStream: finalizeStream };
    }
  } catch (e) { /* 忽略 */ }
})();
