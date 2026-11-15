'use strict';
// 三个原型共用：模拟数据（命令频次来自主人 26,233 条 history 统计）、提示、底部面板、effort 拖拽条、输入框、倒计时

const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

const MODELS = [
  { id: 'claude-opus-5[1M]', note: '原生账号 C 默认' },
  { id: 'claude-fable-5-2[1m]', note: 'anyrouter 线路' },
  { id: 'claude-opus-4-6[1m]', note: '用过 56 次' },
  { id: 'glm-5.3[1m]', note: '用过 44 次' },
  { id: 'claude-opus-4-8[1m]', note: '用过 16 次' },
  { id: 'claude-sonnet-5[1m]', note: '用过 10 次' },
];

// [命令, 历史次数, 说明]；effort / 模型 / 压缩 / btw 已经在主界面上，不进“更多”
const COMMANDS = [
  ['/strategic-compact', 264, '按阶段压缩上下文'], ['/usage', 116, '查看额度'], ['/goal', 62, '设定长期目标'],
  ['/skills', 52, '查看技能'], ['/rewind', 47, '回到之前的某一步'], ['/login', 36, '登录账号'],
  ['/mcp', 27, '管理 MCP 服务'], ['/rate-limit-options', 27, '额度用尽时的处理方式'], ['/status', 22, '查看当前状态'],
  ['/plugin', 20, '管理插件'], ['/reload-plugins', 20, '重新加载插件'], ['/exit', 16, '结束会话'],
  ['/fork', 11, '从这里分叉出新会话'], ['/design-taste-frontend', 11, '技能'], ['/codex:adversarial-review', 10, '技能'],
  ['/clear', 0, '清空对话'], ['/resume', 0, '恢复旧会话'],
];

const KIND_CLASS = { '官方': 'k-off', '中转': 'k-relay', '多账号': 'k-acct', '叠加': 'k-overlay', '整份文件': 'k-file' };
const PROFILES = [
  { group: 'Claude Code', items: [
    { name: '官方登录', kind: '官方', desc: 'claude.ai 账号，额度数据完整' },
    { name: '原生账号 C', kind: '多账号', desc: '~/.claude 加 token 文件，启动前同步记忆' },
    { name: '原生账号 B', kind: '多账号', desc: '~/.claude 加 token 文件' },
    { name: 'kk·opus5', kind: '中转', desc: 'kktoken，模型 claude-opus-5-thinking[1M]' },
    { name: 'any·fable', kind: '中转', desc: 'anyrouter，模型 claude-fable-5-2[1m]' },
  ] },
  { group: 'Codex', items: [
    { name: 'codex 官方', kind: '官方', desc: 'ChatGPT 账号，用设备码登录' },
    { name: 'codex·air-outer', kind: '叠加', desc: '基础配置只改 3 项：模型、fast、线路' },
    { name: 'codex·subapi', kind: '整份文件', desc: 'config subapi.toml 和 auth.json' },
  ] },
];

const SESSIONS = [
  { id: 'finsight', title: 'FinSight', cwd: 'E:/FinSight', agent: 'claude', profile: '原生账号 C', model: 'claude-opus-5[1M]',
    state: 'running', activity: 'pnpm test --filter web', ctx: 82, ctxText: '820k / 1M', cache: 320, five: 62, fiveReset: '1 小时 12 分', fiveShort: '1h12m', seven: 31, sevenReset: '4 天' },
  { id: 'legal', title: '法务 BI 看板', cwd: 'E:/legal-bi', agent: 'codex', profile: 'codex·air-outer', model: 'gpt-6.1-sol',
    state: 'idle', activity: '条形图已改好，等你回复', ctx: 34, ctxText: '340k / 1M', cache: null, five: null, seven: null },
  { id: 'blog', title: 'allenblog', cwd: 'E:/allenblog', agent: 'claude', profile: '原生账号 B', model: 'claude-opus-5[1M]',
    state: 'limited', activity: '5 小时额度已用完', ctx: 57, ctxText: '570k / 1M', cache: null, five: 100, fiveReset: '15:40', fiveShort: '15:40', seven: 48, sevenReset: '5 天',
    resetIn: 4350, strategy: 'wait' },
];
const STATE_LABEL = { running: '运行中', idle: '等你回复', limited: '额度用尽', permission: '需要确认' };
const STRATEGIES = {
  wait: { name: '等额度恢复后继续', desc: '恢复后再等 1 到 3 分钟，自动发送“继续”' },
  fallback: { name: '换备用线路继续', desc: '用 kk·opus5 接着跑，提示缓存会失效' },
  notify: { name: '只通知我', desc: '不自动操作，7d 额度默认用这个' },
};
const HISTORY = ['登录页在 Safari 上偶尔白屏，帮我查一下，先别改代码', '把测试跑一遍，失败的先列出来', '按 review 意见改，改完只跑定向测试'];

const ICON = {
  image: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="9" cy="10" r="1.6"/><path d="m21 16-5-5-8 9"/></svg>',
  history: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7"/><path d="M3 4v5h5"/><path d="M12 8v4l3 2"/></svg>',
  plus: '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>',
  more: '<svg width="20" height="20" viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.8"/><circle cx="12" cy="12" r="1.8"/><circle cx="19" cy="12" r="1.8"/></svg>',
  back: '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 5-7 7 7 7"/></svg>',
  down: '<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 9 6 6 6-6"/></svg>',
  stop: '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor"><rect x="4" y="4" width="16" height="16" rx="3"/></svg>',
};

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const phone = () => $('.phone');

// <span data-icon="down"></span> 形式的图标占位
$$('[data-icon]').forEach((el) => (el.innerHTML = ICON[el.dataset.icon] || ''));

// 全局状态：当前会话的 effort / 模型
const APP = { effort: 'xhigh', model: 'claude-opus-5[1M]' };
const listeners = [];
const onState = (fn) => listeners.push(fn);
const emit = () => listeners.forEach((fn) => fn(APP));

let toastTimer;
function toast(html) {
  let t = $('.toast', phone());
  if (!t) { t = document.createElement('div'); t.className = 'toast'; t.setAttribute('role', 'status'); phone().appendChild(t); }
  t.innerHTML = html;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2000);
}
// 所有按钮最终都变成“往终端里打一行字”
function send(cmd, note = '已发送') {
  toast(`${note} <code>${esc(cmd)}</code>`);
  document.dispatchEvent(new CustomEvent('cc:send', { detail: cmd }));
}

const heat = (p) => (p == null ? 'muted' : p >= 80 ? 'hot' : p >= 60 ? 'warm' : 'ok');
function bar(p, n = 10) {
  if (p == null) return `<span class="bar"><i>${'━'.repeat(n)}</i></span>`;
  const f = Math.round((p / 100) * n);
  return `<span class="bar"><b class="${heat(p)}">${'━'.repeat(f)}</b><i>${'━'.repeat(n - f)}</i></span>`;
}
const mmss = (s) => `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
const hms = (s) => `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;

// 倒计时：data-cache 为缓存剩余秒数（<5 分钟转橙），data-countdown 为额度恢复剩余秒数
function paintTimers(step) {
  $$('[data-cache]').forEach((el) => {
    let s = +el.dataset.cache; if (step && s > 0) s--; el.dataset.cache = s;
    el.textContent = mmss(s); el.classList.toggle('warn', s < 300);
  });
  $$('[data-countdown]').forEach((el) => {
    let s = +el.dataset.countdown; if (step && s > 0) s--; el.dataset.countdown = s;
    el.textContent = hms(s);
  });
}
setInterval(() => paintTimers(true), 1000);

function sheet(title, bodyHTML, onMount) {
  const p = phone();
  const bd = document.createElement('div'); bd.className = 'backdrop';
  const sh = document.createElement('section');
  sh.className = 'sheet'; sh.setAttribute('role', 'dialog'); sh.setAttribute('aria-modal', 'true'); sh.setAttribute('aria-label', title);
  sh.innerHTML = `<div class="sheet-handle"></div><header class="sheet-head"><h2>${esc(title)}</h2><button class="sheet-x" type="button">完成</button></header><div class="sheet-body">${bodyHTML}</div>`;
  p.append(bd, sh);
  void sh.offsetWidth;
  bd.classList.add('open'); sh.classList.add('open');
  const onKey = (e) => { if (e.key === 'Escape') close(); };
  function close() {
    bd.classList.remove('open'); sh.classList.remove('open');
    document.removeEventListener('keydown', onKey);
    setTimeout(() => { bd.remove(); sh.remove(); }, 260);
  }
  bd.onclick = close; $('.sheet-x', sh).onclick = close;
  document.addEventListener('keydown', onKey);
  if (onMount) onMount(sh, close);
  paintTimers(false);
  return close;
}

function openModelSheet() {
  const rows = MODELS.map((m) => `<button class="row" type="button" role="radio" aria-checked="${m.id === APP.model}" data-id="${esc(m.id)}">
    <span class="stack"><span class="t mono">${esc(m.id)}</span>${m.note ? `<span class="d">${esc(m.note)}</span>` : ''}</span></button>`).join('');
  sheet('切换模型', `<p class="sheet-note">只切当前会话；要换线路请新建会话</p><div role="radiogroup">${rows}</div>`, (sh, close) => {
    $$('.row', sh).forEach((b) => (b.onclick = () => { APP.model = b.dataset.id; send(`/model ${APP.model}`); emit(); close(); }));
  });
}

function openMoreSheet() {
  const rows = COMMANDS.map(([c, n, d]) => `<button class="row" type="button" data-cmd="${esc(c)}">
    <span class="stack"><span class="t mono">${esc(c)}</span><span class="d">${esc(d)}</span></span>
    <span class="meta">${n ? `用过 ${n} 次` : ''}</span></button>`).join('');
  sheet('更多命令', `<input class="search" type="search" placeholder="搜索命令或技能" aria-label="搜索命令">
    <p class="sheet-note">按你的使用次数排序；effort、模型、压缩和 btw 在主界面上</p><div class="cmds">${rows}</div>`, (sh, close) => {
    const q = $('.search', sh);
    q.oninput = () => $$('.row', sh).forEach((r) => (r.hidden = !r.textContent.toLowerCase().includes(q.value.trim().toLowerCase())));
    $$('.row', sh).forEach((b) => (b.onclick = () => { send(b.dataset.cmd); close(); }));
  });
}

function openNewSessionSheet() {
  const groups = PROFILES.map((g) => `<div class="group-label">${esc(g.group)}</div>` + g.items.map((p) => `
    <button class="row" type="button" role="radio" aria-checked="false" data-name="${esc(p.name)}">
      <span class="stack"><span class="t">${esc(p.name)}</span><span class="d">${esc(p.desc)}</span></span>
      <span class="tag ${KIND_CLASS[p.kind]}">${esc(p.kind)}</span></button>`).join('')).join('');
  const opts = `<div class="launch-opts" hidden>
    <label class="field"><span>项目目录</span><select><option>E:/FinSight</option><option>E:/legal-bi</option><option>E:/allenblog</option><option>选择其他目录…</option></select></label>
    <div class="launch-effort"></div>
    <label class="switch">跳过权限确认<input type="checkbox" checked></label>
    <label class="switch">调试日志<input type="checkbox"></label>
    <button class="primary launch" type="button">启动</button></div>`;
  sheet('新会话', `<p class="sheet-note">选一个启动配置；登录方式和线路的差别都在配置里</p><div role="radiogroup">${groups}</div>${opts}`, (sh, close) => {
    let picked = '';
    $$('.row', sh).forEach((b) => (b.onclick = () => {
      $$('.row', sh).forEach((x) => x.setAttribute('aria-checked', 'false'));
      b.setAttribute('aria-checked', 'true'); picked = b.dataset.name;
      const o = $('.launch-opts', sh); o.hidden = false;
      $('.launch', sh).textContent = `启动 ${picked}`;
      o.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    }));
    mountEffort($('.launch-effort', sh), { local: true });
    $('.launch', sh).onclick = () => { toast(`正在启动 <code>${esc(picked)}</code>`); close(); };
  });
}

function openStrategySheet(current, onPick) {
  const rows = Object.entries(STRATEGIES).map(([k, s]) => `<button class="row" type="button" role="radio" aria-checked="${k === current}" data-k="${k}">
    <span class="stack"><span class="t">${esc(s.name)}</span><span class="d">${esc(s.desc)}</span></span></button>`).join('');
  sheet('额度用尽时', `<p class="sheet-note">每个启动配置可以单独设置；5h 默认等待，7d 默认只通知</p><div role="radiogroup">${rows}</div>`, (sh, close) => {
    $$('.row', sh).forEach((b) => (b.onclick = () => { onPick(b.dataset.k); toast(`已改为：${esc(STRATEGIES[b.dataset.k].name)}`); close(); }));
  });
}

// effort 拖拽条：松手才发送 /effort，拖动中只预览；local 用于新会话（变成启动参数 --effort）
function mountEffort(el, opt = {}) {
  let cur = APP.effort;
  el.classList.add('effort');
  el.innerHTML = `<div class="effort-head"><span>${opt.local ? '推理强度（启动参数）' : '推理强度'}</span><b></b></div>
    <input type="range" min="0" max="4" step="1" aria-label="推理强度">
    <div class="effort-ticks">${EFFORTS.map((e) => `<span>${e}</span>`).join('')}</div>`;
  const r = $('input', el), b = $('b', el);
  r.value = EFFORTS.indexOf(cur);
  const paint = () => {
    const v = +r.value;
    r.style.setProperty('--fill', `${(v / 4) * 100}%`);
    b.textContent = EFFORTS[v]; r.setAttribute('aria-valuetext', EFFORTS[v]);
    $$('.effort-ticks span', el).forEach((s, i) => s.classList.toggle('on', i === v));
  };
  r.addEventListener('input', paint);
  r.addEventListener('change', () => {
    const e = EFFORTS[+r.value];
    if (e === cur) return;
    cur = e;
    if (opt.local) return;
    APP.effort = e; send(`/effort ${e}`); emit();
  });
  if (!opt.local) onState((s) => { if (s.effort !== cur) { cur = s.effort; r.value = EFFORTS.indexOf(cur); paint(); } });
  paint();
}

// 输入框：草稿自动保存、历史回填、附图、btw 模式；空输入且正在运行时按钮变成“停止”（发 Esc）
function mountComposer(form, opt = {}) {
  const key = `cc-proto-draft-${document.body.dataset.variant || 'x'}`;
  const placeholder = opt.placeholder || '给 Claude 发消息';
  form.classList.add('composer');
  form.innerHTML = `<div class="mode" role="group" aria-label="发送方式">
      <button type="button" data-mode="normal" aria-pressed="true">普通</button><button type="button" data-mode="btw" aria-pressed="false">btw</button></div>
    <div class="box"><textarea rows="1" aria-label="提示词" placeholder="${esc(placeholder)}"></textarea>
      <div class="tools"><button type="button" class="ic" data-act="attach" aria-label="添加图片">${ICON.image}</button>
        <button type="button" class="ic" data-act="history" aria-label="填入之前的提示词">${ICON.history}</button>
        <span class="draft" aria-live="polite"></span><button type="submit" class="send"></button></div></div>`;
  const ta = $('textarea', form), btn = $('.send', form), draft = $('.draft', form);
  let mode = 'normal', hi = -1, saveTimer;
  const running = () => (opt.isRunning ? opt.isRunning() : false);
  const fit = () => { ta.style.height = 'auto'; ta.style.height = `${Math.min(ta.scrollHeight, 140)}px`; };
  function refresh() {
    const empty = !ta.value.trim();
    if (empty && running()) { btn.className = 'send stop'; btn.innerHTML = `${ICON.stop}停止`; btn.disabled = false; btn.setAttribute('aria-label', '停止当前任务'); }
    else { btn.className = 'send'; btn.textContent = mode === 'btw' ? '插一句' : '发送'; btn.disabled = empty; btn.removeAttribute('aria-label'); }
  }
  $$('.mode button', form).forEach((b) => (b.onclick = () => {
    mode = b.dataset.mode;
    $$('.mode button', form).forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    form.classList.toggle('btw', mode === 'btw');
    ta.placeholder = mode === 'btw' ? '顺带问一句，不打断当前任务' : placeholder;
    refresh(); ta.focus();
  }));
  $('[data-act="attach"]', form).onclick = () => toast('选择图片（原型不上传）');
  $('[data-act="history"]', form).onclick = () => { hi = (hi + 1) % HISTORY.length; ta.value = HISTORY[hi]; fit(); refresh(); ta.focus(); };
  ta.addEventListener('input', () => {
    fit(); refresh();
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => { localStorage.setItem(key, ta.value); draft.textContent = ta.value ? '草稿已保存' : ''; }, 400);
  });
  ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); form.requestSubmit(); } });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const text = ta.value.trim();
    if (!text) { if (running()) { send('Esc', '已打断'); opt.onStop && opt.onStop(); } return; }
    const out = mode === 'btw' ? `/btw ${text}` : text;
    opt.onSubmit ? opt.onSubmit(out, mode) : toast('已发送');
    ta.value = ''; fit(); localStorage.removeItem(key); draft.textContent = ''; refresh();
  });
  const saved = localStorage.getItem(key);
  if (saved) { ta.value = saved; draft.textContent = '已恢复草稿'; fit(); }
  refresh();
  return { refresh };
}
