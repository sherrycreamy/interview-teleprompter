/* 「AI 兜底回答排在完整回答下面」的版式回归。

   用户要求：悬浮窗里有卡片的时候，先看卡片自己的完整回答，AI 补的那份排在它下面；
   只有一张卡都没有（题库速查态）时，AI 才顶到最前面当主角。

   这里不跑真模型：拦掉 /generate 直接回一段长文本（要够长才撑得出版式问题），
   然后量 DOM 顺序 + 真实几何位置，光看 innerHTML 字符串是不够的。

   跑法：node tools/ai_order_test.cjs（需要页面静态服务 8123 在跑） */
const puppeteer = require('puppeteer');
const URL = 'http://127.0.0.1:8123/index.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const chk = (n, ok, extra) => {
  ok ? (pass++, console.log('  ✓ ' + n)) : (fail++, console.log('  ✗ ' + n + (extra ? '  → ' + extra : '')));
};

/* 够长的一段假答案：短文本撑不出「三块抢高度」的版式，量不出真问题 */
const LONG = '我先说结论：这件事我分三步做的。第一步是把问题定义清楚，' +
  '先和业务方对齐到底要解决谁的什么问题，避免上来就写方案。' +
  '第二步是拆解成能验证的小块，每一块都给出成功判据，做完就复盘一次。' +
  '第三步是把经验沉淀成文档和工具，让下一次同类问题能少走弯路。';

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 60000 });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => console.log('  ! PAGEERROR ' + e.message));

  await page.setRequestInterception(true);
  page.on('request', req => {
    if (/\/generate$/.test(req.url()) && req.method() === 'POST') {
      // 一帧全给：既省时间，又能得到一段满高的 AI 块。
      // 必须自己补 CORS 头：页面在 8123、生成接口在 8787，少了这个 fetch 直接 Failed to fetch。
      return req.respond({
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Access-Control-Allow-Origin': '*'
        },
        body: 'data: {"model":"stub"}\n\n' +
          'data: ' + JSON.stringify({ d: LONG }) + '\n\n' +
          'data: ' + JSON.stringify({ done: true, text: LONG }) + '\n\n'
      });
    }
    req.continue();   // OPTIONS 预检交给真服务答，它本来就带全 CORS 头
  });

  await page.goto(URL + '?debug=1', { waitUntil: 'domcontentloaded' });
  await sleep(700);
  await page.evaluate(() => { const m = document.getElementById('helpModal'); if (m) m.hidden = true; });

  // 打开页内悬浮（= 无画中画权限时悬浮窗的形态）
  await page.$eval('#btnDock', el => el.click());
  await sleep(300);
  chk('页内悬浮已打开', await page.evaluate(() => !document.getElementById('dockPanel').hidden));

  // ---- 1) 有卡 + 有 AI：AI 必须排在完整回答下面 ----
  console.log('\n[有卡] 完整回答在上，AI 兜底回答在下');
  await page.evaluate(() => {
    window.__itpApi.matchQuestion('你怎么理解 AI 原生工作流', { noTimer: true });
  });
  await sleep(400);
  const hasCard = await page.evaluate(() => ({
    card: window.__itp.currentCard ? window.__itp.currentCard.q.slice(0, 20) : '',
    answer: window.__itp.pipAnswer
  }));
  chk('匹配到一张卡（拿它当「完整回答」的载体）', !!hasCard.card, JSON.stringify(hasCard));

  // 手动点「AI 生成」：这是有卡时也能拿到 AI 答案的唯一入口（规则里明确保留的逃生口）
  await page.evaluate(() => {
    document.getElementById('questionInput').value = '你怎么理解 AI 原生工作流';
    document.getElementById('btnAiGen').click();
  });
  await page.waitForFunction(() => {
    const s = window.__itp;
    return s && !s.generating && (s.generated || s.genError);
  }, { timeout: 20000 });
  await sleep(400);

  const box = await page.evaluate(() => {
    const list = document.getElementById('dockList');
    const ai = list.querySelector('.ai');
    const ans = list.querySelector('.dock-answer');
    if (!ai) return { found: false, hasAnswer: !!ans };
    const kids = Array.prototype.slice.call(list.children);
    const r = ai.getBoundingClientRect();
    const ar = ans ? ans.getBoundingClientRect() : null;
    const lr = list.getBoundingClientRect();
    return {
      found: true, hasAnswer: !!ans,
      aiIdx: kids.indexOf(ai),
      ansIdx: ans ? kids.indexOf(ans) : -1,
      last: ai === list.lastElementChild,
      aiTop: Math.round(r.top), aiBottom: Math.round(r.bottom), aiH: Math.round(r.height),
      ansTop: ar ? Math.round(ar.top) : null, ansBottom: ar ? Math.round(ar.bottom) : null,
      listTop: Math.round(lr.top), listBottom: Math.round(lr.bottom),
      scrollTop: list.scrollTop, scrollH: list.scrollHeight, clientH: list.clientHeight,
      text: (ai.querySelector('.aitxt') || {}).textContent || ''
    };
  });
  console.log('     idx: 回答=' + box.ansIdx + ' AI=' + box.aiIdx +
    ' | AI top=' + box.aiTop + ' h=' + box.aiH +
    ' | 回答 top=' + box.ansTop + ' bottom=' + box.ansBottom);

  chk('AI 块渲染出来了', box.found === true);
  chk('完整回答块也在（否则这条用例没意义）', box.hasAnswer === true);
  chk('DOM 顺序：AI 排在完整回答之后', box.found && box.hasAnswer && box.aiIdx > box.ansIdx,
    'ansIdx=' + box.ansIdx + ' aiIdx=' + box.aiIdx);
  chk('几何位置：AI 的顶边在完整回答的底边之下',
    box.found && box.hasAnswer && box.aiTop >= box.ansBottom,
    'aiTop=' + box.aiTop + ' ansBottom=' + box.ansBottom);
  chk('AI 块有实际高度（不是被压成一条线）', box.aiH > 40, 'h=' + box.aiH);

  // 要点不能被挤没：三块挤在小面板里时，最容易出的问题是列表高 0
  const bullets = await page.evaluate(() => {
    const items = document.querySelectorAll('#dockList .it[data-i]');
    if (!items.length) return { n: 0 };
    const first = items[0].getBoundingClientRect(), last = items[items.length - 1].getBoundingClientRect();
    const list = document.getElementById('dockList').getBoundingClientRect();
    return { n: items.length, h: Math.round(first.height), visible: first.top < list.bottom && last.bottom > list.top };
  });
  console.log('     要点：' + bullets.n + ' 条，首条可见=' + bullets.visible);
  chk('要点列表还在（没被 AI 块挤掉）', bullets.n > 0 && bullets.h > 10, JSON.stringify(bullets));

  // ---- 2) 画中画小窗（520×400）：同一套排序 ----
  console.log('\n[置顶小窗] 同一套排序');
  const pip = await page.evaluate(async () => {
    document.getElementById('btnPip').click();
    await new Promise(r => setTimeout(r, 900));
    const w = window.__itp.pipWin;
    if (!w || w.closed) return { open: false };
    const d = w.document;
    const wrap = d.getElementById('wrap');
    const ai = wrap.querySelector('.ai');
    const ans = wrap.querySelector('.answer');
    const kids = Array.prototype.slice.call(wrap.children);
    const r = ai ? ai.getBoundingClientRect() : null;
    const ar = ans ? ans.getBoundingClientRect() : null;
    return {
      open: true,
      hasAi: !!ai, hasAnswer: !!ans,
      aiIdx: ai ? kids.indexOf(ai) : -1,
      ansIdx: ans ? kids.indexOf(ans) : -1,
      aiTop: r ? Math.round(r.top) : null,
      aiH: r ? Math.round(r.height) : null,
      ansBottom: ar ? Math.round(ar.bottom) : null,
      hasai: wrap.classList.contains('hasai'),
      vh: w.innerHeight,
      kids: kids.map(function (el) {
        var b = el.getBoundingClientRect();
        return (el.className || el.tagName) + ':' + Math.round(b.height) + '@' + Math.round(b.top);
      })
    };
  });
  if (!pip.open) {
    console.log('  · 这台机器没开成小窗（画中画被拦），跳过小窗用例');
  } else {
    console.log('     idx: 回答=' + pip.ansIdx + ' AI=' + pip.aiIdx + ' | AI top=' + pip.aiTop + ' h=' + pip.aiH);
    console.log('     布局 = ' + pip.kids.join('  '));
    chk('小窗里 AI 块渲染出来了', pip.hasAi === true);
    chk('小窗 DOM 顺序：AI 在完整回答之后', pip.aiIdx > pip.ansIdx, 'ansIdx=' + pip.ansIdx + ' aiIdx=' + pip.aiIdx);
    chk('小窗几何：AI 顶边在完整回答底边之下', pip.aiTop >= pip.ansBottom,
      'aiTop=' + pip.aiTop + ' ansBottom=' + pip.ansBottom);
    chk('小窗里三块共享高度（hasai 生效）', pip.hasai === true);
    chk('小窗 AI 块没掉出窗口', pip.aiTop + pip.aiH <= pip.vh, (pip.aiTop + pip.aiH) + ' vs ' + pip.vh);
  }

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  await browser.close();
  process.exit(fail ? 1 : 0);
})();
