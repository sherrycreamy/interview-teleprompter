/* 「没有对得上的题卡 → 自动生成 AI 回答 → 显示在悬浮窗」端到端。
   前置：ollama serve + asr_server.py 都在跑（生成走 8787 代理到本机模型）。
   跑法：node tools/auto_gen_float_test.cjs

   钉住四件事：
     1. 题库里没有的问题是「未命中」，不用点任何按钮就自动出答案；
     2. 答案同时出现在主界面 aiBox 和页内悬浮面板里（置顶小窗用同一段 HTML 与同一份状态）；
     3. 匹配到正经卡片时，AI 草稿自动让位，不会和卡片打架；
     4. 同一句话不会被反复送去生成（定稿会触发多次，不能每次都烧一遍模型）。 */
const puppeteer = require('puppeteer');
const path = require('path');
const here = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const chk = (n, c, e) => { c ? (pass++, console.log('  ✓ ' + n)) : (fail++, console.log('  ✗ ' + n + (e ? '  → ' + e : ''))); };

/* 一句「零结果」的话：必须真的一句都对不上，才会走兜底。
   注意别用「你平时喜欢看什么纪录片」这类——它带「你」「喜欢」，引擎会判成「中」
   并配一张不相干的卡，那属于「命中了卡」，按新规则不再生成 AI 答案。 */
const NO_CARD_Q = '刚才那场球赛谁赢了';

(async () => {
  const browser = await puppeteer.launch({
    headless: 'new',
    // 注意：不要再加 --proxy-bypass-list=<-loopback>，那是「取消」默认的 loopback 绕过，
    // 会让 127.0.0.1:8787 的请求被系统代理吞掉，生成一直挂到超时。
    args: ['--no-sandbox']
  });
  const page = await browser.newPage();
  // 按真实桌面尺寸测：默认的 800×600 会走单列布局，测不出「右栏底部掉出视口」这类问题
  await page.setViewport({ width: 1440, height: 900 });
  const errs = [];
  page.on('pageerror', e => errs.push('PAGEERROR ' + e.message));

  let genCalls = 0;
  // 只数 POST：file:// 页面调 127.0.0.1 属跨域，Content-Type: application/json 会先发一次
  // OPTIONS 预检，URL 也是 /generate。把预检算进来，就会误判成「重复生成」。
  page.on('request', req => {
    if (/\/generate$/.test(req.url()) && req.method() === 'POST') genCalls++;
  });

  await page.goto('file://' + here + '/index.html?debug=1', { waitUntil: 'domcontentloaded' });
  // 清掉旧存档，确保走「默认开启」这条新路径
  await page.evaluate(() => {
    localStorage.removeItem('itp.settings.v1');
    localStorage.removeItem('itp.settings.ver');
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(800);
  await page.evaluate(() => { document.getElementById('helpModal').hidden = true; });

  const autoOn = await page.evaluate(() => !!(window.__itp && window.__itp.settings.autoGenerate));
  chk('兜底生成默认是开的（用户不用去设置里找开关）', autoOn === true, String(autoOn));

  // 打开页内悬浮面板：它就是「悬浮窗」在无画中画权限时的形态
  await page.$eval('#btnDock', el => el.click());
  await sleep(300);
  chk('悬浮窗已打开', await page.evaluate(() => !document.getElementById('dockPanel').hidden));

  // ---- 1) 题库里没有的问题：不点任何按钮，自动出答案 ----
  await page.evaluate(q => {
    const inp = document.getElementById('manualInput');
    inp.value = q;
    document.getElementById('btnManual').click();
  }, NO_CARD_Q);

  // 先确认「生成中」这个状态真的被表达出来了（不是白屏等 15 秒）
  await page.waitForFunction(() => {
    const s = window.__itp;
    return s && s.generating === true;
  }, { timeout: 15000 }).catch(() => {});
  const busy = await page.evaluate(() => ({
    ai: /生成/.test(document.getElementById('aiText').textContent || ''),
    dock: !!document.querySelector('#dockList .ai .wait')
  }));
  chk('生成期间主界面显示「生成中」', busy.ai === true, JSON.stringify(busy));
  chk('生成期间悬浮窗也显示「生成中」', busy.dock === true, JSON.stringify(busy));

  // 以内部状态为准：首次加载模型可能要 50 秒以上，不能拿固定秒数卡
  await page.waitForFunction(() => {
    const s = window.__itp;
    return s && !s.generating && (s.generated || s.genError);
  }, { timeout: 240000 });

  const main = await page.evaluate(() => ({
    text: document.getElementById('aiText').textContent.trim(),
    hidden: document.getElementById('aiBox').hidden,
    info: document.getElementById('matchInfo').textContent.trim()
  }));
  console.log('     aiText = ' + main.text.slice(0, 90));
  chk('主界面出现了 AI 回答', main.hidden === false && main.text.length > 15, JSON.stringify(main).slice(0, 160));
  chk('状态栏追加了「已给 AI 参考」', /已给 AI 参考/.test(main.info), main.info);

  // hidden=false 不等于「看得见」：还得确认它真的有高度、且没被挤出视口
  const boxRect = await page.evaluate(() => {
    const r = document.getElementById('aiBox').getBoundingClientRect();
    return { h: Math.round(r.height), top: Math.round(r.top), vh: innerHeight };
  });
  chk('主界面 AI 块有实际高度且在视口内', boxRect.h > 60 && boxRect.top < boxRect.vh,
    JSON.stringify(boxRect));

  // ---- 2) 同一段答案必须出现在悬浮窗里 ----
  const dock = await page.evaluate(() => {
    const ai = document.querySelector('#dockList .ai');
    if (!ai) return { found: false };
    const lab = ai.querySelector('.lab');
    const r = ai.getBoundingClientRect();
    return {
      found: true,
      text: (ai.querySelector('.aitxt') || {}).textContent || '',
      label: lab ? lab.textContent : '',
      first: ai === document.getElementById('dockList').firstElementChild,
      h: Math.round(r.height)
    };
  });
  console.log('     dock.ai.label = ' + (dock.label || '') + '  h=' + dock.h);
  chk('悬浮窗里出现了 AI 区块', dock.found === true);
  chk('悬浮窗 AI 区块有实际高度（不是 0 高看不清）', dock.h > 30, 'h=' + dock.h);
  chk('悬浮窗里的正文与主界面一致', dock.found && dock.text.trim() === main.text,
    (dock.text || '').slice(0, 60) + ' vs ' + main.text.slice(0, 60));
  chk('AI 区块排在最前面（没被速查列表挤到下面）', dock.first === true);

  const afterFirst = genCalls;
  chk('确实只发了一次生成请求', afterFirst === 1, 'genCalls=' + afterFirst);

  // ---- 3) 同一句话再定稿一次：不许重复烧模型 ----
  await page.evaluate(q => {
    const inp = document.getElementById('manualInput');
    inp.value = q;
    document.getElementById('btnManual').click();
  }, NO_CARD_Q);
  await sleep(1500);
  chk('同一句话不会重复生成', genCalls === afterFirst, 'genCalls=' + genCalls);

  // ---- 4) 换成题库里确凿命中的题：AI 草稿让位给卡片 ----
  //    这句实测 25.5 分「高」。高匹配不该再烧一次模型，也不该被 AI 块挡住。
  const realQ = '你怎么看待 AI 原生工作流';
  const beforeReal = genCalls;
  await page.evaluate(q => {
    const inp = document.getElementById('manualInput');
    inp.value = q;
    document.getElementById('btnManual').click();
  }, realQ);
  await sleep(800);
  const after = await page.evaluate(() => ({
    card: document.getElementById('cardTitle').textContent.trim(),
    aiHidden: document.getElementById('aiBox').hidden,
    dockAi: !!document.querySelector('#dockList .ai')
  }));
  console.log('     cardTitle = ' + after.card.slice(0, 40));
  chk('匹配到了题库里的卡', after.card.length > 2 && after.card !== '等待面试官提问', after.card);
  chk('主界面 AI 块已收起（不再和卡片打架）', after.aiHidden === true);
  chk('悬浮窗 AI 块也已收起', after.dockAi === false);
  chk('高匹配不会再去请求模型', genCalls === beforeReal, 'genCalls ' + beforeReal + '→' + genCalls);

  // ---- 5) 命中了题卡（哪怕只是「中」）就不该再给 AI 答案 ----
  // 这是用户明确要求的规则：AI 回答只在「一张卡都对不上」时出现，
  // 一旦屏幕上有卡片，AI 块必须收起，免得两份内容互相干扰。
  const beforeMid = genCalls;
  await page.evaluate(() => {
    const inp = document.getElementById('manualInput');
    inp.value = '你平时喜欢看什么类型的纪录片';   // 实测判「中」，会命中一张卡
    document.getElementById('btnManual').click();
  });
  await sleep(1600);
  const mid = await page.evaluate(() => ({
    info: (document.getElementById('matchInfo').textContent || ''),
    card: (document.getElementById('cardTitle').textContent || '').trim(),
    aiHidden: document.getElementById('aiBox').hidden,
    dockAi: !!document.querySelector('#dockList .ai'),
    aiOn: window.__itp ? window.__itp.aiOn : null
  }));
  console.log('     mid.info = ' + mid.info + ' / card = ' + mid.card.slice(0, 24));
  chk('这句命中了题卡（不是未命中）', /匹配度/.test(mid.info) && !/未命中/.test(mid.info), mid.info);
  chk('命中题卡时不再请求模型', genCalls === beforeMid, beforeMid + '→' + genCalls);
  chk('命中题卡时主界面 AI 块隐藏', mid.aiHidden === true);
  chk('命中题卡时悬浮窗里也没有 AI 块', mid.dockAi === false);
  chk('AI 状态已关闭（aiOn=false）', mid.aiOn === false, String(mid.aiOn));

  // ---- 6) 关掉开关就不再自动生成 ----
  await page.evaluate(() => {
    localStorage.setItem('itp.settings.ver', '2');   // 标记已升级，免得被迁移强制打开
    const raw = JSON.parse(localStorage.getItem('itp.settings.v1') || '{}');
    raw.autoGenerate = false;
    localStorage.setItem('itp.settings.v1', JSON.stringify(raw));
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(800);
  await page.evaluate(() => { document.getElementById('helpModal').hidden = true; });
  const before = genCalls;
  await page.evaluate(q => {
    const inp = document.getElementById('manualInput');
    inp.value = q;
    document.getElementById('btnManual').click();
  }, '你养过什么宠物吗');
  await sleep(1500);
  chk('设置里关掉后不再自动请求模型', genCalls === before, 'genCalls=' + genCalls);
  chk('关掉后 AI 块保持隐藏', await page.evaluate(() => document.getElementById('aiBox').hidden === true));

  chk('页面无 JS 报错', errs.length === 0, errs.slice(0, 2).join(' | '));

  console.log('\n==== 自动兜底 + 悬浮窗: ' + pass + ' 通过 / ' + fail + ' 失败 ====');
  await browser.close();
  process.exit(fail ? 1 : 0);
})();
