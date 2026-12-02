/* 本地中文问题匹配引擎：零网络、零大模型、毫秒级。
   思路：中文二元组 + 关键短语 + 同义词归一 + IDF 加权。 */
(function () {
  'use strict';

  /* 高频口语噪声，命中后从二元组里剔除。
     包括「纯句式」二元组：「看待」「么看」这类词在提问里只表示「说说你的观点」，
     本身没有任何话题信息，却因为只在少数卡片里出现而 idf 很高（看待 4.25 / 么看 3.58），
     足以把内容词按在地上——「你怎么看待 ai」曾经因此落到「你怎么看待上级交办的临时性工作」。 */
  var STOP_BIGRAMS = [
    '好的', '嗯嗯', '那个', '然后', '就是', '我们', '谢谢', '可以', '开始', '现在',
    '问题', '一下', '一个', '这个', '下面', '接下', '下来', '麻烦', '同学', '第一', '第二',
    '看待', '么看'
  ];

  /* 只放「话题」类同义词。
     以前还挂着「原因（为什么/怎么看）/讲述（讲讲/说说）/补充（最后/总结）」三组，
     它们其实是**句式**：几乎每个提问都出现，对「问的是哪道题」毫无区分度，
     却因为稀有而吃掉一半以上分数（实测「你怎么看待 ai」句式 44.9 分 vs 内容词 3.8 分）。
     判断「是不是一个问题」由 looksLikeQuestion 负责，不需要它们参与打分。 */
  var SYNONYMS = [
    ['自我介绍', ['自我介绍', '介绍自己', '介绍一下自己', '简单介绍', '聊聊你的背景', '自我介绍一下']],
    ['离职', ['离职', '跳槽', '离开上家', '换工作', '裸辞', '为什么走', '上家为什么', '不干了']],
    ['公司', ['我们公司', '贵司', '贵公司', '本公司', '这家公司', '加入我们', '想来我们', '选择我们']],
    ['优势', ['优势', '优点', '长处', '擅长', '强项', '核心竞争力', '凭什么', '为什么选你']],
    ['短板', ['缺点', '短板', '不足', '弱点', '不擅长', '需要提升', '最不满意自己']],
    ['规划', ['职业规划', '规划', '五年', '三到五年', '长期目标', '未来打算', '发展方向']],
    ['项目', ['项目', '案例', '经历', '做过什么', '代表作品']],
    ['数据', ['数据', '指标', '数字', '口径', '怎么算', '水分', '增长']],
    ['难点', ['难点', '挑战', '瓶颈', '卡住', '卡在哪里', '最难']],
    ['失败', ['失败', '搞砸', '失误', '踩坑', '没做成', '挫折', '做错']],
    ['压力', ['压力', '高压', '加班', 'deadline', '时间紧', '赶工']],
    ['协作', ['跨部门', '协作', '配合', '同事', '团队', '分歧', '意见不合', '冲突', '矛盾', '沟通', '对接', '对齐']],
    ['领导', ['领导', '上级', '老板', '主管', '汇报', '向上']],
    ['学习', ['学习', '上手', '入门', '新领域', '从零', '快速掌握']],
    ['优先级', ['优先级', '多任务', '同时', '排序', '并行', '资源冲突', '哪个先']],
    ['薪资', ['薪资', '工资', '薪酬', '待遇', 'package', '多少钱', '要多少', '收入', '价位', '期望多少']],
    ['反问', ['想问我们', '有什么问题', '想问什么', '反问', '还有什么要问']],
    ['改进', ['重来一次', '回头看', '改进', '复盘', '哪里可以更好']],
    ['贡献', ['你具体做了', '你的贡献', '负责哪部分', '亲自做了', '不是团队的']],
    ['空窗', ['空窗', 'gap', '空档', '待业', '休息了多久']],
    ['管理', ['带团队', '带人', '下属', '团队管理', 'leader', '怎么分工']],
    ['反馈', ['负面反馈', '被批评', '差评', '被否定', '指出问题']],

    /* ↓ 以下 12 组是「领域话题」，专门解决「换了一种说法」。
       上面那批是同义**词**（优点/长处/强项），这批是同义**指称**：面试官不会说「原型」，
       他说「你平时画的那个东西」；不会说「薪资」，他说「你现在的收入」。
       没有这层折叠，字面一个都对不上，再多的 keys 也救不回来。
       注意：同一个说法只能属于一个概念（后面的行会覆盖前面的），「写的东西」归属「表达」而不是「文档」，
       顺序有讲究，调换会改变结果。 */
    ['原型', ['原型', '原型图', '线框图', '交互稿', '低保真', '高保真', '画的', '画出来', '可点击', 'demo']],
    ['文档', ['文档', 'prd', '需求规格', '产品说明书', '用户手册', '操作手册', '说明书']],
    ['权限', ['权限', '数据隔离', '分级授权', '组织权限', '数据权限', '功能权限']],
    ['审核', ['审核', '审批', '编审', '发布流程', '复审']],
    ['验收', ['验收', 'uat', '上线确认', '交付确认', '签字确认']],
    ['指标', ['指标', '埋点', '看板', '转化率', '使用率', '活跃度']],
    ['需求', ['需求', '诉求', '要的东西', '提的要求']],
    ['ai', ['ai', '人工智能', '大模型', 'llm', 'aigc', '生成式', '智能体', 'agent', 'rag', 'prompt']],
    ['竞品', ['竞品', '对手', '同行', '别家', '同类产品']],
    ['风险', ['风险', '隐患', '出事', '踩坑']],
    ['表达', ['文字功底', '写东西', '写的东西', '表达', '看懂', '写清楚']],
    ['上线', ['灰度', '发布', '上线', '推广']]
  ];

  var SYN_MAP = {};
  SYNONYMS.forEach(function (row) {
    row[1].forEach(function (v) { SYN_MAP[v] = row[0]; });
  });
  var SYN_VARIANTS = Object.keys(SYN_MAP).sort(function (a, b) { return b.length - a.length; });


  function normalize(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/[\uff01-\uff5e]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0xfee0); })
      .replace(/[\s\u3000]+/g, ' ')
      .trim();
  }

  /* 把一段中文拆成二元组 + 英文词 + 数字 */
  function ngrams(s) {
    var out = [];
    var clean = normalize(s).replace(/[^a-z0-9\u4e00-\u9fa5]+/g, ' ');
    /* 按「中文连续段」和「英文/数字连续段」切开，各自出词。
       以前是先按空格分段、再把每段里的非中文字符删掉，中英混排会出两个错：
         ① 「你怎么看待ai」→ ai 被整段删掉，查询里最重要的那个词凭空消失，
            于是只能靠「看待/怎么」去乱撞卡片（用户实际踩到的就是这个坑）；
         ② 「看待ai原生」删掉 ai 后「待」「原」粘起来，凭空造出跨词垃圾二元组
            「待原」，它还很稀有（idf 高），能把不相干的卡顶到第一。 */
    var RUN = /[a-z0-9]+|[\u4e00-\u9fa5]+/g;
    var m;
    while ((m = RUN.exec(clean))) {
      var piece = m[0];
      if (/^[a-z0-9]+$/.test(piece)) {
        out.push(['w:' + piece, W.word]);
        continue;
      }
      for (var i = 0; i < piece.length - 1; i++) out.push(['b:' + piece.slice(i, i + 2), 1]);
      if (piece.length === 1) out.push(['b:' + piece, 0.5]);
    }
    return out;
  }

  /* 同义词命中：把口语说法折叠成统一概念 token */
  function synTokens(s) {
    var out = [];
    var text = normalize(s);
    SYN_VARIANTS.forEach(function (v) {
      var nv = normalize(v);
      if (nv && text.indexOf(nv) !== -1) out.push(['s:' + SYN_MAP[v], W.syn]);
    });
    return out;
  }

  function tokenize(s) {
    var map = {};
    ngrams(s).concat(synTokens(s)).forEach(function (p) {
      map[p[0]] = Math.max(map[p[0]] || 0, p[1]);
    });
    STOP_BIGRAMS.forEach(function (w) { delete map['b:' + w]; });
    return map;
  }

  /* 答案正文（完整回答 / 精简回答 / 要点）拼成一段纯文本，供「搜答案」用 */
  function answerText(c) {
    var parts = [];
    if (c && c.detail) parts.push(String(c.detail));
    if (c && c.shortAnswer) parts.push(String(c.shortAnswer));
    ((c && c.bullets) || []).forEach(function (b) { parts.push(String(b)); });
    return parts.join('\n').replace(/[ \t\u3000]+/g, ' ').trim();
  }

  /* 词条权重：keys 里混着三类东西，不能一视同仁——
     ① 问题的口语说法（「你怎么协调开发、测试、设计的工作」）：最强的同义信号；
     ② 短概念标签（「离职原因」「状态机图」）：也很有用；
     ③ JD 原文 / 答案句子：「岗位职责：配合测试验证」这类长陈述句一命中
        就会把不相干的题顶到第一，必须压低。
     之前一律按 2.6 加权，长句里的跨词二元组会误命中，故下调权重。 */
  var W = {
    title: 1.0,      // 题目本身
    cat: 0.6,        // 分类名
    keys: 2.0,       // 口语说法 / 概念标签（2.6 → 2.0：准确率不变，闲聊误命中分数从 9.7 降到 7.4）
    longKey: 0.9,    // 长陈述句（JD/答案原文）
    bullets: 0.18,   // 要点只给弱信号
    syn: 2.2,        // 同义词概念词（「跳槽」「优势」这类话题）
    word: 2.5,       // 英文词/缩写（AI / PRD / UAT / Figma）：在中文提问里几乎一定是内容词，
                     // 而它在题库里到处都是（idf 低到 1.9），必须加权才压得住句式词
  };
  var QMARK = /[?？]|吗|呢|怎么|如何|哪些|什么|为什么|是否|有没有|能不能|可不可以|说说|讲讲|谈谈|聊聊|介绍|举(个|一个)?例|你(平时|一般|通常)|给个|多少/;

  function keyWeight(k) {
    var s = String(k || '').trim();
    if (!s) return 0;
    if (/^(岗位职责|任职要求|工作内容|加分项|优先条件)/.test(s)) return Math.min(W.longKey, 0.4);
    if (s.length <= 6) return W.keys;          // 短概念标签
    if (QMARK.test(s)) return W.keys;          // 像是「问题的说法」
    return W.longKey;                          // 长陈述句
  }

  function build(cards) {
    var docs = cards.map(function (c) {
      var tok = {}, ansTok = {}, head = {};
      function merge(text, w, into) {
        if (!w) return;
        var t = tokenize(text);
        Object.keys(t).forEach(function (k) { into[k] = Math.max(into[k] || 0, t[k] * w); });
      }
      merge(c.q || '', W.title, tok);
      merge(c.cat || '', W.cat, tok);
      (c.keys || []).forEach(function (k) { merge(k, keyWeight(k), tok); });
      // head = 只有「题面」（题目 + 关键词），用来算卡片覆盖率：要点/答案里的字不该算进来
      merge(c.q || '', W.title, head);
      (c.keys || []).forEach(function (k) { merge(k, keyWeight(k), head); });
      // 要点只提供弱信号，避免把提示词当成问题本身
      (c.bullets || []).forEach(function (b) { merge(b, 0.18, tok); });
      // 答案正文单独建一份词频：只有「手动搜索」才会用到它（见 search 的 answers 权重），
      // 这样识别到的面试官提问不会因为答案里的字眼被带偏。
      var at = answerText(c);
      if (at) merge(at, 1.0, ansTok);
      // 完整关键短语精确命中，单独加分
      var exact = (c.keys || []).map(normalize).filter(Boolean);
      return { card: c, tok: tok, head: head, ansTok: ansTok, ansText: at, exact: exact };
    });

    /* df / idf 分开统计「题目侧」和「答案侧」。
       以前把两者并成一份 df：某个词只要在别的卡的**答案正文**里出现过，就算「常见词」，
       idf 被压低——「开发」题目里只有 7 张，并上答案后变成 13 张，权重从 3.6 掉到 2.8，
       反而不如一个只出现 1 次的跨词噪声（「么跟」拿到 4.65），排序就被带偏了。
       现在：识别匹配用题目侧 idf（干净），手动「搜答案」用答案侧 idf。 */
    var df = {}, ansDf = {};
    docs.forEach(function (d) {
      Object.keys(d.tok).forEach(function (k) { df[k] = (df[k] || 0) + 1; });
      Object.keys(d.ansTok).forEach(function (k) { ansDf[k] = (ansDf[k] || 0) + 1; });
    });
    var N = docs.length || 1;
    /* idf 上限 3.3：只出现 1 张卡的二元组本来能拿到 5.65 分，而这类二元组绝大多数是
       「跨词垃圾」（「具做」出自「这类工具做过什么」、「你做」出自「你做得下去吗」），
       它们凭空把不相干的卡顶到第一。封顶之后，稀有词之间不再互相攀比稀有度，
       真正该决定排序的是「这张卡的题面里有没有这几个词」。
       实测：干净 38→39/44，脏输入 15→16/44，「说说你做过的最难的项目」从误中
       「驻场/长期交付」回到正确的复盘卡。 */
    function idfOf(n) { return Math.min(3.3, Math.log(1 + N / (1 + n)) + 0.35); }
    docs.forEach(function (d) {
      d.idf = {}; d.ansIdf = {}; d.headW = 0;
      Object.keys(d.tok).forEach(function (k) { d.idf[k] = idfOf(df[k] || 0); });
      Object.keys(d.head).forEach(function (k) {
        d.headW += Math.min(1, d.head[k]) * (d.idf[k] || 1);   // 这张卡「题面词」的总权重
      });
      Object.keys(d.ansTok).forEach(function (k) { d.ansIdf[k] = idfOf(ansDf[k] || 0); });
    });
    return { docs: docs, N: N, idf: df, ansIdf: ansDf };
  }

  function cleanText(s) {
    return String(s || '').replace(/[\s\u3000]+/g, ' ').trim();
  }

  /* 卡片是否写了完整推荐回答（标准版或精简版任一非空即可） */
  function hasAnswer(c) {
    return !!(c && ((c.detail && String(c.detail).trim()) ||
      (c.shortAnswer && String(c.shortAnswer).trim())));
  }

  /* 判断是不是一句「继续追问」——这类不换卡，只下移高亮行 */
  function detectFollowUp(s) {
    var t = cleanText(s);
    if (t.length > 22) return false;
    return /能具体|再具体|详细说|展开说|举个例子|举例说明|然后呢|还有呢|继续|接着说|为什么呢|怎么做的|具体一点|多说一点|再说说|还有吗/.test(t);
  }

  function looksLikeQuestion(s) {
    var t = cleanText(s);
    if (!t) return false;
    if (/[?？]/.test(t)) return true;
    return /(请|说说|谈谈|讲|聊|描述|如何|怎么|怎样|什么|为什么|是否|有没有|能不能|可不可以|想了解|问一下|问你|举例|如果|假设|你认为|你觉得|如何看待|怎么看)/.test(t);
  }

  /* Whisper 静音幻觉检测（前端双保险：即便服务端是旧版没过滤，也能挡下）。
     去掉所有标点/空白后做特征子串匹配；这些词在正常面试对话里几乎不可能出现。
     词表与服务端 asr_server.py 的 _STRONG_HALLUC 保持一致，改一处要同步另一处。 */
  var HALLUC_KEYS = [
    // 视频片尾 / UP 主口播家族
    '请不吝点赞', '不吝点赞', '明镜与点点', '点点栏目', '打赏支持',
    '点赞订阅转发', '订阅我们的频道', '请点赞订阅', '别忘了订阅',
    '请在下方留言', '下方留言评论', '留言评论', '评论区留言', '评论区见',
    '一键三连', '记得点赞', '记得订阅', '关注不迷路', '感谢观看', '感谢收看',
    '感谢收听', '下期再见', '下期视频', '我们下期', '订阅转发打赏',
    // 字幕 / 声明类模板
    '字幕由', '字幕提供', '未经作者授权', '免责声明', '仅供学习交流'
  ];

  /* 提示词回声：「（这些/接下来的）问题…是关于…的问题」这种元叙述。
     含「你/您/咱」的句子一律放过 —— 真正问人的话一定带第二人称，
     例如「这些问题是关于你的项目的吗」是人话，「这些问题是关于工作经济的问题」是幻觉。 */
  var ECHO_SHAPE = new RegExp(
    '^(这些|那些|这个|那个|本次|这次|以下|上面|上面这些|接下来的|下一个|下面的|刚才的)?' +
    '(面试的)?(问题|题目|内容|对话|问题内容)(都|也)?(是|主要是|都是)?(关于|有关于)'
  );
  function looksLikePromptEcho(s) {
    var t = String(s || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
    if (t.length < 6) return false;
    if (/[你您咱]/.test(t)) return false;
    return ECHO_SHAPE.test(t);
  }
  function looksLikeHallucination(s) {
    var t = String(s || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]/g, '');
    if (!t) return false;
    for (var i = 0; i < HALLUC_KEYS.length; i++) {
      if (t.indexOf(HALLUC_KEYS[i]) !== -1) return true;
    }
    return false;
  }

  /* 最长公共前缀长度（字符级）：逐字听写用它做「已确认前缀」的单调提交，
     只在两次相邻假设的公共前缀上推进，已显示的文字就不会闪回/重排。 */
  function lcpLen(a, b) {
    a = String(a || ''); b = String(b || '');
    var n = Math.min(a.length, b.length), i = 0;
    while (i < n && a.charCodeAt(i) === b.charCodeAt(i)) i++;
    return i;
  }

  /* 上一段结尾与下一段开头重复了几个字（音频重叠或模型回抄时 > 0） */
  function tailHeadOverlap(prev, next) {
    prev = String(prev || ''); next = String(next || '');
    var max = Math.min(prev.length, next.length, 20);
    for (var n = max; n >= 2; n--) {
      if (prev.slice(-n) === next.slice(0, n)) return n;
    }
    return 0;
  }

  /* 上一问定稿之后又冒出新的识别文字：它是「新的一问」还是「同一问被停顿切断后继续」？
     判断依据（按优先级）：
       1) 新文字开头回抄了上一问结尾 → 明显还是同一句（音频重叠/模型重复），继续；
       2) 安静了够久（≥2.5s）→ 上一问早就问完了，这是下一问；
       3) 上一问以问号/句号收尾（句子是完整的）→ 下一问；
       4) 其余（停得短 + 上一句没说完）→ 当作同一问继续，别把一句话砍成两半。
     之所以要这条判定：定稿后如果无脑把新文字接在上一问后面，下一问就会带着上一问
     的整句话一起进问题框，匹配自然全错。 */
  var CONT_START = /^(那|那么|然后|所以|因为|而且|还有|另外|不过|但是|但|同时|如果|比如|比如说|就是|嗯|呃|哦|也|再|具体|其实)/;

  function isNewTurn(prev, next, gapMs) {
    prev = cleanText(prev || ''); next = cleanText(next || '');
    if (!prev || !next) return false;
    if (tailHeadOverlap(prev, next) >= 2) return false;      // 开头回抄上一问结尾 → 同一句
    if (Number(gapMs) >= 2500) return true;                  // 停够久 → 下一问
    if (/[?？。！!…]$/.test(prev)) return true;              // 上一句是完整的 → 下一问
    // 上一句停在半句（没有句末标点）：
    //  · 新的一句接着往下说（「然后/那/所以…」开头）→ 同一问，别把一句话砍成两半；
    //  · 新的一句只是很短的一截（「是什么」「怎么做的」）→ 也是被停顿切断的尾巴。
    if (CONT_START.test(next)) return false;
    if (cleanText(next).length <= 5 && Number(gapMs) < 1600) return false;
    return true;
  }

  /* opts.preferAnswered：相关度接近时，优先返回写了完整回答的卡片。
     用 1.25 倍加权而不是硬分组，避免低相关的有答案卡挤掉明显更贴题的卡。 */
  function search(index, s, topN, opts) {
    topN = topN || 3;
    opts = opts || {};
    var q = cleanText(s);
    if (!q) return [];
    var qt = tokenize(q);
    var qKeys = Object.keys(qt);
    if (!qKeys.length) return [];
    var qNorm = normalize(q);
    var qLen = Math.sqrt(qKeys.length) || 1;

    var ansW = opts.answers || 0;          // >0 时把「答案正文」也算进相关度（手动搜索用）

    var scored = index.docs.map(function (d) {
      var score = 0, matched = 0;
      qKeys.forEach(function (k) {
        if (d.tok[k]) {
          score += d.tok[k] * qt[k] * (d.idf[k] || 1);
          matched++;
        }
      });
      // 完整关键短语命中：强信号
      d.exact.forEach(function (phrase) {
        if (phrase.length >= 2 && qNorm.indexOf(phrase) !== -1) score += 9 + phrase.length * 1.2;
      });
      var ansRaw = 0;
      if (ansW) {
        qKeys.forEach(function (k) {
          // 答案侧用自己的 idf：长答案里的常见词不会把权重抬高
          if (d.ansTok && d.ansTok[k]) ansRaw += d.ansTok[k] * qt[k] * (d.ansIdf[k] || 1);
        });
        ansRaw = Math.min(ansRaw, 10 * qLen);   // 长答案别靠字数堆分
        score += ansRaw * ansW;
      }
      return {
        card: d.card, score: score / qLen, ans: ansRaw / qLen, matched: matched,
        answerHit: !!(ansW && ansRaw > 0), hasAnswer: hasAnswer(d.card)
      };
    });

    /* 「有答案优先」只是把写了完整回答的卡往前挪，不改它的相关度。 */
    if (opts.preferAnswered) {
      scored.sort(function (a, b) {
        var ra = a.score * (a.hasAnswer ? 1.25 : 1);
        var rb = b.score * (b.hasAnswer ? 1.25 : 1);
        return (rb - ra) || (b.score - a.score);
      });
    } else {
      scored = scored.slice().sort(function (a, b) { return b.score - a.score; });
    }
    /* 置信度 = 「分数」×「命中面」两个条件，缺一不可。
       只看分数会漏掉一类误匹配：闲聊里偶尔有个稀有词正好撞上某张卡的关键词，
       分数能冲到 6.9（「这个岗位base在哪里」蹭到「岗位」），但整句其实只命中了 3 个词里的 1 个真内容。
       实测（44 条口语提问 + 52 条不同风格留出集 + 12 条闲聊）：
         纯分数闸门 score>=6 → 拦下闲聊 11/12，但误拦 7/86 条正确答案；
         加上 matched>=3     → 拦下闲聊 11/12，只误拦 2/86，明显更划算。
       「高」额外要求命中面够宽（matched>=4），否则会出现「匹配度高 · 15」却只对上一个词。
       标签按「这张卡自己的分」算 —— 以前用的是重排前的最高分，一旦「有答案优先」把一张
       低分卡顶上来，就会出现「匹配度高 · 8」这种自相矛盾的显示。 */
    var topScore = scored[0] ? scored[0].score : 0;
    return scored.slice(0, topN).map(function (r, i) {
      var conf = '低';
      if (r.score >= 14 && r.matched >= 4) conf = '高';
      else if (r.score >= 4 && r.matched >= 3) conf = '中';
      return {
        card: r.card,
        score: Math.round(r.score * 10) / 10,
        matched: r.matched,          // 命中了几个查询词（低分但命中面广时有用）
        confidence: i === 0 ? conf : '备',
        gap: Math.round((topScore - r.score) * 10) / 10,
        answerHit: r.answerHit,
        hasAnswer: r.hasAnswer
      };
    }).filter(function (r) { return r.score > 1.2; });
  }

  /* 在答案正文里找最贴题的一段，返回 {text, hit}（text 已压成单行，
     hit 是命中的原词，前端据此加高亮）。找不到返回 null。 */
  function makeSnippet(text, q, radius) {
    text = String(text || '').replace(/\s*\n+\s*/g, ' ').replace(/[ \t\u3000]+/g, ' ').trim();
    if (!text) return null;
    radius = radius || 16;
    var qs = String(q || '').replace(/[^\u4e00-\u9fa5a-zA-Z0-9]+/g, '');
    if (!qs) return null;
    var best = null;
    // 从最长的候选词开始滑，优先高亮更长的命中（如整句/关键词）
    for (var L = Math.min(6, qs.length); L >= 2 && !best; L--) {
      for (var i = 0; i + L <= qs.length; i++) {
        var sub = qs.substr(i, L), at = text.indexOf(sub);
        if (at !== -1) { best = { at: at, hit: sub }; break; }
      }
    }
    if (!best) {
      for (var j = 0; j < qs.length; j++) {
        var at2 = text.indexOf(qs[j]);
        if (at2 !== -1) { best = { at: at2, hit: qs[j] }; break; }
      }
    }
    if (!best) return null;
    var from = Math.max(0, best.at - radius);
    var to = Math.min(text.length, best.at + best.hit.length + radius);
    return {
      text: (from > 0 ? '…' : '') + text.slice(from, to) + (to < text.length ? '…' : ''),
      hit: best.hit
    };
  }

  /* 同时搜「问题」和「答案正文」——提词器里的速查用它。
     每一条带上 where（q=题目命中 / a=答案命中）与命中片段，按综合分排序。 */
  function searchAll(index, s, topN) {
    topN = topN || 6;
    var q = cleanText(s);
    if (!q) return [];
    var qt = tokenize(q), qKeys = Object.keys(qt);
    if (!qKeys.length) return [];
    var qNorm = normalize(q);
    var qLen = Math.sqrt(qKeys.length) || 1;

    var out = index.docs.map(function (d) {
      var qs = 0, as = 0;
      qKeys.forEach(function (k) {
        if (d.tok[k]) qs += d.tok[k] * qt[k] * (d.idf[k] || 1);
        if (d.ansTok && d.ansTok[k]) as += d.ansTok[k] * qt[k] * (d.ansIdf[k] || 1);
      });
      d.exact.forEach(function (phrase) {
        if (phrase.length >= 2 && qNorm.indexOf(phrase) !== -1) qs += 9 + phrase.length * 1.2;
      });
      qs /= qLen;
      as = Math.min(as / qLen, 10);
      // 题目命中优先，答案命中作为补充信号
      var score = qs + as * 0.75;
      var where = (as * 0.75 > qs) ? 'a' : 'q';
      var snip = as > 0 ? makeSnippet(d.ansText, q) : null;
      return {
        card: d.card, score: Math.round(score * 10) / 10,
        qScore: Math.round(qs * 10) / 10, aScore: Math.round(as * 10) / 10,
        where: where,
        snippet: snip ? snip.text : '', hitWord: snip ? snip.hit : '',
        hasAnswer: hasAnswer(d.card)
      };
    }).filter(function (r) { return r.score > 0.9; })
      .sort(function (a, b) { return b.score - a.score; });

    return out.slice(0, topN);
  }

  /* Whisper 的「复读」幻觉：同一小段话被反复吐出来，例如
     "请留意,请留意,请留意…"、"谢谢观看,谢谢观看…"。这类文本 100% 是幻觉，
     必须整段丢弃，否则会把问题框刷满。 */
  function looksLikeLoop(s) {
    var raw = cleanText(s || '');
    if (!raw) return false;                    // 空文本不算复读（调用方另有判断）
    // 标点堆叠：长静音/短音频上 Whisper 会一直吐逗号句号（"你之前在那个，，，，…"）
    if (/(.)\1{3,}/.test(raw)) return true;
    var punct = (raw.match(/[\s，。！？、,.!?;:：…·]/g) || []).length;
    if (raw.length >= 6 && punct / raw.length > 0.45) return true;
    var t = raw.replace(/[\s，。！？、,.!?;:：]/g, '');
    if (!t) return true;                       // 整句只有标点：一定是幻觉
    if (t.length < 8) return false;
    // 1) 连续重复：同一 2~8 字的片段出现 4 次以上（含连续）
    for (var n = 2; n <= 8; n++) {
      if (t.length < n * 4) continue;
      var unit = t.slice(0, n), all = true;
      for (var i = 0; i + n <= t.length; i += n) {
        if (t.slice(i, i + n) !== unit) { all = false; break; }
      }
      if (all) return true;
    }
    // 1b) 局部连续重复：任一 2~8 字片段连着出现 3 次（「请留意请留意请留意」）。
    //     3 次已超过真人说话上限（口吃最多两次），Whisper 打转时就是三次起。
    for (var m2 = 2; m2 <= 8; m2++) {
      if (t.length < m2 * 3) continue;
      for (var k = 0; k + m2 * 3 <= t.length; k++) {
        var u2 = t.slice(k, k + m2);
        if (t.slice(k + m2, k + 2 * m2) === u2 && t.slice(k + 2 * m2, k + 3 * m2) === u2) return true;
      }
    }
    // 2) 非连续但高频重复：任一 3 字片段占全文比例过高
    if (t.length >= 12) {
      var m = {};
      for (var j = 0; j + 3 <= t.length; j++) {
        var g = t.slice(j, j + 3);
        m[g] = (m[g] || 0) + 1;
        if (m[g] >= 6) return true;
      }
    }
    return false;
  }

  window.MatchEngine = {
    build: build,
    search: search,
    searchAll: searchAll,
    tokenize: tokenize,          // 导出给标定脚本用：看某句话被拆成哪些二元组
    weights: W,                  // 词条权重表（可调，标定脚本会覆盖它）
    stopBigrams: STOP_BIGRAMS,   // 停用二元组（可调，标定脚本会往里加）
    makeSnippet: makeSnippet,
    answerText: answerText,
    cleanText: cleanText,
    detectFollowUp: detectFollowUp,
    looksLikeQuestion: looksLikeQuestion,
    looksLikeHallucination: looksLikeHallucination,
    looksLikePromptEcho: looksLikePromptEcho,
    looksLikeLoop: looksLikeLoop,
    lcpLen: lcpLen,
    tailHeadOverlap: tailHeadOverlap,
    isNewTurn: isNewTurn,
    normalize: normalize,
    hasAnswer: hasAnswer
  };
})();
