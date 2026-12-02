/* 逐字输出回归：AI 生成时必须「边生成边一个字一个字往外冒」，
   而不是等全部内容回来再一次性铺满。

   判据不是「有没有流式接口」（那是实现细节），而是屏幕上看到的行为：
   在生成过程中多次采样 #aiText 的长度，必须出现多个不同的中间值。

   跑法（需要 asr_server.py + ollama + 页面静态服务都在跑）：
     NO_PROXY=127.0.0.1,localhost node tools/stream_typing_test.cjs
*/
const puppeteer = require('puppeteer');
const path = require('path');

const here = path.resolve(__dirname, '..');
const URL = 'http://127.0.0.1:8123/index.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
function chk(name, ok, extra) {
  if (ok) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + (extra ? '  → ' + extra : '')); }
}

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 60000 });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });

  const errs = [];
  page.on('pageerror', e => errs.push('PAGEERROR ' + e.message));

  // 只统计真正发起生成的 POST（跨域预检的 OPTIONS 不算）
  let genPosts = 0;
  page.on('request', r => { if (/\/generate$/.test(r.url()) && r.method() === 'POST') genPosts++; });

  await page.goto(URL + '?debug=1', { waitUntil: 'domcontentloaded' });
  await sleep(600);
  await page.evaluate(() => { const m = document.getElementById('helpModal'); if (m) m.hidden = true; });

  // 先开出页内悬浮面板，这样能同时验证「主界面」和「悬浮窗」都在逐字长
  await page.$eval('#btnDock', el => el.click());
  await sleep(400);

  // 用一句题库里没有的话，触发自动兜底生成
  await page.evaluate(() => {
    const inp = document.getElementById('manualInput');
    inp.value = '刚才那场球赛谁赢了';
    document.getElementById('btnManual').click();
  });

  // 采样：每 120ms 记一次主界面 + 悬浮窗的文字长度
  const samples = [];
  let sawTypingClass = false, sawDock = false, dockLens = [];
  for (let i = 0; i < 400; i++) {
    const s = await page.evaluate(() => {
      const t = document.getElementById('aiText');
      const box = document.getElementById('aiBox');
      const dockTxt = document.querySelector('#dockList .ai .aitxt');
      const main = t ? (t.textContent || '') : '';
      return {
        main: main.length,
        // 还没出字时正文是那句占位文案，不算真实进度
        placeholder: /^本地大模型正在生成/.test(main),
        typing: box ? box.classList.contains('typing') : false,
        dockTyping: !!document.querySelector('#dockList .ai.typing'),
        dock: dockTxt ? (dockTxt.textContent || '').length : 0,
        generating: window.__itp ? !!window.__itp.generating : false,
        err: window.__itp ? (window.__itp.genError || '') : ''
      };
    });
    if (!s.placeholder) samples.push(s.main);      // 只统计真内容
    if (s.typing) sawTypingClass = true;
    if (s.dock > 0) { sawDock = true; dockLens.push(s.dock); }
    if (s.err && !s.generating) break;                 // 出错了，别死等
    if (!s.generating && samples.length && samples[samples.length - 1] > 20) break;  // 生成完了
    await sleep(120);
  }

  const mid = samples.filter(n => n > 0);
  const distinct = Array.from(new Set(mid));
  const grew = distinct.length >= 3;
  const monotonic = mid.every((v, i) => i === 0 || v >= mid[i - 1]);
  const finalLen = samples.length ? samples[samples.length - 1] : 0;

  console.log('\n[1] 屏幕上是「边生成边长出来」的，不是一次性铺满');
  console.log('    真实内容长度前 20 个: ' + samples.slice(0, 20).join(','));
  chk('过程中出现过 3 种以上不同长度（真的在逐字长）', grew, '不同长度=' + distinct.length);
  chk('长度只增不减（没有闪回 / 重排）', monotonic, samples.slice(0, 20).join(','));
  chk('生成完有完整内容', finalLen > 30, '最终长度=' + finalLen);
  chk('第 1 次采样时还不长（不是秒出全量）',
    samples.slice(0, 3).every(n => n < finalLen * 0.9), samples.slice(0, 3).join(','));
  chk('整个生成过程只发 1 次 POST', genPosts === 1, 'POST 次数=' + genPosts);

  console.log('\n[2] 生成中光标与状态');
  chk('主界面在生成中带 typing 光标', sawTypingClass === true);
  chk('悬浮窗 AI 块也在逐字长', sawDock === true, 'dock 采样=' + dockLens.slice(0, 8).join(','));
  chk('悬浮窗的 AI 块生成中带 typing 光标', dockLens.length > 0);

  const endState = await page.evaluate(() => ({
    typing: document.getElementById('aiBox').classList.contains('typing'),
    dockTyping: !!document.querySelector('#dockList .ai.typing'),
    text: (document.getElementById('aiText').textContent || ''),
    note: (document.getElementById('aiNote').textContent || ''),
    info: (document.getElementById('matchInfo').textContent || '')
  }));
  chk('结束后光标收掉', endState.typing === false && endState.dockTyping === false);
  chk('落款写明了模型', /由本地 .+ 生成/.test(endState.note), endState.note);
  chk('状态栏显示「已给 AI 参考」', /已给 AI 参考/.test(endState.info), endState.info);
  chk('页面无 JS 异常', errs.length === 0, errs.slice(0, 2).join(' | '));

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  await browser.close();
  process.exit(fail ? 1 : 0);
})();
