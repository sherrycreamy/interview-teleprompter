/* 「什么情况才给 AI 答案」的规则表。

   用户明确要求：**只有没命中题卡时才显示 AI 回答**。
     命中 高 / 中  → 只显示卡片，AI 块收起，绝不请求模型
     低 / 未命中    → 走本地大模型兜底（若有卡在显示，也照给 AI，因为那张卡不是这题的答案）
     手动点「AI 生成」→ 任何时候都能强制要一份

   这里不点按钮、不跑模型，只调 matchQuestion 看「会不会去请求」——
   直接断言 aiOn / genFor 的变化，几秒钟跑完，比端到端快几十倍。

   跑法：node tools/ai_gate_test.cjs（需要页面静态服务 8123 在跑） */
const puppeteer = require('puppeteer');
const URL = 'http://127.0.0.1:8123/index.html';
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const chk = (n, ok, extra) => {
  ok ? (pass++, console.log('  ✓ ' + n)) : (fail++, console.log('  ✗ ' + n + (extra ? '  → ' + extra : '')));
};

(async () => {
  const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'], protocolTimeout: 60000 });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });

  // 拦掉真实生成请求：只关心「会不会发」，不关心「发出去的结果」
  await page.setRequestInterception(true);
  const asked = [];
  page.on('request', req => {
    if (/\/generate$/.test(req.url()) && req.method() === 'POST') {
      asked.push(1);
      // 不真打模型，直接回一个最小 SSE，免得每条用例等十几秒
      return req.respond({
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
        body: 'data: {"model":"stub"}\n\ndata: {"d":"占位"}\n\ndata: {"done":true,"text":"占位"}\n\n'
      });
    }
    req.continue();
  });

  await page.goto(URL + '?debug=1', { waitUntil: 'domcontentloaded' });
  await sleep(600);
  await page.evaluate(() => { const m = document.getElementById('helpModal'); if (m) m.hidden = true; });

  /* 每种匹配度都挑一句真实会说出口的话，先让引擎自己判，再按判出来的置信度核对预期，
     这样引擎调阈值时，这张表会跟着报「预期要改」，而不是悄悄失效。 */
  const CASES = [
    { q: '你怎么理解 AI 原生工作流', want: ['高'], expectAi: false, why: '库里原题，必须靠卡片' },
    { q: '你平时喜欢看什么类型的纪录片', want: ['中'], expectAi: false, why: '命中了中等匹配的卡，也算命中' },
    { q: '你今天早上吃的是什么', want: ['低', null], expectAi: true, why: '低分等于对不上，该给 AI' },
    { q: '刚才那场球赛谁赢了', want: [null], expectAi: true, why: '零结果，必须给 AI' }
  ];

  console.log('\n[规则] 命中 高/中 → 不给 AI；低/未命中 → 给 AI');
  for (const c of CASES) {
    const before = asked.length;
    const r = await page.evaluate(qq => {
      // 清掉上一次的状态，避免上一条用例的卡影响这一条
      window.__itp.currentCard = null;
      window.__itp.aiOn = false;
      window.__itp.generated = '';
      window.__itp.genFor = '';
      window.__itpApi.matchQuestion(qq, { noTimer: true });
      const s = window.__itp.results || [];
      return {
        n: s.length,
        conf: s[0] ? s[0].confidence : null,
        score: s[0] ? s[0].score : null,
        top: s[0] ? s[0].card.q.slice(0, 24) : '',
        card: window.__itp.currentCard ? window.__itp.currentCard.q.slice(0, 24) : '',
        genFor: window.__itp.genFor || '',
        aiOn: !!window.__itp.aiOn
      };
    }, c.q);
    await sleep(700);
    const fired = asked.length > before;
    const confText = r.conf === null ? '未命中' : r.conf;
    console.log('    ' + c.q + '  →  ' + confText + (r.score ? ' · ' + r.score : '') +
      '  | 卡：' + (r.card || '(无)').slice(0, 18) + '  | 请求模型：' + (fired ? '是' : '否') + '  (' + c.why + ')');

    chk('匹配度符合用例预期：' + c.q, c.want.indexOf(r.conf) !== -1,
      '实际=' + confText + '，预期=' + JSON.stringify(c.want));
    if (c.expectAi) {
      chk('该给 AI 的时候真的去请求了：' + c.q, fired === true, 'genFor=' + r.genFor);
    } else {
      chk('命中卡片时不请求模型：' + c.q, fired === false, 'genFor=' + r.genFor);
      chk('命中卡片时 AI 块是收起的：' + c.q, r.aiOn === false);
    }
  }

  // 手动点「AI 生成」是唯一能绕过规则的入口：命中了卡也允许要一份
  console.log('\n[例外] 手动点「AI 生成」不受规则限制');
  const beforeManual = asked.length;
  await page.evaluate(() => {
    document.getElementById('questionInput').value = '你怎么理解 AI 原生工作流';
    document.getElementById('btnAiGen').click();
  });
  await sleep(700);
  chk('命中高匹配卡时，手动点仍会请求模型', asked.length > beforeManual,
    beforeManual + '→' + asked.length);

  console.log('\n结果：' + pass + ' 通过 / ' + fail + ' 失败');
  await browser.close();
  process.exit(fail ? 1 : 0);
})();
