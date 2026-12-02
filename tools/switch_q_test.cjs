/* 生成途中换题的防串号：上一题的流还在读，绝不能把它的半截答案写到屏幕上。
   跑法：NO_PROXY=127.0.0.1,localhost node tools/switch_q_test.cjs
*/
const puppeteer = require('puppeteer');
const path = require('path');
const URL = 'http://127.0.0.1:8123/index.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const chk = (n, ok, x) => { ok ? (pass++, console.log('  ✓ ' + n)) : (fail++, console.log('  ✗ ' + n + (x ? ' → ' + x : ''))); };
(async () => {
  const b = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 60000 });
  const p = await b.newPage();
  await p.setViewport({ width: 1440, height: 900 });
  await p.goto(URL + '?debug=1', { waitUntil: 'domcontentloaded' });
  await sleep(600);
  await p.evaluate(() => { const m = document.getElementById('helpModal'); if (m) m.hidden = true; });
  const send = q => p.evaluate(qq => {
    document.getElementById('manualInput').value = qq;
    document.getElementById('btnManual').click();
  }, q);
  await send('刚才那场球赛谁赢了');
  // 等到真的开始出字，再换成另一题
  await p.waitForFunction(() => (window.__itp.generated || '').length > 8, { timeout: 90000 });
  const firstPartial = await p.evaluate(() => window.__itp.generated);
  await send('这首歌的副歌部分叫什么名字');
  await sleep(1200);
  const after = await p.evaluate(() => ({ gen: window.__itp.generated, for: window.__itp.genFor, seq: window.__itp.genSeq }));
  chk('换题后旧答案立刻清空（没有把上一题的半截留在屏幕上）', !after.gen.includes(firstPartial.slice(0, 8)) || after.gen.length < 10, JSON.stringify(after.gen.slice(0, 40)));
  chk('genFor 已指向新问题', /副歌/.test(after.for), after.for);
  // 等第二题生成完，确认落的是第二题的答案而不是第一题的
  await p.waitForFunction(() => !window.__itp.generating && (window.__itp.generated || '').length > 20, { timeout: 150000 });
  const fin = await p.evaluate(() => ({ gen: window.__itp.generated, err: window.__itp.genError }));
  // 两题答案内容不可预测，用「不以第一题那半截开头」来判断没串号
  chk('最终显示的是第二题的答案（不是第一题的残留）',
    fin.gen !== firstPartial && !fin.gen.startsWith(firstPartial.slice(0, 6)),
    'first=' + firstPartial.slice(0, 20) + ' / fin=' + fin.gen.slice(0, 40));
  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  await b.close();
  process.exit(fail ? 1 : 0);
})();
