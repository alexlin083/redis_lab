const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
const NAMES = ['fixed', 'sliding'];
const MAX_DOTS = 100;
const panels = Object.fromEntries(NAMES.map((name) => [name, { allowed: 0, blocked: 0, resetAt: 0, seq: 0, latest: 0 }]));
let rule = null;
let clockOffset = 0; // 伺服器時間減去瀏覽器時間；視窗交界以伺服器時間為準
let lastSlot = null;
let lastSentAt = 0;

/** 更新某個演算法的一個數字。@param {string} name 演算法。@param {string} field 欄位。@param {string|number} value 內容。 */
const show = (name, field, value) => { $(name).querySelector(`[data-v="${field}"]`).textContent = value; };
/** 伺服器現在的時間。@returns {number} 毫秒。 */
const serverNow = () => Date.now() + clockOffset;

/** 在紀錄尾端加一格，超過上限時移除最舊的。@param {string} name 演算法。@param {string} type 樣式。@returns {HTMLElement} 新的格子。 */
function addDot(name, type) {
  const log = $(name).querySelector('.log');
  const dot = document.createElement('li');
  dot.className = type;
  log.append(dot);
  while (log.querySelectorAll('li:not(.split)').length > MAX_DOTS || log.firstChild.className === 'split') log.firstChild.remove();
  return dot;
}

/** 向一個演算法送出請求。@param {string} name 演算法。@returns {Promise<string>} ok、no、skip 或 error。 */
async function hit(name) {
  const panel = panels[name];
  const dot = addDot(name, 'wait');
  const seq = panel.seq += 1;
  let response;
  // 相對路徑：之後掛在 /redis-lab/ 底下也能運作
  try { response = await fetch(`api/test/${name}`, { method: 'POST' }); } catch { response = null; }
  if (!response || (!response.ok && response.status !== 429)) {
    dot.title = '沒有結果';
    $('status').textContent = response ? `伺服器錯誤（${response.status}）` : '連不到伺服器';
    return 'error';
  }
  const bypassed = response.headers.get('X-RateLimit-Status') === 'bypassed';
  const type = bypassed ? 'skip' : response.ok ? 'ok' : 'no';
  dot.className = type;
  dot.title = { skip: '未限流', ok: '放行', no: '阻擋' }[type];
  const field = response.ok ? 'allowed' : 'blocked';
  panel[field] += 1;
  show(name, field, panel[field]);
  // 同時送出時回應可能亂序，只採用最後送出的那一筆
  if (seq > panel.latest) {
    panel.latest = seq;
    show(name, 'remaining', bypassed ? '–' : response.headers.get('X-RateLimit-Remaining'));
    panel.resetAt = bypassed ? 0 : Date.now() + Number(response.headers.get('X-RateLimit-Reset')) * 1000;
  }
  if (bypassed) $('status').textContent = 'Redis 無法使用，請求已直接放行（Fail-Open）';
  return type;
}

/** 同時送給兩種演算法。@returns {Promise<string[]>} 依 NAMES 順序的結果。 */
function send() {
  const slot = Math.floor(serverNow() / (rule.windowSeconds * 1000));
  if (lastSlot !== null && slot !== lastSlot) NAMES.forEach((name) => addDot(name, 'split'));
  lastSlot = slot;
  lastSentAt = Date.now();
  return Promise.all(NAMES.map(hit));
}

/** 執行期間停用按鈕，避免互相干擾。@param {() => Promise<void>} task 工作。 */
async function exclusive(task) {
  const buttons = document.querySelectorAll('button');
  buttons.forEach((button) => { button.disabled = true; });
  try { await task(); } finally { buttons.forEach((button) => { button.disabled = false; }); }
}

/** 等到指定的伺服器時間，並顯示倒數。@param {number} target 伺服器時間（毫秒）。 */
async function waitUntil(target) {
  while (serverNow() < target) {
    $('status').textContent = `等待視窗交界：${Math.ceil((target - serverNow()) / 1000)} 秒`;
    await sleep(Math.min(200, Math.max(1, target - serverNow())));
  }
}

$('one').addEventListener('click', () => { $('status').textContent = ''; send(); });
$('burst').addEventListener('click', () => exclusive(async () => {
  $('status').textContent = '';
  for (let i = 0; i < 20; i += 1) await send();
}));
$('edge').addEventListener('click', () => exclusive(async () => {
  const windowMs = rule.windowSeconds * 1000;
  // 先讓前面的請求全部過期，兩種演算法才會從零開始
  const clearAt = Math.max(serverNow(), lastSentAt + clockOffset + windowMs);
  const boundary = Math.ceil((clearAt + 1500) / windowMs) * windowMs;
  /** 同時送出一輪，數量等於上限。@returns {Promise<string[][]>} 結果。 */
  const round = () => Promise.all(Array.from({ length: rule.limit }, send));
  await waitUntil(boundary - 1000);
  const first = await round();
  await waitUntil(boundary + 200);
  const results = [...first, ...await round()];
  if (results.flat().some((type) => type === 'skip' || type === 'error')) return;
  const passed = NAMES.map((_, i) => results.filter((pair) => pair[i] === 'ok').length);
  $('status').textContent = `上限是 ${rule.limit} 次。交界前後約 1 秒內送出 ${results.length} 次：Fixed 放行 ${passed[0]} 次，Sliding 放行 ${passed[1]} 次`;
}));

setInterval(() => {
  for (const name of NAMES) {
    const panel = panels[name];
    if (!panel.resetAt) { show(name, 'reset', '–'); continue; }
    const left = Math.ceil((panel.resetAt - Date.now()) / 1000);
    if (left > 0) { show(name, 'reset', `${left} 秒`); continue; }
    panel.resetAt = 0;
    // Fixed 到交界會全部恢復；Sliding 是逐一恢復，要等下一次請求才知道還剩幾次
    show(name, 'remaining', name === 'fixed' ? rule.limit : '有名額');
  }
}, 200);

document.querySelectorAll('button').forEach((button) => { button.disabled = true; });
try {
  const before = Date.now();
  const setup = await (await fetch('api/setup')).json();
  clockOffset = setup.now - (before + Date.now()) / 2;
  rule = setup.rule;
  $('version').textContent = `版本：${setup.version ?? '本機開發版'}`;
  $('rule').textContent = `每個 IP 每 ${rule.windowSeconds} 秒最多 ${rule.limit} 次`;
  NAMES.forEach((name) => show(name, 'remaining', rule.limit));
  document.querySelectorAll('button').forEach((button) => { button.disabled = false; });
} catch { $('rule').textContent = '無法讀取規則，請重新整理頁面'; }
