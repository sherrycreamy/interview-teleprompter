/* 顶栏「AI 兜底」滑块：开 / 关要真的生效，而且和设置里的复选框是同一个开关。

   钉住四件事：
     1. 默认是开的（存档里 autoGenerate=true 时滑块就是绿的）；
     2. 关掉之后，没命中题卡的问题**不再请求模型**；再打开又立刻恢复；
     3. 关掉时在途的生成被作废（不会十几秒后又冒出一份）；
     4. 设置弹窗里那个复选框和滑块双向一致，不存在「界面说开、实际是关」。

   跑法：node tools/ai_switch_test.cjs（需要页面静态服务 8123 在跑） */
const puppeteer = require('puppeteer');
const URL = 'http://127.0.0.1:8123/index.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const chk = (n, ok, extra) => {
  ok ? (pass++, console.log('  ✓ ' + n)) : (fail++, console.log('  ✗ ' + n + (extra ? '  → ' + extra : '')));
};

const NO_CARD_Q = '刚才那场球赛谁赢了';   // 零结果，保证走兜底分支

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 60000 });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', e => console.log('  ! PAGEERROR ' + e.message));

  await page.setRequestInterception(true);
  const asked = [];
  page.on('request', req => {
    if (/\/generate$/.test(req.url()) && req.method() === 'POST') {
      asked.push(1);
      // 挂 3 秒再回：用来验证「关掉开关时在途请求被作废」
      return setTimeout(() => req.respond({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8', 'Access-Control-Allow-Origin': '*' },
        body: 'data: {"model":"stub"}\n\ndata: {"d":"占位"}\n\ndata: {"done":true,"text":"占位"}\n\n'
      }).catch(() => {}), 3000);
    }
    req.continue();
  });

  await page.goto(URL + '?debug=1', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => {
    localStorage.removeItem('itp.settings.v1');
    localStorage.setItem('itp.settings.ver', '2');   // 跳过一次性迁移，直接吃默认值
  });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(700);
  await page.evaluate(() => { document.getElementById('helpModal').hidden = true; });

  // ---- 1) 滑块存在、默认开、看得见 ----
  console.log('\n[初始] 滑块在顶栏、默认打开');
  const init = await page.evaluate(() => {
    const sw = document.getElementById('swAiFallback');
    if (!sw) return { found: false };
    const r = document.getElementById('aiSwitch').getBoundingClientRect();
    const track = document.querySelector('#aiSwitch .sw-track').getBoundingClientRect();
    return {
      found: true, checked: sw.checked, setting: !!window.__itp.settings.autoGenerate,
      w: Math.round(r.width), h: Math.round(r.height), top: Math.round(r.top),
      trackW: Math.round(track.width), trackH: Math.round(track.height),
      vh: innerHeight
    };
  });
  chk('顶栏有滑块', init.found === true);
  chk('默认是打开状态（和存档一致）', init.checked === true && init.setting === true, JSON.stringify(init));
  chk('滑块有尺寸且在视口内（不是 display:none）',
    init.w > 40 && init.h > 20 && init.top < init.vh && init.trackW > 20, JSON.stringify(init));

  // ---- 2) 关掉 → 不请求模型 ----
  console.log('\n[关闭] 没命中题卡时不再请求模型');
  await page.$eval('#swAiFallback', el => el.click());   // 真点一下，走 onchange
  await sleep(300);
  const off = await page.evaluate(() => ({
    checked: document.getElementById('swAiFallback').checked,
    setting: !!window.__itp.settings.autoGenerate,
    saved: JSON.parse(localStorage.getItem('itp.settings.v1') || '{}').autoGenerate
  }));
  chk('滑块变灰（checked=false）', off.checked === false);
  chk('设置项真的关了', off.setting === false, String(off.setting));
  chk('关掉的状态写进了 localStorage', off.saved === false, String(off.saved));

  const before = asked.length;
  await page.evaluate(q => {
    document.getElementById('manualInput').value = q;
    document.getElementById('btnManual').click();
  }, NO_CARD_Q);
  await sleep(1200);
  chk('关掉后不再请求模型', asked.length === before, before + '→' + asked.length);

  // ---- 3) 再打开 → 立刻恢复 ----
  console.log('\n[打开] 恢复自动生成');
  await page.$eval('#swAiFallback', el => el.click());
  await sleep(200);
  const onAgain = await page.evaluate(() => !!window.__itp.settings.autoGenerate);
  chk('滑块变回打开', onAgain === true);

  const before2 = asked.length;
  await page.evaluate(q => {
    document.getElementById('manualInput').value = q;
    document.getElementById('btnManual').click();
  }, NO_CARD_Q);
  await sleep(1200);
  chk('打开后重新请求模型', asked.length > before2, before2 + '→' + asked.length);

  // 这句在 3 秒后才会回：趁现在（生成中）把开关关掉，验证在途请求被作废
  await page.waitForFunction(() => window.__itp && window.__itp.generating === true, { timeout: 5000 }).catch(() => {});
  await page.$eval('#swAiFallback', el => el.click());
  const dropped = await page.evaluate(() => ({
    generating: window.__itp.generating, aiOn: window.__itp.aiOn
  }));
  chk('关掉开关时在途生成被立刻作废', dropped.generating === false && dropped.aiOn === false, JSON.stringify(dropped));

  await sleep(3500);   // 等那段迟到的响应回来
  const late = await page.evaluate(() => ({
    aiOn: window.__itp.aiOn, text: window.__itp.generated || '',
    boxHidden: document.getElementById('aiBox').hidden
  }));
  chk('迟到的响应不会把 AI 块又弹出来', late.aiOn === false && late.boxHidden === true, JSON.stringify(late));

  // ---- 4) 和设置里的复选框双向一致 ----
  console.log('\n[同步] 设置弹窗里的复选框 ↔ 顶栏滑块');
  await page.evaluate(() => { document.getElementById('settingsModal').hidden = false; });
  await page.evaluate(() => { document.getElementById('setAutoGenerate').checked = true; });
  await page.evaluate(() => { document.getElementById('btnSettingsSave').click(); });
  await sleep(300);
  const synced = await page.evaluate(() => ({
    sw: document.getElementById('swAiFallback').checked,
    setting: !!window.__itp.settings.autoGenerate
  }));
  chk('设置里打开后，顶栏滑块也变成打开', synced.sw === true && synced.setting === true, JSON.stringify(synced));

  await page.evaluate(() => { document.getElementById('setAutoGenerate').checked = false; });
  await page.evaluate(() => { document.getElementById('btnSettingsSave').click(); });
  await sleep(300);
  const synced2 = await page.evaluate(() => ({
    sw: document.getElementById('swAiFallback').checked,
    setting: !!window.__itp.settings.autoGenerate
  }));
  chk('设置里关掉后，顶栏滑块也变灰', synced2.sw === false && synced2.setting === false, JSON.stringify(synced2));

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  await browser.close();
  process.exit(fail ? 1 : 0);
})();
