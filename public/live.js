const $ = (id) => document.getElementById(id);
const NAMES = ['fixed', 'sliding'];
const HEIGHT = 140;
const PAD = { top: 16, right: 0, bottom: 20, left: 28 };
let latest = null;
let hover = null; // 滑鼠停在第幾秒；兩張圖一起標示
let source = null;

/** 建立 SVG 元素。@param {string} tag 標籤。@param {object} attrs 屬性。@param {string} [text] 文字。@returns {SVGElement} 元素。 */
function svg(tag, attrs, text) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
  if (text !== undefined) node.textContent = text;
  return node;
}

/** 上方圓角的長條。@returns {string} path。 */
function bar(x, y, width, height, rounded) {
  const r = rounded ? Math.min(4, width / 2, height) : 0;
  return `M${x},${y + height}V${y + r}Q${x},${y} ${x + r},${y}H${x + width - r}Q${x + width},${y} ${x + width},${y + r}V${y + height}Z`;
}

const ago = (index) => (index === 59 ? '現在' : `${59 - index} 秒前`);

/** 依最新資料重畫兩張圖。兩張圖用同一個刻度，高度才能直接比較。 */
function draw() {
  if (!latest) return;
  const peak = Math.max(...latest.flatMap((row) => [row[0] + row[1], row[2] + row[3]]));
  const max = Math.max(10, Math.ceil(peak / 10) * 10);
  NAMES.forEach((name, n) => {
    const figure = $(`chart-${name}`);
    const plot = figure.querySelector('.plot');
    const width = plot.clientWidth;
    const step = (width - PAD.left - PAD.right) / 60;
    const inner = HEIGHT - PAD.top - PAD.bottom;
    const base = PAD.top + inner;
    const rows = latest.map((row) => row.slice(n * 2, n * 2 + 2));
    const total = [0, 1].map((k) => rows.reduce((sum, row) => sum + row[k], 0));
    const root = svg('svg', { width, height: HEIGHT, role: 'img', 'aria-label': `最近 60 秒放行 ${total[0]} 次，阻擋 ${total[1]} 次` });
    for (const value of [0, max]) {
      const y = base - (value / max) * inner;
      root.append(svg('line', { x1: PAD.left, x2: width, y1: y, y2: y }), svg('text', { x: PAD.left - 6, y: y + 4, 'text-anchor': 'end' }, value));
    }
    root.append(svg('text', { x: PAD.left, y: HEIGHT - 4 }, '60 秒前'), svg('text', { x: width, y: HEIGHT - 4, 'text-anchor': 'end' }, '現在'));
    if (hover !== null) root.append(svg('rect', { class: 'cursor', x: PAD.left + hover * step, y: PAD.top, width: step, height: inner }));
    rows.forEach(([allowed, blocked], i) => {
      const x = PAD.left + i * step + 1;
      const w = Math.max(1, step - 2);
      const low = (allowed / max) * inner;
      const high = (blocked / max) * inner;
      if (allowed) root.append(svg('path', { class: 'ok', d: bar(x, base - low, w, low, !blocked) }));
      // 兩段之間留 2px，不只靠顏色區分
      const gap = allowed ? 2 : 0;
      if (blocked) root.append(svg('path', { class: 'no', d: bar(x, base - low - high, w, Math.max(1, high - gap), true) }));
    });
    plot.replaceChildren(root);
    const [allowed, blocked] = hover === null ? total : rows[hover];
    figure.querySelector('figcaption span').textContent = `${hover === null ? '60 秒合計' : ago(hover)}：放行 ${allowed}、阻擋 ${blocked}`;
  });
  if (!document.querySelector('details').open) return;
  const active = latest.map((row, i) => [ago(i), ...row]).filter((row) => row.slice(1).some(Boolean)).reverse();
  $('rows').replaceChildren(...(active.length ? active : [['沒有請求', '', '', '', '']]).map((row) => {
    const tr = document.createElement('tr');
    tr.append(...row.map((cell) => { const td = document.createElement('td'); td.textContent = cell; return td; }));
    return tr;
  }));
}

/** 更新排行。@param {{ip: string, count: number, you: boolean}[]} top 排行。 */
function drawTop(top) {
  $('top').replaceChildren(...(top.length ? top : [{ ip: '今天還沒有請求被阻擋' }]).map(({ ip, count, you }, i) => {
    const li = document.createElement('li');
    if (you) li.className = 'you';
    const [name, value] = [document.createElement('span'), document.createElement('span')];
    name.textContent = count === undefined ? ip : `${i + 1}. ${ip}${you ? '（你）' : ''}`;
    value.textContent = count === undefined ? '' : `${count.toLocaleString()} 次`;
    li.append(name, value);
    return li;
  }));
}

/** 開始接收；斷線時瀏覽器會自動重連。 */
function open() {
  if (source) return;
  source = new EventSource('api/stats/stream');
  source.onmessage = ({ data }) => {
    const stats = JSON.parse(data);
    $('live-status').textContent = stats.redis ? '即時更新中' : 'Redis 無法使用，暫停更新';
    if (!stats.redis) return;
    latest = stats.seconds;
    draw();
    drawTop(stats.top);
  };
  source.onerror = () => { $('live-status').textContent = source?.readyState === EventSource.CLOSED ? '無法連線，請稍後重新整理' : '重新連線中'; };
}

for (const name of NAMES) {
  const plot = $(`chart-${name}`).querySelector('.plot');
  plot.addEventListener('pointermove', (event) => {
    const box = plot.getBoundingClientRect();
    const index = Math.floor(((event.clientX - box.left - PAD.left) / (box.width - PAD.left - PAD.right)) * 60);
    hover = index >= 0 && index < 60 ? index : null;
    draw();
  });
  plot.addEventListener('pointerleave', () => { hover = null; draw(); });
}
document.querySelector('details').addEventListener('toggle', draw);
addEventListener('resize', draw);
// 切到其他分頁時中斷，不佔用連線
document.addEventListener('visibilitychange', () => { if (document.hidden) { source?.close(); source = null; } else open(); });
open();
