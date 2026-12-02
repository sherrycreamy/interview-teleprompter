/* 「AI 生成」端到端：本机 Ollama 真连、真出字；模型名对不上时要说清楚，而不是甩 404。
   前置：ollama serve 在跑 + asr_server.py 在跑。
   跑法：node tools/ai_gen_test.cjs */
const puppeteer = require('puppeteer');
const path = require('path');
const here = path.resolve(__dirname, '..');
const sleep = ms => new Promise(r => setTimeout(r, ms));
let pass = 0, fail = 0;
const chk = (n, c, e) => { c ? (pass++, console.log('  ✓ ' + n)) : (fail++, console.log('  ✗ ' + n + (e ? '  → ' + e : ''))); };

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
  const page = await browser.newPage();
  const errs = [];
  page.on('pageerror', e => errs.push('PAGEERROR ' + e.message));
  await page.goto('file://' + here + '/index.html?debug=1', { waitUntil: 'domcontentloaded' });
  await sleep(600);
  await page.evaluate(() => { document.getElementById('helpModal').hidden = true; });

  // ---- 1) 检测按钮：必须列出本机模型，而不是只说「已连上」----
  await page.$eval('#btnCheckLlm', el => el.click());
  await page.waitForFunction(() => {
    const t = document.getElementById('llmState').textContent || '';
    return t && !t.includes('检测中');
  }, { timeout: 20000 });
  const llmState = await page.$eval('#llmState', el => el.textContent);
  console.log('     llmState = ' + llmState);
  chk('检测结果里列出了本机模型', /本机模型：/.test(llmState), llmState);
  chk('检测结果带上了实际要用的模型名', /已连上 · 用 qwen|已连上 · 用 deepseek/.test(llmState), llmState);

  // ---- 2) 点「AI 生成」：真出字，且注明用的是哪个模型 ----
  await page.evaluate(() => { document.getElementById('questionInput').value = '你怎么看待 AI 原生工作流'; });
  await page.$eval('#btnAiGen', el => el.click());
  await page.waitForFunction(() => {
    const spin = document.getElementById('aiSpinner');
    const t = (document.getElementById('aiText').textContent || '').trim();
    if (t.includes('生成中')) return false;          // 还在转圈
    if (spin && !spin.hidden) return false;
    return t.length > 0;
  }, { timeout: 180000 });
  const ai = await page.evaluate(() => ({
    text: document.getElementById('aiText').textContent.trim(),
    note: document.getElementById('aiNote').textContent.trim(),
    hidden: document.getElementById('aiBox').hidden
  }));
  console.log('     aiText = ' + ai.text.slice(0, 80));
  console.log('     aiNote = ' + ai.note.slice(0, 120));
  chk('AI 生成出了正文', ai.text.length > 10, JSON.stringify(ai).slice(0, 160));
  chk('正文里没有 404 / Not Found 之类原始报错', !/404|Not Found|HTTPError/.test(ai.text), ai.text.slice(0, 80));
  chk('落款写明了实际使用的模型', /由本地 .+ 生成/.test(ai.note), ai.note);

  // ---- 3) 页面无 JS 报错 ----
  chk('页面无 JS 报错', errs.length === 0, errs.slice(0, 2).join(' | '));

  console.log('\n==== AI 生成: ' + pass + ' 通过 / ' + fail + ' 失败 ====');
  await browser.close();
  process.exit(fail ? 1 : 0);
})();
