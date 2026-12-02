#!/usr/bin/env node
/* 前端幻觉过滤回归：用户实际看到的两句话必须在浏览器一侧也挡得住，
   并且 client(HALLUC_KEYS) 与 server(_STRONG_HALLUC) 词表必须一致。
   跑法：node tools/client_halluc_test.cjs                                    */
const fs = require('fs');
const vm = require('vm');
const path = require('path');

const here = path.resolve(__dirname, '..');
const src = fs.readFileSync(path.join(here, 'engine.js'), 'utf8');
const sandbox = { window: {}, console };
vm.createContext(sandbox);
vm.runInContext(src, sandbox);
const E = sandbox.window.MatchEngine;

let pass = 0;
const fails = [];
function chk(name, cond) {
  if (cond) pass++;
  else fails.push(name);
}

// app.js 里的 isGhost()：三类假文本共用同一个判断
function isGhost(t) {
  return !t || E.looksLikeHallucination(t) || E.looksLikePromptEcho(t) || E.looksLikeLoop(t);
}

// ---- 1) 用户实测到的句子必须命中 ----
const BAD = [
  '请在下方留言评论',
  '请在下方留言评论，我们下期再见',
  '这些问题是关于工作经济的问题。',
  '这些问题是关于工作经历的问题。',
  '接下来的问题是关于项目经历的问题',
  '感谢观看，记得点赞订阅',
  '字幕由某某字幕组提供',
  '请不吝点赞、订阅、转发、打赏支持明镜与点点栏目',
  '请留意,请留意,请留意'
];
BAD.forEach(function (s) { chk('命中：' + s, isGhost(s) === true); });

// ---- 2) 真实面试提问不能误杀 ----
const GOOD = [
  '你怎么看待 AI 原生工作流这个方向',
  '你之前那个项目里具体负责哪部分',
  '能说说你的订阅制产品是怎么设计的吗',
  '这个功能的验收标准是什么',
  '介绍一下你做的这个视频产品',
  '这些问题是关于你的项目的吗，能展开说说',
  '接下来的问题是关于你上一份工作的',
  '为什么想换工作'
];
GOOD.forEach(function (s) {
  chk('不误杀：' + s, isGhost(s) === false);
});

// ---- 3) 两端词表同步（改一处忘另一处是最容易复发的坑）----
const py = fs.readFileSync(path.join(here, 'asr_server.py'), 'utf8');
const block = py.slice(py.indexOf('_STRONG_HALLUC = ('), py.indexOf(')', py.indexOf('_STRONG_HALLUC = (')));
const pyKeys = (block.match(/"([^"]+)"/g) || []).map(function (s) { return s.slice(1, -1); });
const jsBlock = src.slice(src.indexOf('var HALLUC_KEYS = ['), src.indexOf('];', src.indexOf('var HALLUC_KEYS = [')));
const jsKeys = (jsBlock.match(/'([^']+)'/g) || []).map(function (s) { return s.slice(1, -1); });
const onlyPy = pyKeys.filter(function (k) { return jsKeys.indexOf(k) === -1; });
const onlyJs = jsKeys.filter(function (k) { return pyKeys.indexOf(k) === -1; });
chk('服务端词表全部同步到前端' + (onlyPy.length ? '（缺：' + onlyPy.join('/') + '）' : ''), onlyPy.length === 0);
chk('前端词表无服务端不认识的新词' + (onlyJs.length ? '（多：' + onlyJs.join('/') + '）' : ''), onlyJs.length === 0);

console.log('==== 客户端幻觉过滤: ' + pass + ' 通过 / ' + fails.length + ' 失败 ====');
fails.forEach(function (f) { console.log('  FAIL ' + f); });
process.exit(fails.length ? 1 : 0);
