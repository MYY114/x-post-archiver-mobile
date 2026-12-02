'use strict';

/* ============================================================
 * X 存档 · 手机版
 * 触发 GitHub Actions 存档 → 下载产物 → 本地离线浏览
 * ============================================================ */

var API = 'https://api.github.com';
var LS_CFG = 'xpa.cfg.v1';

var DEFAULT_CFG = {
  token: '',
  repo: 'MYY114/x-post-archiver',
  workflow: 'archive.yml',
  branch: 'main'
};

var STEPS = [
  { k: 'dispatch', t: '提交保存任务' },
  { k: 'render', t: '解析推文和视频' },
  { k: 'download', t: '下载原片和图片' },
  { k: 'save', t: '存进手机' }
];

/* ---------- 原生壳（Capacitor） ---------- */

var NATIVE = !!(window.Capacitor && window.Capacitor.isNativePlatform && window.Capacitor.isNativePlatform());

function nativePlugin(name) {
  try {
    var cap = window.Capacitor;
    return (cap && cap.Plugins && cap.Plugins[name]) || null;
  } catch (e) {
    return null;
  }
}

// 自定义原生插件没有 npm 的 JS 包装，直接走 nativePromise 调原生方法。
function mediaSaver() {
  var cap = window.Capacitor;
  if (!NATIVE || !cap) return null;
  if (cap.Plugins && cap.Plugins.MediaSaver) return cap.Plugins.MediaSaver;
  if (typeof cap.nativePromise === 'function') {
    return {
      begin: function (o) { return cap.nativePromise('MediaSaver', 'begin', o); },
      append: function (o) { return cap.nativePromise('MediaSaver', 'append', o); },
      finish: function (o) { return cap.nativePromise('MediaSaver', 'finish', o); },
      abort: function (o) { return cap.nativePromise('MediaSaver', 'abort', o); }
    };
  }
  return null;
}

// 原生壳里 target=_blank 会留在应用内且打不开，统一丢给系统浏览器
function bindExternalLinks() {
  document.addEventListener('click', function (e) {
    var el = e.target;
    while (el && el !== document.body && !(el.tagName === 'A' && el.getAttribute('href'))) el = el.parentElement;
    if (!el || el.tagName !== 'A') return;
    var href = el.getAttribute('href') || '';
    if (!/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    try { window.open(href, '_system'); } catch (err) { /* ignore */ }
  }, true);
}

var state = {
  cfg: loadCfg(),
  posts: [],
  busy: false,
  current: null,
  timer: null,
  startedAt: 0
};

/* ---------- 基础工具 ---------- */

function $(sel, root) { return (root || document).querySelector(sel); }
function $$(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
  });
}

function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

function pad2(n) { return n < 10 ? '0' + n : '' + n; }

function fmtClock(ms) {
  var s = Math.floor(ms / 1000);
  return pad2(Math.floor(s / 60)) + ':' + pad2(s % 60);
}

function fmtBytes(n) {
  if (!n) return '—';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}

function fmtDate(iso) {
  if (!iso) return '';
  var d = new Date(iso);
  if (isNaN(d.getTime())) return '';
  return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
    ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
}

function fmtNum(n) {
  if (n == null) return '—';
  if (n >= 100000000) return (n / 100000000).toFixed(1) + '亿';
  if (n >= 10000) return (n / 10000).toFixed(1) + '万';
  return String(n);
}

function toast(msg, ms) {
  var el = $('#toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(function () { el.hidden = true; }, ms || 2400);
}

/* ---------- 配置 ---------- */

function loadCfg() {
  var raw = {};
  try { raw = JSON.parse(localStorage.getItem(LS_CFG) || '{}') || {}; } catch (e) { raw = {}; }
  var out = {};
  Object.keys(DEFAULT_CFG).forEach(function (k) { out[k] = raw[k] != null ? raw[k] : DEFAULT_CFG[k]; });
  return out;
}

function saveCfg() {
  try { localStorage.setItem(LS_CFG, JSON.stringify(state.cfg)); } catch (e) { /* ignore */ }
}

function cfgReady() {
  return !!(state.cfg.token && state.cfg.repo && state.cfg.repo.indexOf('/') > 0);
}

function splitRepo() {
  var s = String(state.cfg.repo || '').trim()
    .replace(/^https?:\/\/github\.com\//i, '')
    .replace(/\.git$/i, '')
    .replace(/^\/+|\/+$/g, '');
  var parts = s.split('/').filter(Boolean);
  if (parts.length < 2) throw new Error('仓库要写成 owner/repo 的形式，例如 MYY114/x-post-archiver');
  return [parts[0], parts[1]];
}

/* ---------- IndexedDB ---------- */

var _dbP = null;

function db() {
  if (_dbP) return _dbP;
  _dbP = new Promise(function (resolve, reject) {
    var req = indexedDB.open('xpa', 1);
    req.onupgradeneeded = function () {
      var d = req.result;
      if (!d.objectStoreNames.contains('meta')) d.createObjectStore('meta', { keyPath: 'id' });
      if (!d.objectStoreNames.contains('files')) d.createObjectStore('files');
      if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
    };
    req.onsuccess = function () { resolve(req.result); };
    req.onerror = function () { reject(req.error); };
  });
  return _dbP;
}

function idbReq(store, mode, fn) {
  return db().then(function (d) {
    return new Promise(function (resolve, reject) {
      var tx = d.transaction(store, mode);
      var os = tx.objectStore(store);
      var r = fn(os);
      tx.oncomplete = function () { resolve(r ? r.result : undefined); };
      tx.onerror = function () { reject(tx.error); };
      tx.onabort = function () { reject(tx.error); };
    });
  });
}

function idbGet(store, key) { return idbReq(store, 'readonly', function (os) { return os.get(key); }); }
function idbPut(store, val, key) { return idbReq(store, 'readwrite', function (os) { return key === undefined ? os.put(val) : os.put(val, key); }); }
function idbDel(store, key) { return idbReq(store, 'readwrite', function (os) { return os.delete(key); }); }
function idbAll(store) { return idbReq(store, 'readonly', function (os) { return os.getAll(); }); }

function getFile(key) { return idbGet('files', key); }
function putFile(key, val) { return idbPut('files', val, key); }

/* ---------- GitHub ---------- */

function ghHeaders(extra) {
  var h = {
    'Authorization': 'Bearer ' + state.cfg.token,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28'
  };
  if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
  return h;
}

async function readError(res) {
  var msg = '';
  try {
    var j = await res.json();
    msg = j && j.message ? j.message : '';
  } catch (e) { /* ignore */ }
  if (res.status === 401) return 'Token 无效或已过期，请到设置里重新填写';
  if (res.status === 403) return '权限不足' + (msg ? '：' + msg : '，Token 需要 Actions 与 Contents 的读写权限');
  if (res.status === 404) return '找不到仓库或工作流' + (msg ? '：' + msg : '，请检查设置里的 owner/repo');
  if (res.status === 422) return '参数被拒绝' + (msg ? '：' + msg : '，可能工作流文件名或分支不对');
  return msg || ('HTTP ' + res.status);
}

async function ghJson(path) {
  var res = await fetch(API + path, { headers: ghHeaders(), cache: 'no-store' });
  if (!res.ok) throw new Error(await readError(res));
  return res.json();
}

async function getRawFile(path, onProgress) {
  var ctrl = new AbortController();
  var timer = setTimeout(function () { ctrl.abort(); }, 180000);
  try {
    var res = await fetch(API + path, {
      headers: ghHeaders({ 'Accept': 'application/vnd.github.raw' }),
      cache: 'no-store',
      signal: ctrl.signal
    });
    if (!res.ok) throw new Error(await readError(res));

    var total = Number(res.headers.get('content-length') || 0);
    if (!res.body || !res.body.getReader) {
      var blob = await res.blob();
      if (onProgress) onProgress(blob.size, total || blob.size);
      return blob;
    }

    var reader = res.body.getReader();
    var chunks = [];
    var got = 0;
    for (;;) {
      var step = await reader.read();
      if (step.done) break;
      chunks.push(step.value);
      got += step.value.length;
      if (onProgress) onProgress(got, total > got ? total : 0);
    }
    return new Blob(chunks, { type: res.headers.get('content-type') || 'application/octet-stream' });
  } finally {
    clearTimeout(timer);
  }
}

function repoBase() {
  var p = splitRepo();
  return '/repos/' + p[0] + '/' + p[1];
}

/* 仓库里的存档目录：以输入链接里的作者为准（X 会把别名重定向到主账号） */
function archiveFile(meta, file) {
  return repoBase() + '/contents/archive/' + (meta.dir || meta.handle) + '/' + meta.id + '/' + file +
    '?ref=' + encodeURIComponent(state.cfg.branch);
}

function blobToDataURL(blob) {
  return new Promise(function (resolve, reject) {
    var fr = new FileReader();
    fr.onload = function () { resolve(String(fr.result || '')); };
    fr.onerror = function () { reject(fr.error); };
    fr.readAsDataURL(blob);
  });
}

function blobToBase64(blob) {
  return blobToDataURL(blob).then(function (dataUrl) {
    var comma = dataUrl.indexOf(',');
    return comma >= 0 ? dataUrl.slice(comma + 1) : '';
  });
}

/* 原生壳里把大文件分块交给 MediaSaver，直接写进系统相册/下载目录。
   不走整段 base64，67 MB 的视频也不会把 WebView 内存撑爆。 */
async function saveBlobToPhone(blob, fname, mime, kind, onProgress) {
  var ms = mediaSaver();
  if (!ms) return null;
  var task = await ms.begin({ filename: fname });
  var id = task && task.id;
  if (!id) throw new Error('保存任务没启动');
  try {
    var chunkSize = 2 * 1024 * 1024;
    for (var off = 0; off < blob.size; off += chunkSize) {
      var part = blob.slice(off, Math.min(off + chunkSize, blob.size));
      var b64 = await blobToBase64(part);
      await ms.append({ id: id, data: b64 });
      if (onProgress) onProgress(Math.min(100, Math.round(((off + part.size) / blob.size) * 100)));
    }
    return await ms.finish({
      id: id,
      filename: fname,
      mime: mime,
      kind: kind,
      album: 'X 视频保存'
    });
  } catch (e) {
    try { await ms.abort({ id: id }); } catch (ignored) { /* ignore */ }
    throw e;
  }
}

function savingLabel(btn, text) {
  if (!btn) return;
  if (text == null) {
    if (btn.getAttribute('data-orig')) {
      btn.innerHTML = btn.getAttribute('data-orig');
      btn.removeAttribute('data-orig');
    }
    btn.disabled = false;
    return;
  }
  if (!btn.getAttribute('data-orig')) btn.setAttribute('data-orig', btn.innerHTML);
  btn.disabled = true;
  btn.textContent = text;
}

/* 视频 / 动图清单：新存档带 videos 数组，老存档只有 video 字段 */
function normVideos(data) {
  var out = [];
  if (!data) return out;
  if (Array.isArray(data.videos)) {
    data.videos.forEach(function (v) {
      if (v && v.src) out.push({ src: v.src, gif: !!v.gif, bytes: v.bytes || 0 });
    });
  } else if (data.video) {
    out.push({ src: data.video, gif: /(^|\/)gif_/.test(data.video), bytes: 0 });
  }
  return out;
}

function vidKey(src) {
  var s = String(src || '');
  return s.split('/').pop().split('?')[0] || 'video';
}

function videoBlobKey(id, src) {
  return 'vid:' + id + ':' + vidKey(src);
}

function isGifSrc(src) {
  return /\.gif(?:[?#]|$)/i.test(String(src || ''));
}

/* 手机端清单：几 KB 的 post.json，比整页 8MB 的 HTML 快得多 */
async function fetchPostJson(path, onProgress) {
  var ctrl = new AbortController();
  var timer = setTimeout(function () { ctrl.abort(); }, 60000);
  try {
    var res = await fetch(API + path, {
      headers: ghHeaders({ 'Accept': 'application/vnd.github.raw' }),
      cache: 'no-store',
      signal: ctrl.signal
    });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error(await readError(res));
    var text = await res.text();
    if (onProgress) onProgress(text.length);
    return JSON.parse(text);
  } finally {
    clearTimeout(timer);
  }
}

/* ---------- 链接解析 ---------- */

var TW_RE = /(?:x|twitter)\.com\/(?:#!\/)?(?:([A-Za-z0-9_]{1,20})\/)?(?:status|statuses|i\/web\/status|i\/status)\/(\d+)/;

function parseTweetUrl(u) {
  var m = String(u || '').match(TW_RE);
  if (!m) return null;
  return { author: m[1] || 'i', id: m[2] };
}

function normalizeInput(raw) {
  var s = String(raw || '').trim();
  if (!s) return null;
  var direct = parseTweetUrl(s);
  if (direct) return 'https://x.com/' + direct.author + '/status/' + direct.id;
  var idOnly = s.match(/^(\d{15,25})$/);
  if (idOnly) return 'https://x.com/i/status/' + idOnly[1];
  return null;
}

/* ---------- 存档 HTML 解析 ---------- */

function parseArchive(html, fallback) {
  var doc = new DOMParser().parseFromString(html, 'text/html');
  var fb = fallback || {};

  function meta(n) {
    var el = doc.querySelector('meta[property="' + n + '"],meta[name="' + n + '"]');
    return el ? (el.getAttribute('content') || '') : '';
  }

  var ogUrl = meta('og:url') || '';
  var m = ogUrl.match(/(?:x|twitter)\.com\/([A-Za-z0-9_]+)\/status\/(\d+)/);
  var handle = m ? m[1] : (fb.handle || '');
  var id = m ? m[2] : (fb.id || '');

  var articles = Array.prototype.slice.call(doc.querySelectorAll('article'));

  // 页面里第一条 article 往往是「上一条」，用推文 ID 精确定位目标推文
  var main = null;
  if (id) {
    for (var ai = 0; ai < articles.length; ai++) {
      if (articles[ai].querySelector('a[href*="/status/' + id + '"]')) { main = articles[ai]; break; }
    }
  }
  if (!main) main = articles[0] || null;

  var name = '';
  var avatar = '';
  var text = '';
  var title = '';
  var images = [];
  var stats = null;
  var replies = [];

  if (main) {
    var nodes = Array.prototype.slice.call(main.querySelectorAll('[dir="auto"]'));

    var nameNode = null;
    for (var i = 0; i < nodes.length; i++) {
      if (/font-bold/.test(nodes[i].className || '') && nodes[i].textContent.trim()) { nameNode = nodes[i]; break; }
    }
    if (nameNode) name = nameNode.textContent.trim();

    var av = main.querySelector('img[alt^="@"]');
    if (av) avatar = av.getAttribute('src') || '';

    // 长文（X Article）：标题在 h1/h2，正文是一串 p.font-article
    var paras = Array.prototype.slice.call(main.querySelectorAll('p')).filter(function (p) {
      return /font-article/.test(p.className || '') && p.textContent.trim();
    }).map(function (p) { return p.textContent.trim(); });

    var hEl = main.querySelector('h1, h2');
    if (hEl && hEl.textContent.trim() && hEl.textContent.trim().length < 200) {
      title = hEl.textContent.trim();
    }

    var tNode = null;
    if (paras.length > 1) {
      text = paras.join('\n\n');
    } else {
      for (var j = 0; j < nodes.length; j++) {
        if (/whitespace-pre/.test(nodes[j].className || '')) { tNode = nodes[j]; break; }
      }
      if (!tNode) {
        for (var j2 = 0; j2 < nodes.length; j2++) {
          if (/font-article/.test(nodes[j2].className || '')) { tNode = nodes[j2]; break; }
        }
      }
      if (tNode) text = tNode.textContent.trim();
    }
    if (!text) text = meta('og:description');
    if (!title && tNode && /font-article/.test(tNode.className || '') && text.length < 200) {
      title = text;
      text = '';
    }

    var seen = {};
    Array.prototype.forEach.call(main.querySelectorAll('img'), function (img) {
      var src = img.getAttribute('src') || '';
      var alt = img.getAttribute('alt') || '';
      var cls = img.className || '';
      if (!/^(data:image\/|https:\/\/pbs\.twimg\.com\/media\/)/.test(src)) return;
      if (alt.indexOf('@') === 0) return;
      if (/(^|\s)size-full(\s|$)/.test(cls)) return;
      if (img.closest && img.closest('[data-post-avatar="true"]')) return;
      if (seen[src]) return;
      seen[src] = 1;
      images.push(src);
    });
    if (images.length > 12) images = images.slice(0, 12);

    var labels = Array.prototype.map.call(main.querySelectorAll('[aria-label]'), function (el) {
      return el.getAttribute('aria-label') || '';
    });
    var statLine = null;
    for (var q = 0; q < labels.length; q++) {
      if (/repl(y|ies)[^,]*,\s*[\d,]+\s+reposts?/i.test(labels[q])) { statLine = labels[q]; break; }
    }
    if (statLine) {
      function pick(re) {
        var mm = statLine.match(re);
        return mm ? parseInt(mm[1].replace(/,/g, ''), 10) : null;
      }
      stats = {
        reply: pick(/([\d,]+)\s+repl/i),
        repost: pick(/([\d,]+)\s+reposts?/i),
        like: pick(/([\d,]+)\s+likes?/i),
        bookmark: pick(/([\d,]+)\s+bookmarks?/i),
        view: pick(/([\d,]+)\s+views?/i)
      };
    }

    replies = articles.filter(function (a) { return a !== main; }).slice(0, 3).map(function (a) {
      var ns = Array.prototype.slice.call(a.querySelectorAll('[dir="auto"]'));
      var nn = null;
      for (var x = 0; x < ns.length; x++) {
        if (/font-bold/.test(ns[x].className || '')) { nn = ns[x]; break; }
      }
      var av2 = a.querySelector('img[alt^="@"]');
      var tt = null;
      for (var y = 0; y < ns.length; y++) {
        if (/whitespace-pre/.test(ns[y].className || '')) { tt = ns[y]; break; }
      }
      if (!tt && ns.length) tt = ns[ns.length - 1];
      return {
        name: nn ? nn.textContent.trim() : '',
        handle: av2 ? (av2.getAttribute('alt') || '').replace(/^@/, '') : '',
        text: tt ? tt.textContent.trim() : ''
      };
    }).filter(function (r) { return r.text; });
  }

  var video = null;
  var vEl = doc.querySelector('article video');
  if (vEl) {
    video = vEl.getAttribute('src') || '';
    if (!video && vEl.querySelector('source')) video = vEl.querySelector('source').getAttribute('src') || '';
    if (!video) video = vEl.getAttribute('poster') || '';
  }
  if (!video) {
    var mv = html.match(/media\/[A-Za-z0-9_.\-]+\.mp4/);
    if (mv) video = mv[0];
  }

  var date = meta('article:published_time') || meta('og:article:published_time') || '';

  return {
    id: id || fb.id || '',
    handle: handle || fb.handle || '',
    name: name || handle || fb.handle || '',
    avatar: avatar,
    title: title,
    text: text,
    images: images,
    video: video,
    stats: stats,
    replies: replies,
    date: date
  };
}

function makeThumb(src) {
  return new Promise(function (resolve) {
    var img = new Image();
    img.onload = function () {
      try {
        var size = 168;
        var side = Math.min(img.width, img.height) || size;
        var c = document.createElement('canvas');
        c.width = size;
        c.height = size;
        var ctx = c.getContext('2d');
        ctx.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
        resolve(c.toDataURL('image/jpeg', 0.72));
      } catch (e) { resolve(''); }
    };
    img.onerror = function () { resolve(''); };
    img.src = src;
  });
}

/* ---------- 任务流程 ---------- */

function videoThumb(blob) {
  return new Promise(function (resolve) {
    var url = URL.createObjectURL(blob);
    var v = document.createElement('video');
    var done = false;
    function finish(val) {
      if (done) return;
      done = true;
      URL.revokeObjectURL(url);
      resolve(val);
    }
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.src = url;
    v.onloadeddata = function () {
      try { v.currentTime = 0.1; } catch (e) { finish(''); }
    };
    v.onseeked = function () {
      try {
        var size = 168;
        var c = document.createElement('canvas');
        c.width = size;
        c.height = size;
        var ctx = c.getContext('2d');
        var vw = v.videoWidth || 16;
        var vh = v.videoHeight || 9;
        var side = Math.min(vw, vh);
        ctx.drawImage(v, (vw - side) / 2, (vh - side) / 2, side, side, 0, 0, size, size);
        finish(c.toDataURL('image/jpeg', 0.72));
      } catch (e) { finish(''); }
    };
    v.onerror = function () { finish(''); };
    setTimeout(function () { finish(''); }, 5000);
  });
}

function setStep(key, status) {
  var li = $('#steps li[data-k="' + key + '"]');
  if (!li) return;
  li.classList.remove('on', 'done', 'fail');
  if (status) li.classList.add(status);
}

function renderSteps() {
  $('#steps').innerHTML = STEPS.map(function (s) {
    return '<li data-k="' + s.k + '"><i class="dot"></i><span>' + s.t + '</span></li>';
  }).join('');
}

function setBar(pct) {
  $('#bar').style.width = Math.max(4, Math.min(100, pct)) + '%';
}

function startTimer() {
  state.startedAt = Date.now();
  stopTimer();
  state.timer = setInterval(function () {
    $('#jobTimer').textContent = fmtClock(Date.now() - state.startedAt);
  }, 1000);
}

function stopTimer() {
  if (state.timer) { clearInterval(state.timer); state.timer = null; }
}

async function runArchive(url) {
  if (state.busy) return;
  if (!cfgReady()) {
    toast('先去设置里填 GitHub Token');
    openSheet('sheetSettings');
    return;
  }
  var parsedUrl = normalizeInput(url);
  if (!parsedUrl) {
    toast('这不像一条推文链接，需要 x.com/…/status/数字');
    return;
  }

  state.busy = true;
  var btn = $('#btnGo');
  btn.disabled = true;
  $('#btnGoText').textContent = '存档中…';
  $('#jobErr').hidden = true;
  $('#jobLog').hidden = true;
  $('#job').hidden = false;
  $('#jobTitle').textContent = '正在派发任务';
  $('#bar').style.background = '';
  renderSteps();
  setBar(6);
  startTimer();

  var logUrl = 'https://github.com/' + state.cfg.repo + '/actions';

  try {
    var info = parseTweetUrl(parsedUrl);

    setStep('dispatch', 'on');
    var runId = await dispatchRun(parsedUrl);
    logUrl = 'https://github.com/' + state.cfg.repo + '/actions/runs/' + runId;
    setStep('dispatch', 'done');
    setStep('render', 'on');
    setBar(22);
    $('#jobTitle').textContent = '云端渲染中，别退出页面';

    var run = await waitRun(runId, function (r) {
      if (r.status === 'in_progress') {
        $('#jobTitle').textContent = '云端正在抓取推文…';
        setBar(45);
      } else if (r.status === 'queued') {
        $('#jobTitle').textContent = '排队中…';
        setBar(30);
      }
    });

    if (run.conclusion !== 'success') {
      throw new Error('云端渲染失败（' + (run.conclusion || run.status) + '），可能是被 X 拦了，稍后重试');
    }
    setStep('render', 'done');
    setStep('download', 'on');
    setBar(66);
    $('#jobTitle').textContent = '下载存档';

    var base = repoBase();
    var dirPath = 'archive/' + info.author + '/' + info.id;
    var refParam = '?ref=' + encodeURIComponent(state.cfg.branch);

    var data = null;
    try {
      data = await fetchPostJson(base + '/contents/' + dirPath + '/post.json' + refParam, function (got) {
        $('#jobTitle').textContent = '下载清单 ' + fmtBytes(got);
      });
    } catch (e) {
      data = null;
    }

    var images = [];
    var sizeTotal = 0;

    if (data) {
      if (data.avatar) {
        try {
          var avBlob = await getRawFile(base + '/contents/' + dirPath + '/' + data.avatar + refParam);
          data.avatarUrl = await blobToDataURL(avBlob);
          sizeTotal += avBlob.size;
        } catch (e) { data.avatarUrl = ''; }
      }

      var list = data.images || [];
      for (var ii = 0; ii < list.length; ii++) {
        $('#jobTitle').textContent = '下载图片 ' + (ii + 1) + ' / ' + list.length;
        setBar(66 + Math.round((ii / Math.max(1, list.length)) * 16));
        var okUrl = null;
        for (var attempt = 0; attempt < 2 && !okUrl; attempt++) {
          try {
            var b = await getRawFile(base + '/contents/' + dirPath + '/' + list[ii] + refParam);
            okUrl = await blobToDataURL(b);
            sizeTotal += b.size;
          } catch (e) {
            okUrl = null;
            await wait(700);
          }
        }
        images.push(okUrl);
      }
    } else {
      // 老存档没有 post.json：退回整页 HTML 解析
      $('#jobTitle').textContent = '下载整页存档';
      var oldHtml = await fetchWithRetry(base + '/contents/' + dirPath + '/post.html' + refParam, 3, function (got) {
        $('#jobTitle').textContent = '下载网页 ' + fmtBytes(got);
      });
      var parsedOld = parseArchive(oldHtml, { id: info.id, handle: info.author });
      data = {
        id: parsedOld.id || info.id,
        url: parsedUrl,
        handle: parsedOld.handle || info.author,
        name: parsedOld.name || info.author,
        avatarUrl: parsedOld.avatar || '',
        title: parsedOld.title || '',
        text: parsedOld.text || '',
        date: parsedOld.date || '',
        stats: parsedOld.stats || null,
        replies: parsedOld.replies || [],
        video: parsedOld.video || null
      };
      images = parsedOld.images.slice();
      sizeTotal += oldHtml.length;
      await putFile('html:' + data.id, oldHtml);
    }

    // 视频 / 动图：连同正文一起下到本地，离线也能播
    var vlist = normVideos(data);
    var savedVideos = [];
    for (var vi = 0; vi < vlist.length; vi++) {
      var vv = vlist[vi];
      $('#jobTitle').textContent = '下载' + (vv.gif ? '动图 ' : '视频 ') + (vi + 1) + ' / ' + vlist.length;
      setBar(80 + Math.round(((vi + 1) / vlist.length) * 6));
      try {
        var vb = await getRawFile(base + '/contents/' + dirPath + '/' + vv.src + refParam);
        await putFile(videoBlobKey(info.id, vv.src), vb);
        sizeTotal += vb.size;
        savedVideos.push({ src: vv.src, gif: !!vv.gif, bytes: vb.size });
      } catch (e) {
        savedVideos.push({ src: vv.src, gif: !!vv.gif, bytes: 0 });
      }
    }
    if (savedVideos.length) data.videos = savedVideos;

    setStep('download', 'done');
    setStep('save', 'on');
    setBar(86);
    $('#jobTitle').textContent = '整理入库';

    var thumb = '';
    for (var ti = 0; ti < images.length; ti++) {
      if (images[ti]) { thumb = await makeThumb(images[ti]); break; }
    }
    if (!thumb && savedVideos.length && savedVideos[0].bytes) {
      // 纯视频/动图：从第一帧截一张当封面
      try {
        var firstBlob = await getFile(videoBlobKey(info.id, savedVideos[0].src));
        if (firstBlob) {
          thumb = isGifSrc(savedVideos[0].src)
            ? await makeThumb(await blobToDataURL(firstBlob))
            : await videoThumb(firstBlob);
        }
      } catch (e) { /* ignore */ }
    }

    var savedVidCount = savedVideos.filter(function (v) { return v.bytes > 0; }).length;
    var meta = {
      id: data.id,
      dir: info.author,
      url: data.url || parsedUrl,
      handle: data.handle,
      name: data.name,
      avatar: data.avatarUrl || '',
      title: data.title || '',
      text: (data.text || '').slice(0, 800),
      date: data.date || '',
      stats: data.stats || null,
      images: images.filter(Boolean).length,
      imgTotal: (data.images || []).length || images.length,
      videos: savedVidCount,
      gifs: savedVideos.filter(function (v) { return v.bytes > 0 && v.gif; }).length,
      thumb: thumb,
      bytes: sizeTotal,
      hasPdf: true,
      savedAt: Date.now()
    };

    await putFile('pkg:' + meta.id, { data: data, images: images, videos: savedVideos });
    await idbPut('meta', meta);

    setStep('save', 'done');
    setBar(100);
    $('#jobTitle').textContent = '完成';
    stopTimer();

    await refreshPosts();
    setTimeout(function () { $('#job').hidden = true; }, 1200);
    toast('已存好，可以离线看了');
    switchTab('library');
    openDetail(meta.id);
  } catch (err) {
    stopTimer();
    var msg = err && err.message ? err.message : String(err);
    var active = $('#steps li.on');
    if (active) { active.classList.remove('on'); active.classList.add('fail'); }
    $('#jobTitle').textContent = '没成功';
    $('#jobErr').hidden = false;
    $('#jobErr').textContent = msg;
    $('#jobLog').hidden = false;
    $('#jobLog').href = logUrl;
    setBar(100);
    $('#bar').style.background = 'linear-gradient(90deg,#f4212e,#ff7b81)';
  } finally {
    state.busy = false;
    btn.disabled = false;
    $('#btnGoText').textContent = '保存这条推文';
  }
}

async function dispatchRun(url) {
  var base = repoBase();
  var t0 = Math.floor(Date.now() / 1000) - 15;

  var res = await fetch(API + base + '/actions/workflows/' + encodeURIComponent(state.cfg.workflow) + '/dispatches', {
    method: 'POST',
    headers: ghHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ref: state.cfg.branch, inputs: { url: url } }),
    cache: 'no-store'
  });

  if (res.status !== 204) throw new Error(await readError(res));

  for (var i = 0; i < 15; i++) {
    var data = await ghJson(base + '/actions/runs?event=workflow_dispatch&per_page=10');
    var list = (data.workflow_runs || []).filter(function (r) {
      return Date.parse(r.created_at) / 1000 >= t0;
    });
    var hit = null;
    for (var j = 0; j < list.length; j++) {
      if (String(list[j].path || '').indexOf(state.cfg.workflow) >= 0) { hit = list[j]; break; }
    }
    if (!hit && list.length) hit = list[0];
    if (hit) return hit.id;
    await wait(2500);
  }
  throw new Error('任务没出现在 Actions 列表里，可能 Token 缺少 Actions 写权限');
}

async function waitRun(runId, onTick) {
  var base = repoBase();
  var last = null;
  for (var i = 0; i < 135; i++) {
    last = await ghJson(base + '/actions/runs/' + runId);
    if (onTick) onTick(last);
    if (last.status === 'completed') return last;
    await wait(4000);
  }
  throw new Error('等太久了，任务还没结束，可到 Actions 页面看看');
}

async function fetchWithRetry(path, tries, onProgress) {
  var lastErr = null;
  for (var i = 0; i < tries; i++) {
    try {
      var blob = await getRawFile(path, onProgress);
      return await blob.text();
    } catch (e) {
      lastErr = e;
      if (e && e.name === 'AbortError') throw new Error('下载超时，稍后再试');
      await wait(i < 4 ? 2500 : 6000);
    }
  }
  throw new Error('产物还没推上来：' + (lastErr && lastErr.message ? lastErr.message : '网络错误'));
}

/* ---------- 列表 ---------- */

function switchTab(name) {
  var save = $('#viewSave');
  var lib = $('#viewLibrary');
  if (!save || !lib) return;
  var isLib = name === 'library';
  save.hidden = isLib;
  lib.hidden = !isLib;
  $$('.tab').forEach(function (t) {
    t.classList.toggle('on', t.getAttribute('data-tab') === name);
  });
  window.scrollTo(0, 0);
}

async function refreshPosts() {
  var list = await idbAll('meta');
  list.sort(function (a, b) { return (b.savedAt || 0) - (a.savedAt || 0); });
  state.posts = list;
  renderList();
}

function renderList() {
  var box = $('#list');
  var empty = $('#empty');
  $('#count').textContent = state.posts.length ? state.posts.length + ' 条' : '0 条';

  if (!state.posts.length) {
    box.innerHTML = '';
    empty.hidden = false;
    return;
  }
  empty.hidden = true;

  box.innerHTML = state.posts.map(function (p) {
    var cover = p.thumb
      ? '<img src="' + esc(p.thumb) + '" alt="" loading="lazy">'
      : '<div class="cover-x">X</div>';
    var hasMotion = !!(p.videos || p.gifs);
    var realVideos = (p.videos || 0) - (p.gifs || 0);
    var label = realVideos > 0 ? '视频' : (p.gifs ? '动图 GIF' : (p.images ? p.images + ' 张图' : '图文'));
    var badgeCls = hasMotion ? ' video' : '';
    var text = (p.title || p.text || '').replace(/\s+/g, ' ').trim() || '（没有正文）';
    var bits = [];
    if (p.images && hasMotion) bits.push(p.images + ' 张图');
    if (p.videos && p.videos > (p.gifs || 0)) bits.push((p.videos - (p.gifs || 0)) + ' 个视频');
    if (p.gifs) bits.push(p.gifs + ' 个动图');
    bits.push(fmtBytes(p.bytes));
    bits.push(p.date ? fmtDate(p.date).slice(0, 10) : '已保存');
    return '<button class="item" data-id="' + esc(p.id) + '" type="button">' +
      '<div class="item-cover' + (hasMotion ? '' : ' still') + '">' +
        (p.thumb && !hasMotion ? '<img class="cover-bg" src="' + esc(p.thumb) + '" alt="" aria-hidden="true">' : '') + cover +
        '<span class="item-badge' + badgeCls + '">' + esc(label) + '</span>' +
        (hasMotion ? '<span class="item-play"></span>' : '') +
      '</div>' +
      '<div class="item-body">' +
        '<div class="item-top"><span class="item-name">' + esc(p.name) + '</span>' +
        '<span class="item-handle">@' + esc(p.handle) + '</span></div>' +
        '<div class="item-text">' + esc(text) + '</div>' +
        '<div class="item-foot">' + bits.map(esc).join('<span class="dot-sep">·</span>') + '</div>' +
      '</div>' +
    '</button>';
  }).join('');
}

/* ---------- 详情 ---------- */

async function openDetail(id) {
  var meta = state.posts.find(function (p) { return p.id === id; });
  if (!meta) return;

  state.current = meta;
  $('#detailTitle').textContent = '@' + meta.handle;
  var body = $('#detailBody');
  body.innerHTML = '<div class="skeleton" style="height:120px"></div>' +
    '<div class="skeleton" style="height:180px;margin-top:12px"></div>';
  openSheet('sheetDetail');

  await wait(16);

  var pkg = await getFile('pkg:' + id);
  if (pkg && pkg.data) {
    state.currentData = pkg.data;
    renderDetail(meta, pkg.data, pkg.images || []);
    return;
  }

  var html = await getFile('html:' + id);
  if (!html) {
    body.innerHTML = '<p class="hint">本地数据不完整，重新存档一次就好。</p>';
    return;
  }

  var d = parseArchive(html, { id: meta.id, handle: meta.handle });
  state.currentData = d;
  renderDetail(meta, {
    id: d.id,
    url: meta.url,
    handle: d.handle,
    name: d.name,
    avatarUrl: d.avatar,
    title: d.title,
    text: d.text,
    date: d.date,
    stats: d.stats,
    replies: d.replies,
    video: d.video
  }, d.images);
}

function renderDetail(meta, data, images) {
  var body = $('#detailBody');
  images = images || [];
  var avatar = data.avatarUrl || data.avatar || meta.avatar || '';
  var name = data.name || meta.name;
  var handle = data.handle || meta.handle;

  var html = '';
  var vids = normVideos(data);
  var photos = images.filter(Boolean);
  var hasMedia = vids.length || images.length;

  if (hasMedia) {
    html += '<div class="detail-hero">';
    vids.forEach(function (v, i) {
      html += '<div class="video-box">' +
        '<div class="video-wrap" data-vi="' + i + '">' +
          '<div class="video-hint"><span class="spinner sm"></span> ' + (v.gif ? '动图' : '视频') + '加载中…</div>' +
        '</div>' +
        '<div class="video-tools"><button class="btn primary" type="button" data-act="save-video" data-vi="' + i + '">' +
          '<svg class="btn-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 21h14"/></svg>' +
          '保存' + (v.gif ? 'GIF' : '视频') + '到手机</button></div>' +
        '<p class="video-note">' + (v.gif ? '真 GIF 文件 · 循环播放' : '按原画质保存 · 不转码不压缩') + '</p>' +
      '</div>';
    });

    if (images.length) {
      var n = images.length;
      var cls = n === 1 ? 'n1' : (n === 2 ? 'n2' : (n === 3 ? 'n3' : 'n4'));
      html += '<div class="detail-media ' + cls + '" id="mediaGrid">';
      images.forEach(function (src, i) {
        if (src) {
          html += '<div class="ph-item" data-i="' + i + '"><img src="' + esc(src) + '" alt="" loading="lazy"></div>';
        } else {
          html += '<div class="ph-item miss" data-i="' + i + '">图片未下载<em>点一下重试</em></div>';
        }
      });
      html += '</div>';
      if (photos.length < n) {
        html += '<button class="more-btn" type="button" data-act="retry-img">补下载 ' + (n - photos.length) + ' 张图片</button>';
      }
    }
    html += '</div>';
  }

  html += '<div class="detail-author">';
  html += avatar
    ? '<img class="detail-avatar" src="' + esc(avatar) + '" alt="">'
    : '<div class="detail-avatar"></div>';
  html += '<div class="detail-who"><div class="detail-name">' + esc(name) + '</div>' +
    '<div class="detail-handle">@' + esc(handle) + '</div></div>';
  html += '<a class="detail-open" href="' + esc(meta.url) + '" target="_blank" rel="noopener">原帖 ›</a>';
  html += '</div>';

  var text = data.text || '';
  var longText = text.length > 1200;
  if (data.title) {
    html += '<h2 class="detail-title">' + esc(data.title) + '</h2>';
  }
  html += '<div class="detail-text' + (text.length > 320 ? ' long' : '') + (longText ? ' clamp' : '') + '" id="detailText">' +
    (text ? esc(text) : '<span class="dim">（这条推文没有可提取的正文，可打开网页存档查看）</span>') + '</div>';
  if (longText) {
    html += '<button class="more-btn" type="button" data-act="more">展开全文 · ' + text.length + ' 字</button>';
  }

  if (data.stats) {
    var s = data.stats;
    var parts = [];
    if (s.reply != null) parts.push('<span><b>' + fmtNum(s.reply) + '</b>回复</span>');
    if (s.repost != null) parts.push('<span><b>' + fmtNum(s.repost) + '</b>转发</span>');
    if (s.like != null) parts.push('<span><b>' + fmtNum(s.like) + '</b>喜欢</span>');
    if (s.bookmark != null) parts.push('<span><b>' + fmtNum(s.bookmark) + '</b>收藏</span>');
    if (s.view != null) parts.push('<span><b>' + fmtNum(s.view) + '</b>浏览</span>');
    if (parts.length) html += '<div class="stats">' + parts.join('') + '</div>';
  }

  var metaBits = [];
  if (data.date) metaBits.push('发布于 ' + fmtDate(data.date));
  metaBits.push('存档于 ' + fmtDate(new Date(meta.savedAt).toISOString()));
  metaBits.push(fmtBytes(meta.bytes));
  html += '<div class="meta-line">' + metaBits.map(esc).join(' · ') + '</div>';

  html += '<div class="detail-secondary">';
  html += '<button class="btn ghost" type="button" data-act="share">分享</button>';
  html += '<button class="btn ghost" type="button" data-act="web">网页存档</button>';
  html += '<button class="btn ghost" type="button" data-act="pdf">存 PDF</button>';
  html += '</div>';
  html += '<div class="detail-danger"><button class="btn danger-ghost" type="button" data-act="del">删除这条存档</button></div>';

  if (data.replies && data.replies.length) {
    html += '<div class="replies"><h3>存档里的热门回复</h3>';
    data.replies.forEach(function (r) {
      html += '<div class="reply"><div class="reply-top"><span class="reply-name">' + esc(r.name) + '</span>' +
        '<span class="reply-handle">@' + esc(r.handle) + '</span></div>' +
        '<div class="reply-text">' + esc(r.text) + '</div></div>';
    });
    html += '</div>';
  }

  body.innerHTML = html;
  body.scrollTop = 0;

  // 图片点击查看
  var grid = $('#mediaGrid');
  if (grid) {
    grid.addEventListener('click', function (e) {
      var cell = e.target.closest('.ph-item');
      if (!cell) return;
      var i = parseInt(cell.getAttribute('data-i'), 10) || 0;
      if (cell.classList.contains('miss')) { retryImage(meta, i); return; }
      var k = 0;
      for (var j = 0; j < i; j++) { if (images[j]) k++; }
      openViewer(photos, k);
    });
  }

  // 视频 / 动图
  vids.forEach(function (v, i) { loadVideo(meta, i, v); });

  // 操作（用 onclick 覆盖，避免多次打开后监听器叠加）
  body.onclick = function (e) {
    var btn = e.target.closest('[data-act]');
    if (!btn) return;
    var act = btn.getAttribute('data-act');
    if (act === 'web') showWebArchive(meta);
    if (act === 'pdf') savePdf(meta);
    if (act === 'share') sharePost(meta);
    if (act === 'del') removePost(meta);
    if (act === 'retry-img') retryAllImages(meta);
    if (act === 'retry-video') loadVideo(meta, parseInt(btn.getAttribute('data-vi'), 10) || 0, normVideos(state.currentData)[parseInt(btn.getAttribute('data-vi'), 10) || 0]);
    if (act === 'save-video') saveVideo(meta, parseInt(btn.getAttribute('data-vi'), 10) || 0);
    if (act === 'more') {
      var t = $('#detailText');
      var clamped = t.classList.toggle('clamp');
      btn.textContent = clamped ? ('展开全文 · ' + t.textContent.length + ' 字') : '收起';
    }
  };
}

async function loadVideo(meta, index, item) {
  var box = document.querySelector('.video-wrap[data-vi="' + index + '"]');
  if (!box || !item) return;
  var src = item.src || '';
  var gif = !!item.gif;
  try {
    var blob = await getFile(videoBlobKey(meta.id, src));
    if (!blob && src.indexOf('media/') === 0) {
      box.innerHTML = '<div class="video-hint"><span class="spinner sm"></span> 补下载' + (gif ? '动图' : '视频') + '…</div>';
      blob = await getRawFile(archiveFile(meta, src));
      await putFile(videoBlobKey(meta.id, src), blob);
    }
    if (!blob) throw new Error('本地没有这个文件');
    var url = URL.createObjectURL(blob);
    box.innerHTML = '';
    if (gif && isGifSrc(src)) {
      var img = document.createElement('img');
      img.className = 'gif-anim';
      img.alt = '';
      img.src = url;
      box.appendChild(img);
      return;
    }
    var v = document.createElement('video');
    v.controls = !gif;
    v.playsInline = true;
    v.setAttribute('playsinline', '');
    v.setAttribute('webkit-playsinline', '');
    v.preload = 'metadata';
    if (gif) {
      v.loop = true;
      v.muted = true;
      v.autoplay = true;
    }
    v.src = url;
    box.innerHTML = '';
    box.appendChild(v);
    if (gif) { v.play().catch(function () { /* ignore */ }); }
  } catch (e) {
    box.innerHTML = '<div class="video-hint">' + (gif ? '动图' : '视频') + '没取到：' +
      esc(e.message || '网络错误') +
      ' <button class="mini-btn" type="button" data-act="retry-video" data-vi="' + index + '">重试</button></div>';
  }
}

async function saveVideo(meta, index) {
  var item = normVideos(state.currentData)[index];
  if (!item) return;
  var btn = document.querySelector('[data-act="save-video"][data-vi="' + index + '"]');
  var key = videoBlobKey(meta.id, item.src);
  var label = item.gif ? '动图' : '视频';
  var isGif = isGifSrc(item.src);
  var fname = meta.handle + '-' + meta.id + '-' + vidKey(item.src);
  var mime = isGif ? 'image/gif' : 'video/mp4';

  if (btn && btn.disabled) return;
  if (btn) savingLabel(btn, '读取' + label + '…');

  try {
    var blob = await getFile(key);
    if (!blob && item.src.indexOf('media/') === 0) {
      toast('正在下载' + label + '…');
      blob = await getRawFile(archiveFile(meta, item.src));
      await putFile(key, blob);
    }
    if (!blob) {
      toast('本地没有这个文件，重新存档一次');
      return;
    }

    if (NATIVE) {
      if (!mediaSaver()) {
        toast('当前安装包缺少保存组件，请安装最新版');
        return;
      }
      if (btn) savingLabel(btn, '准备保存…');
      await saveBlobToPhone(blob, fname, mime, isGif ? 'image' : 'video', function (pct) {
        if (btn) savingLabel(btn, '保存中 ' + pct + '%');
      });
      toast((isGif ? 'GIF' : '视频') + '已保存到相册 · X 视频保存');
      return;
    }

    try {
      var file = new File([blob], fname, { type: mime });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({ files: [file], title: label + ' · @' + meta.handle });
        return;
      }
    } catch (e) { /* 用户取消 */ }
    var url = URL.createObjectURL(blob);
    var a = document.createElement('a');
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
    toast(label + '已保存');
  } catch (e) {
    toast('保存失败：' + (e && e.message ? e.message : '系统没有响应'));
  } finally {
    if (btn) savingLabel(btn, null);
  }
}

async function retryImage(meta, index) {
  var d = state.currentData || {};
  var path = (d.images || [])[index];
  if (!path) { toast('没有这张图的地址'); return; }
  var pkg = await getFile('pkg:' + meta.id);
  if (!pkg) { toast('本地数据缺失，重新存档一次'); return; }
  toast('正在补下载图片…');
  try {
    var blob = await getRawFile(archiveFile(meta, path));
    pkg.images[index] = await blobToDataURL(blob);
    await putFile('pkg:' + meta.id, pkg);
    renderDetail(meta, d, pkg.images);
  } catch (e) {
    toast('还是没下载下来：' + (e.message || '网络错误'));
  }
}

async function retryAllImages(meta) {
  var d = state.currentData || {};
  var pkg = await getFile('pkg:' + meta.id);
  if (!pkg) return;
  var list = d.images || [];
  for (var i = 0; i < list.length; i++) {
    if (pkg.images[i]) continue;
    try {
      var blob = await getRawFile(archiveFile(meta, list[i]));
      pkg.images[i] = await blobToDataURL(blob);
    } catch (e) { /* 跳过 */ }
  }
  await putFile('pkg:' + meta.id, pkg);
  renderDetail(meta, d, pkg.images);
}

async function showWebArchive(meta) {
  var html = await getFile('html:' + meta.id);
  openSheet('sheetFrame');
  if (html) {
    frameDone('网页存档', new Blob([html], { type: 'text/html' }));
    return;
  }
  frameBusy('网页存档', '首次打开要下载完整离线页（约 8 MB），之后就不用再下…');
  try {
    var text = await fetchWithRetry(
      archiveFile(meta, 'post.html'),
      3,
      function (got) { frameBusy('网页存档', '下载中 ' + fmtBytes(got) + '…'); }
    );
    await putFile('html:' + meta.id, text);
    frameDone('网页存档', new Blob([text], { type: 'text/html' }));
  } catch (e) {
    frameBusy('网页存档', '下载失败：' + (e.message || '网络错误'));
  }
}

async function savePdf(meta) {
  openSheet('sheetFrame');
  var blob = await getFile('pdf:' + meta.id);
  if (!blob) {
    frameBusy('PDF', '正在下载 PDF…');
    try {
      var path = archiveFile(meta, 'post.pdf');
      blob = await getRawFile(path, function (got, total) {
        frameBusy('PDF', '下载中 ' + fmtBytes(got) + (total ? ' / ' + fmtBytes(total) : '') + '…');
      });
      await putFile('pdf:' + meta.id, blob);
    } catch (e) {
      frameBusy('PDF', '下载失败：' + (e.message || '网络错误'));
      return;
    }
  }
  closeTop();
  await deliverPdf(meta, blob);
}

async function deliverPdf(meta, blob) {
  var fname = meta.handle + '-' + meta.id + '.pdf';
  if (NATIVE) {
    if (!mediaSaver()) { toast('当前安装包缺少保存组件，请安装最新版'); return; }
    toast('正在保存 PDF…');
    try {
      await saveBlobToPhone(blob, fname, 'application/pdf', 'download');
      toast('PDF 已保存到下载 · X 视频保存');
    } catch (e) {
      toast('保存失败：' + (e && e.message ? e.message : '系统没有响应'));
    }
    return;
  }
  try {
    var file = new File([blob], fname, { type: 'application/pdf' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: meta.name + ' 的推文存档' });
      return;
    }
  } catch (e) { /* 用户取消或不支持，走下载 */ }
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url;
  a.download = fname;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
  toast('PDF 已保存到手机下载目录');
}

async function sharePost(meta) {
  var shareData = {
    title: meta.name + ' 的推文存档',
    text: (meta.text || '').slice(0, 120),
    url: meta.url
  };
  if (navigator.share) {
    try { await navigator.share(shareData); return; } catch (e) { /* 用户取消 */ }
  }
  try {
    await navigator.clipboard.writeText(meta.url);
    toast('原帖链接已复制');
  } catch (e) {
    toast(meta.url);
  }
}

async function removePost(meta) {
  if (!confirm('删除「' + meta.name + '」这条存档？本机文件会一起删掉。')) return;
  var pkg = await getFile('pkg:' + meta.id);
  var vids = normVideos(pkg && pkg.data);
  for (var i = 0; i < vids.length; i++) {
    await idbDel('files', videoBlobKey(meta.id, vids[i].src));
  }
  await idbDel('meta', meta.id);
  await idbDel('files', 'pkg:' + meta.id);
  await idbDel('files', 'html:' + meta.id);
  await idbDel('files', 'pdf:' + meta.id);
  await refreshPosts();
  closeTop();
  toast('已删除');
}

/* ---------- 图片查看 ---------- */

var viewerState = { images: [], index: 0 };

function openViewer(images, index) {
  var track = $('#viewerTrack');
  viewerState.images = images;
  viewerState.index = index;
  track.innerHTML = images.map(function (src) {
    return '<div class="viewer-slide"><img src="' + esc(src) + '" alt=""></div>';
  }).join('');
  $('#viewer').hidden = false;
  $('#viewerCount').textContent = (index + 1) + ' / ' + images.length;

  requestAnimationFrame(function () {
    track.scrollLeft = index * track.clientWidth;
  });

  track.onscroll = function () {
    var i = Math.round(track.scrollLeft / track.clientWidth);
    viewerState.index = i;
    $('#viewerCount').textContent = (i + 1) + ' / ' + images.length;
  };

  $('#viewerSave').onclick = saveImageOriginal;
}

function sniffImage(buf) {
  var b = new Uint8Array(buf.slice(0, 12));
  if (b[0] === 0xFF && b[1] === 0xD8) return { ext: 'jpg', mime: 'image/jpeg' };
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4E) return { ext: 'png', mime: 'image/png' };
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) return { ext: 'gif', mime: 'image/gif' };
  if (b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57) return { ext: 'webp', mime: 'image/webp' };
  return null;
}

async function saveImageOriginal() {
  var src = viewerState.images[viewerState.index];
  var meta = state.current;
  if (!src || !meta) return;
  var blob;
  try {
    blob = await (await fetch(src)).blob();
  } catch (e) {
    toast('原图读取失败');
    return;
  }
  var info = sniffImage(await blob.arrayBuffer());
  var ext = info ? info.ext : 'jpg';
  var mime = info ? info.mime : 'image/jpeg';
  var fname = meta.handle + '-' + meta.id + '-img' + (viewerState.index + 1) + '.' + ext;
  var btn = $('#viewerSave');
  if (NATIVE) {
    if (!mediaSaver()) { toast('当前安装包缺少保存组件，请安装最新版'); return; }
    savingLabel(btn, '保存中…');
    try {
      await saveBlobToPhone(blob, fname, mime, 'image', function (pct) {
        savingLabel(btn, '保存中 ' + pct + '%');
      });
      toast('原图已保存到相册 · X 视频保存');
    } catch (e) {
      toast('保存失败：' + (e && e.message ? e.message : '系统没有响应'));
    } finally {
      savingLabel(btn, null);
    }
    return;
  }
  try {
    var file = new File([blob], fname, { type: mime });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: '原图 · @' + meta.handle });
      return;
    }
  } catch (e) { /* 用户取消 */ }
  var url = URL.createObjectURL(blob);
  var a = document.createElement('a');
  a.href = url;
  a.download = fname;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(function () { URL.revokeObjectURL(url); }, 30000);
  toast('原图已保存');
}

/* ---------- 内嵌浏览器 ---------- */

var frameUrl = null;

function frameRelease() {
  if (frameUrl && frameUrl.indexOf('blob:') === 0) URL.revokeObjectURL(frameUrl);
  frameUrl = null;
}

function frameBusy(title, text) {
  $('#frameTitle').textContent = title;
  var l = $('#frameLoading');
  l.hidden = false;
  var p = l.querySelector('.frame-msg p');
  if (p) { p.textContent = text; return; }
  l.innerHTML = '<div class="frame-msg"><span class="spinner"></span><p>' + esc(text) + '</p></div>';
  $('#frameBody').src = 'about:blank';
  $('#frameOpen').hidden = true;
}

function frameDone(title, blob) {
  frameRelease();
  frameUrl = URL.createObjectURL(blob);
  $('#frameTitle').textContent = title;
  $('#frameLoading').hidden = true;
  $('#frameOpen').hidden = false;
  $('#frameOpen').href = frameUrl;
  $('#frameBody').src = frameUrl;
}

/* ---------- 面板栈 ---------- */

var sheetStack = [];

function openSheet(id) {
  var el = document.getElementById(id);
  if (!el || !el.hidden) return;
  el.hidden = false;
  el.setAttribute('aria-hidden', 'false');
  sheetStack.push(id);
  document.body.style.overflow = 'hidden';
  try { history.pushState({ sheet: id }, ''); } catch (e) { /* ignore */ }
}

function closeSheet(id) {
  var el = document.getElementById(id);
  if (!el || el.hidden) return;
  el.hidden = true;
  el.setAttribute('aria-hidden', 'true');
  var i = sheetStack.indexOf(id);
  if (i >= 0) sheetStack.splice(i, 1);
  if (!sheetStack.length) document.body.style.overflow = '';
}

function closeTop() {
  if (sheetStack.length) {
    try { history.back(); return; } catch (e) { /* ignore */ }
  }
  if (!$('#viewer').hidden) $('#viewer').hidden = true;
}

window.addEventListener('popstate', function () {
  var id = sheetStack.pop();
  if (id) {
    var el = document.getElementById(id);
    if (el) { el.hidden = true; el.setAttribute('aria-hidden', 'true'); }
    if (!sheetStack.length) document.body.style.overflow = '';
  } else if (!$('#viewer').hidden) {
    $('#viewer').hidden = true;
  }
});

// 安卓实体返回键：先关最上层的图片查看器 / 面板，再回首页；
// 返回 false 才让原生壳退出 App。
window.handleNativeBack = function () {
  try {
    var viewer = document.getElementById('viewer');
    if (viewer && !viewer.hidden) {
      viewer.hidden = true;
      return true;
    }
    if (sheetStack.length) {
      closeTop();
      return true;
    }
    var lib = document.getElementById('viewLibrary');
    if (lib && !lib.hidden) {
      switchTab('save');
      return true;
    }
  } catch (e) { /* ignore */ }
  return false;
};

/* ---------- 从仓库导入 ---------- */

async function openImport() {
  if (!cfgReady()) { toast('先去设置里填 GitHub Token'); return; }
  openSheet('sheetImport');
  var body = $('#importBody');
  body.innerHTML = '<div class="hint"><span class="spinner sm"></span> 正在读取仓库里的历史存档…</div>';

  try {
    var base = repoBase();
    var tree = await ghJson(base + '/git/trees/' + encodeURIComponent(state.cfg.branch) + '?recursive=1');
    var paths = (tree.tree || []).filter(function (t) {
      return /^archive\/[^/]+\/[0-9]+\/post\.html$/.test(t.path);
    });

    var have = {};
    state.posts.forEach(function (p) { have[p.id] = 1; });

    var rows = paths.map(function (t) {
      var m = t.path.match(/^archive\/([^/]+)\/(\d+)\/post\.html$/);
      return { author: m[1], id: m[2], size: t.size || 0, done: !!have[m[2]] };
    }).sort(function (a, b) { return b.id.localeCompare(a.id); });

    if (!rows.length) {
      body.innerHTML = '<div class="empty"><p class="empty-title">仓库里还没有存档</p><p class="empty-sub">先在上面存一条，就会出现在这里。</p></div>';
      return;
    }

    body.innerHTML = '<p class="hint" style="margin-bottom:12px">仓库里共 ' + rows.length + ' 条，本机已有 ' +
      rows.filter(function (r) { return r.done; }).length + ' 条。</p>' +
      rows.map(function (r) {
        return '<div class="import-item">' +
          '<div class="import-main">' +
            '<div class="import-title">@' + esc(r.author) + ' · ' + esc(r.id) + '</div>' +
            '<div class="import-sub">' + fmtBytes(r.size) + '</div>' +
          '</div>' +
          (r.done
            ? '<button class="btn ghost" type="button" disabled>已在本地</button>'
            : '<button class="btn ghost" type="button" data-import="' + esc(r.author) + '|' + esc(r.id) + '">导入</button>') +
        '</div>';
      }).join('');

    body.onclick = async function (e) {
      var btn = e.target.closest('[data-import]');
      if (!btn) return;
      var kv = btn.getAttribute('data-import').split('|');
      btn.disabled = true;
      btn.textContent = '导入中';
      try {
        await importOne(kv[0], kv[1]);
        btn.textContent = '已导入';
        await refreshPosts();
      } catch (err) {
        btn.disabled = false;
        btn.textContent = '重试';
        toast('导入失败：' + (err.message || ''));
      }
    };
  } catch (err) {
    body.innerHTML = '<p class="err">读取失败：' + esc(err.message || '') + '</p>';
  }
}

async function importOne(author, id) {
  var base = repoBase();
  var dirPath = 'archive/' + author + '/' + id;
  var refParam = '?ref=' + encodeURIComponent(state.cfg.branch);

  var data = await fetchPostJson(base + '/contents/' + dirPath + '/post.json' + refParam);
  var images = [];
  var sizeTotal = 0;

  if (data) {
    if (data.avatar) {
      try {
        var ab = await getRawFile(base + '/contents/' + dirPath + '/' + data.avatar + refParam);
        data.avatarUrl = await blobToDataURL(ab);
        sizeTotal += ab.size;
      } catch (e) { data.avatarUrl = ''; }
    }
    var list = data.images || [];
    for (var i = 0; i < list.length; i++) {
      try {
        var b = await getRawFile(base + '/contents/' + dirPath + '/' + list[i] + refParam);
        images.push(await blobToDataURL(b));
        sizeTotal += b.size;
      } catch (e) {
        images.push(null);
      }
    }
  } else {
    var html = await getRawFile(base + '/contents/' + dirPath + '/post.html' + refParam).then(function (x) { return x.text(); });
    var d = parseArchive(html, { id: id, handle: author });
    data = {
      id: id,
      url: 'https://x.com/' + author + '/status/' + id,
      handle: d.handle,
      name: d.name,
      avatarUrl: d.avatar,
      title: d.title,
      text: d.text,
      date: d.date,
      stats: d.stats,
      replies: d.replies,
      video: d.video
    };
    images = d.images;
    sizeTotal = html.length;
    await putFile('html:' + id, html);
  }

  var ivl = normVideos(data);
  var savedVideos = [];
  for (var vi = 0; vi < ivl.length; vi++) {
    try {
      var vb = await getRawFile(base + '/contents/' + dirPath + '/' + ivl[vi].src + refParam);
      await putFile(videoBlobKey(id, ivl[vi].src), vb);
      sizeTotal += vb.size;
      savedVideos.push({ src: ivl[vi].src, gif: !!ivl[vi].gif, bytes: vb.size });
    } catch (e) {
      savedVideos.push({ src: ivl[vi].src, gif: !!ivl[vi].gif, bytes: 0 });
    }
  }
  if (savedVideos.length) data.videos = savedVideos;

  var thumb = '';
  for (var t = 0; t < images.length; t++) {
    if (images[t]) { thumb = await makeThumb(images[t]); break; }
  }
  if (!thumb && savedVideos.length && savedVideos[0].bytes) {
    try {
      var firstBlob = await getFile(videoBlobKey(id, savedVideos[0].src));
      if (firstBlob) {
        thumb = isGifSrc(savedVideos[0].src)
          ? await makeThumb(await blobToDataURL(firstBlob))
          : await videoThumb(firstBlob);
      }
    } catch (e) { /* ignore */ }
  }

  var meta = {
    id: id,
    dir: author,
    url: data.url || ('https://x.com/' + author + '/status/' + id),
    handle: data.handle || author,
    name: data.name || author,
    avatar: data.avatarUrl || '',
    title: data.title || '',
    text: (data.text || '').slice(0, 800),
    date: data.date || '',
    stats: data.stats || null,
    images: images.filter(Boolean).length,
    imgTotal: (data.images || []).length || images.length,
    videos: savedVideos.filter(function (v) { return v.bytes > 0; }).length,
    gifs: savedVideos.filter(function (v) { return v.bytes > 0 && v.gif; }).length,
    thumb: thumb,
    bytes: sizeTotal,
    hasPdf: true,
    savedAt: Date.now()
  };

  await putFile('pkg:' + id, { data: data, images: images, videos: savedVideos });
  await idbPut('meta', meta);
}

/* ---------- 设置 ---------- */

function fillSettings() {
  $('#setToken').value = state.cfg.token || '';
  $('#setRepo').value = state.cfg.repo || '';
  $('#setWorkflow').value = state.cfg.workflow || '';
  $('#setBranch').value = state.cfg.branch || '';
  $('#cfgStatus').textContent = '';
  $('#cfgStatus').className = 'status-line';
}

function readSettings() {
  state.cfg.token = $('#setToken').value.trim();
  state.cfg.repo = $('#setRepo').value.trim();
  state.cfg.workflow = ($('#setWorkflow').value.trim() || 'archive.yml');
  state.cfg.branch = ($('#setBranch').value.trim() || 'main');
  saveCfg();
}

async function testConn() {
  readSettings();
  var box = $('#cfgStatus');
  box.className = 'status-line';
  box.innerHTML = '<span class="spinner sm"></span> 正在验证…';
  try {
    var base = repoBase();
    var repo = await ghJson(base);
    var perm = repo.permissions || {};
    var msg = '连接正常：' + repo.full_name + '（' + (repo.private ? '私有' : '公开') + '）';
    if (!perm.push) msg += ' ⚠️ Token 可能没有写入权限';
    box.className = 'status-line ok';
    box.textContent = msg;
  } catch (e) {
    box.className = 'status-line bad';
    box.textContent = e.message || '连接失败';
  }
}

async function updateStorageInfo() {
  var bytes = state.posts.reduce(function (a, p) { return a + (p.bytes || 0); }, 0);
  var txt = state.posts.length + ' 条存档，约 ' + fmtBytes(bytes);
  try {
    if (navigator.storage && navigator.storage.estimate) {
      var est = await navigator.storage.estimate();
      if (est && est.quota) {
        txt += '；本机可用配额约 ' + fmtBytes(est.quota) + '，已用 ' + fmtBytes(est.usage || 0);
      }
    }
  } catch (e) { /* ignore */ }
  $('#storageInfo').textContent = txt;
}

/* ---------- 启动 ---------- */

function bind() {
  $('#btnGo').addEventListener('click', function () {
    runArchive($('#urlInput').value);
  });

  $('#urlInput').addEventListener('keydown', function (e) {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) runArchive(e.target.value);
  });

  $('#btnPaste').addEventListener('click', async function () {
    try {
      var t = await navigator.clipboard.readText();
      if (!t) { toast('剪贴板是空的'); return; }
      var n = normalizeInput(t);
      $('#urlInput').value = n || t;
    } catch (e) {
      toast('浏览器不给读剪贴板，长按输入框粘贴吧');
      $('#urlInput').focus();
    }
  });

  $('#btnSettings').addEventListener('click', function () {
    fillSettings();
    openSheet('sheetSettings');
    updateStorageInfo();
  });

  $$('.tab').forEach(function (tab) {
    tab.addEventListener('click', function () {
      var which = tab.getAttribute('data-tab');
      if (which === 'settings') {
        fillSettings();
        openSheet('sheetSettings');
        updateStorageInfo();
        return;
      }
      switchTab(which);
    });
  });

  $('#hintSetup').addEventListener('click', function () {
    fillSettings();
    openSheet('sheetSettings');
  });

  $('#btnTest').addEventListener('click', testConn);
  $('#btnSaveCfg').addEventListener('click', function () {
    readSettings();
    fillSettings();
    toast('已保存');
    $('#tokenHint').hidden = cfgReady();
  });

  $('#btnImport').addEventListener('click', openImport);

  $('#btnRefresh').addEventListener('click', async function () {
    await refreshPosts();
    await updateStorageInfo();
    toast('已刷新');
  });

  $('#btnClearAll').addEventListener('click', async function () {
    if (!confirm('清空本机所有存档？仓库里的文件不受影响。')) return;
    for (var i = 0; i < state.posts.length; i++) {
      await idbDel('meta', state.posts[i].id);
      await idbDel('files', 'pkg:' + state.posts[i].id);
      await idbDel('files', 'html:' + state.posts[i].id);
      await idbDel('files', 'pdf:' + state.posts[i].id);
    }
    await refreshPosts();
    await updateStorageInfo();
    toast('已清空');
  });

  $('#list').addEventListener('click', function (e) {
    var item = e.target.closest('.item');
    if (item) openDetail(item.getAttribute('data-id'));
  });

  $$('[data-close]').forEach(function (b) {
    b.addEventListener('click', function () { closeTop(); });
  });

  $('#viewerClose').addEventListener('click', function () { $('#viewer').hidden = true; });
  $('#viewer').addEventListener('click', function (e) {
    if (e.target === $('#viewer')) $('#viewer').hidden = true;
  });
}

async function boot() {
  bind();
  renderSteps();

  $('#tokenHint').hidden = cfgReady();
  $('#buildInfo').textContent = '构建 ' + new Date().toISOString().slice(0, 10);

  await refreshPosts();
  await updateStorageInfo();

  // 分享目标 / 深链
  var params = new URLSearchParams(location.search);
  if (params.get('shared') === '1') {
    try {
      var inbox = await idbGet('kv', 'inbox');
      if (inbox && inbox.u) {
        var n = normalizeInput(inbox.u);
        $('#urlInput').value = n || inbox.u;
        await idbDel('kv', 'inbox');
        toast('已填入分享的链接');
      }
    } catch (e) { /* ignore */ }
    history.replaceState({}, '', location.pathname);
  } else if (params.get('url')) {
    var n2 = normalizeInput(params.get('url'));
    if (n2) $('#urlInput').value = n2;
  }

  if (NATIVE) {
    bindExternalLinks();
    var apkBox = document.getElementById('getApk');
    if (apkBox) apkBox.hidden = true;
  } else if ('serviceWorker' in navigator && location.protocol === 'https:') {
    navigator.serviceWorker.register('./sw.js').catch(function () { /* ignore */ });
  }
}

document.addEventListener('DOMContentLoaded', boot);
