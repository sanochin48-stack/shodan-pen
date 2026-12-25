'use strict';
const $ = s => document.querySelector(s);
const APP_VERSION = '1.3';   // 更新時は sw.js の VERSION も上げる
document.querySelectorAll('.ver').forEach(e => e.textContent = 'Ver ' + APP_VERSION);
const LASER_MS = 3000, FADE_MS = 600;
pdfjsLib.GlobalWorkerOptions.workerSrc = 'pdf.worker.min.js';

// ---- 端末内の保存 (IndexedDB) ----
const dbp = new Promise((ok, ng) => {
  const r = indexedDB.open('shodan-pen', 1);
  r.onupgradeneeded = () => { r.result.createObjectStore('docs', {keyPath:'id'}); r.result.createObjectStore('ink'); };
  r.onsuccess = () => ok(r.result); r.onerror = () => ng(r.error);
});
async function db(store, mode, fn) {
  const d = await dbp;
  return new Promise((ok, ng) => {
    const t = d.transaction(store, mode), r = fn(t.objectStore(store));
    t.oncomplete = () => ok(r.result); t.onerror = t.onabort = () => ng(t.error);
  });
}

// ---- 同梱した日本語フォント情報 ----
const bytes = b => Uint8Array.from(atob(b), c => c.charCodeAt(0));
class CMaps { async fetch({name}) { const d = PDF_ASSETS.cmaps[name + '.bcmap']; if (!d) throw new Error('cmap ' + name); return {cMapData:bytes(d), compressionType:1}; } }
class Fonts { async fetch({filename}) { const d = PDF_ASSETS.fonts[filename]; if (!d) throw new Error('font ' + filename); return bytes(d); } }
const openPdf = buf => pdfjsLib.getDocument({data:new Uint8Array(buf.slice(0)), cMapUrl:'x/', cMapPacked:true, standardFontDataUrl:'x/',
  CMapReaderFactory:CMaps, StandardFontDataFactory:Fonts, useWorkerFetch:false, isEvalSupported:false}).promise;

// ---- 一覧 ----
async function showList() {
  const docs = (await db('docs', 'readonly', s => s.getAll())).sort((a,b) => b.id - a.id);
  $('#list').replaceChildren(...docs.map(d => {
    const row = document.createElement('div'); row.className = 'doc';
    const open = document.createElement('button'); open.className = 'name'; open.textContent = d.name; open.onclick = () => openDoc(d);
    const del = document.createElement('button'); del.textContent = '削除';
    del.onclick = async () => {
      if (!confirm(`「${d.name}」と書き込みを削除しますか？`)) return;
      await db('docs', 'readwrite', s => s.delete(d.id)); await db('ink', 'readwrite', s => s.delete(d.id)); showList();
    };
    row.append(open, del); return row;
  }));
}
$('#openBtn').onclick = () => $('#file').click();
$('#file').onchange = async e => {
  const f = e.target.files[0]; e.target.value = ''; if (!f) return;
  try {
    const data = await f.arrayBuffer();
    (await openPdf(data)).destroy();               // 開けるPDFか先に確認
    const doc = {id:Date.now(), name:f.name, data};
    await db('docs', 'readwrite', s => s.put(doc));
    navigator.storage?.persist?.();
    await showList(); openDoc(doc);
  } catch (err) { alert('このPDFは取り込めませんでした（パスワード付き、破損、容量不足など）\n' + err.message); }
};

// ---- 表示 ----
const area = $('#area'), stage = $('#stage'), cPdf = $('#pdf'), cInk = $('#ink'), cLaser = $('#laser');
let doc, pdf, page, num = 1, ink = {}, base = {w:1,h:1}, view = {s:1,x:0,y:0}, task, wake;
let tool = 'laser';

async function openDoc(d) {
  doc = d; pdf = await openPdf(d.data); num = 1;
  ink = (await db('ink', 'readonly', s => s.get(d.id))) || {};
  $('#home').hidden = true; $('#viewer').hidden = false;
  await showPage(); keepAwake();
}
async function keepAwake() { try { wake = await navigator.wakeLock?.request('screen'); } catch {} }
document.addEventListener('visibilitychange', () => { if (!document.hidden && doc) keepAwake(); });
$('#back').onclick = () => { task?.cancel(); pdf.destroy(); doc = pdf = page = null; lasers = []; wake?.release(); $('#viewer').hidden = true; $('#home').hidden = false; };

async function showPage() {
  lasers = []; cur = null;
  const p = await pdf.getPage(num);
  page = p; $('#page').textContent = `${num} / ${pdf.numPages}`;
  cPdf.width = 0;
  fit();
}
function fit() {
  if (!page) return;
  const v = page.getViewport({scale:1}), r = area.getBoundingClientRect();
  const k = Math.min(r.width / v.width, r.height / v.height);
  base = {w:v.width*k, h:v.height*k};
  view = {s:1, x:(r.width-base.w)/2, y:(r.height-base.h)/2};
  stage.style.width = base.w + 'px'; stage.style.height = base.h + 'px';
  place(); render();
}
const place = () => stage.style.transform = `translate(${view.x}px,${view.y}px) scale(${view.s})`;
async function render() {
  // 拡大率に合わせて描き直す（メモリ節約のため上限あり）
  let q = (window.devicePixelRatio || 1) * view.s;
  q = Math.min(q, Math.sqrt(6e6 / (base.w * base.h)));
  const w = Math.round(base.w*q), h = Math.round(base.h*q);
  const off = document.createElement('canvas'); off.width = w; off.height = h;
  const viewport = page.getViewport({scale:w / page.getViewport({scale:1}).width});
  task?.cancel();
  const mine = task = page.render({canvasContext:off.getContext('2d'), viewport});
  try { await mine.promise; } catch (e) { if (e.name === 'RenderingCancelledException') return; throw e; }
  cPdf.width = w; cPdf.height = h; cPdf.getContext('2d').drawImage(off, 0, 0);
  for (const c of [cInk, cLaser]) { c.width = w; c.height = h; }
  drawInk();
}

// ---- 線を描く（座標はページ幅・高さに対する比率） ----
const WIDTH = {pen:.0035, marker:.022, laser:.007};
function stroke(ctx, s, alpha = 1) {
  const {width:w, height:h} = ctx.canvas, p = s.p;
  ctx.strokeStyle = s.c; ctx.lineWidth = WIDTH[s.t]*(s.w || 1)*w; ctx.lineCap = ctx.lineJoin = 'round';
  ctx.globalAlpha = s.t === 'marker' ? .35 : alpha;
  ctx.beginPath(); ctx.moveTo(p[0][0]*w, p[0][1]*h);
  for (let i = 1; i < p.length-1; i++) ctx.quadraticCurveTo(p[i][0]*w, p[i][1]*h, (p[i][0]+p[i+1][0])/2*w, (p[i][1]+p[i+1][1])/2*h);
  const e = p[p.length-1]; ctx.lineTo(e[0]*w + (p.length === 1 ? .1 : 0), e[1]*h); ctx.stroke();
}
function drawInk() {
  const c = cInk.getContext('2d'); c.clearRect(0, 0, cInk.width, cInk.height);
  for (const s of ink[num] || []) stroke(c, s);
  if (cur && cur.t !== 'laser') stroke(c, cur);
}
let lasers = [];
(function tick() {
  const now = performance.now(), c = cLaser.getContext('2d');
  c.clearRect(0, 0, cLaser.width, cLaser.height);
  lasers = lasers.filter(s => !s.up || now - s.up < LASER_MS);
  for (const s of lasers) {
    const a = s.up ? Math.min(1, (LASER_MS - (now - s.up)) / FADE_MS) : 1;
    c.save(); c.shadowColor = s.c; c.shadowBlur = cLaser.width*.008;
    stroke(c, s, a); c.restore();
  }
  requestAnimationFrame(tick);
})();

// ---- 操作（元に戻す・消しゴム） ----
let history = {};
const save = () => db('ink', 'readwrite', s => s.put(ink, doc.id)).catch(() => alert('書き込みを保存できませんでした。空き容量を確認してください。'));
const hkey = () => doc.id + ':' + num;
function snapshot(before) { (history[hkey()] ||= []).push(before); }
$('#undo').onclick = () => { const h = history[hkey()]; if (h?.length) { ink[num] = h.pop(); drawInk(); save(); } };
$('#clear').onclick = () => { lasers = []; if (ink[num]?.length) { snapshot(ink[num]); ink[num] = []; drawInk(); save(); } };
function erase(pt) {
  const r = 18 / view.s;
  const near = (a, b) => {
    const px = pt[0]*base.w, py = pt[1]*base.h, ax = a[0]*base.w, ay = a[1]*base.h, dx = b[0]*base.w-ax, dy = b[1]*base.h-ay;
    const t = Math.max(0, Math.min(1, ((px-ax)*dx + (py-ay)*dy) / (dx*dx+dy*dy || 1)));
    return Math.hypot(px-ax-t*dx, py-ay-t*dy) < r;
  };
  const list = ink[num] || [], left = list.filter(s => !s.p.some((a, i) => near(a, s.p[i+1] || a)));
  if (left.length < list.length) { if (!erased) { snapshot(list); erased = true; } ink[num] = left; drawInk(); }
}

// ---- 指とペン ----
const touches = new Map();
let cur = null, drawId = null, pinch = null, swipe = null, erased = false, penSeen = false, sharpen;
const local = e => { const r = area.getBoundingClientRect(); return {x:e.clientX-r.left, y:e.clientY-r.top}; };
const norm = q => [(q.x-view.x)/view.s/base.w, (q.y-view.y)/view.s/base.h];
function cancelStroke() {
  if (cur?.t === 'laser') lasers = lasers.filter(s => s !== cur);
  cur = null; drawId = null; if (page) drawInk();
}
area.addEventListener('pointerdown', e => {
  if (!page) return;
  e.preventDefault(); try { area.setPointerCapture(e.pointerId); } catch {}
  const q = local(e);
  if (e.pointerType === 'pen') { penSeen = true; touches.clear(); pinch = swipe = null; }
  else {
    if (drawId !== null && cur && penSeen) return;      // ペン使用中の手のひらは無視
    touches.set(e.pointerId, q);
    if (touches.size === 2) {                             // 2本指で拡大・移動
      cancelStroke(); swipe = null;
      const [a,b] = touches.values();
      pinch = {d:Math.hypot(a.x-b.x, a.y-b.y) || 1, mx:(a.x+b.x)/2, my:(a.y+b.y)/2, ...view};
      return;
    }
    if (touches.size > 2) return;
    if (penSeen && e.pointerType === 'touch') { swipe = {id:e.pointerId, ...q, vx:view.x, vy:view.y}; return; }
  }
  drawId = e.pointerId; erased = false;
  if (tool === 'eraser') { erase(norm(q)); return; }
  cur = {t:tool, c:colors[tool], w:sizes[tool], p:[norm(q)]};
  if (tool === 'laser') lasers.push(cur); else drawInk();
});
area.addEventListener('pointermove', e => {
  const q = local(e);
  if (touches.has(e.pointerId)) touches.set(e.pointerId, q);
  if (pinch && touches.size >= 2) {
    const [a,b] = touches.values();
    const s = Math.max(1, Math.min(5, pinch.s * Math.hypot(a.x-b.x, a.y-b.y) / pinch.d));
    view = {s, x:(a.x+b.x)/2 - (pinch.mx-pinch.x)*s/pinch.s, y:(a.y+b.y)/2 - (pinch.my-pinch.y)*s/pinch.s};
    clamp(); place(); return;
  }
  if (swipe?.id === e.pointerId) {
    if (view.s > 1.02) { view.x = swipe.vx + q.x - swipe.x; view.y = swipe.vy + q.y - swipe.y; clamp(); place(); }
    return;
  }
  if (e.pointerId !== drawId) return;
  for (const ev of (e.getCoalescedEvents?.().length ? e.getCoalescedEvents() : [e])) {
    const pt = norm(local(ev));
    if (tool === 'eraser') erase(pt); else cur?.p.push(pt);
  }
  if (cur && cur.t !== 'laser') drawInk();
});
function end(e) {
  const q = local(e);
  touches.delete(e.pointerId);
  if (pinch) { if (touches.size < 2) { pinch = null; clearTimeout(sharpen); sharpen = setTimeout(() => page && render(), 150); } return; }
  if (swipe?.id === e.pointerId) {
    const dx = q.x - swipe.x, dy = q.y - swipe.y; swipe = null;
    if (view.s <= 1.02 && Math.abs(dx) > 60 && Math.abs(dx) > 2*Math.abs(dy)) go(dx < 0 ? 1 : -1);
    return;
  }
  if (e.pointerId !== drawId) return;
  if (tool === 'eraser') { if (erased) save(); }
  else if (cur?.t === 'laser') cur.up = performance.now();
  else if (cur) { snapshot(ink[num] || []); ink[num] = [...(ink[num] || []), cur]; save(); }
  cur = null; drawId = null;
}
area.addEventListener('pointerup', end);
area.addEventListener('pointercancel', end);
function clamp() {
  const r = area.getBoundingClientRect(), w = base.w*view.s, h = base.h*view.s;
  view.x = w <= r.width ? (r.width-w)/2 : Math.min(0, Math.max(r.width-w, view.x));
  view.y = h <= r.height ? (r.height-h)/2 : Math.min(0, Math.max(r.height-h, view.y));
}

// ---- ボタン ----
let turning = false;
async function go(d) {
  const n = num + d; if (turning || !pdf || n < 1 || n > pdf.numPages) return;
  turning = true; cancelStroke(); num = n; try { await showPage(); } finally { turning = false; }
}
$('#prev').onclick = () => go(-1);
$('#next').onclick = () => go(1);
$('#fit').onclick = fit;
addEventListener('keydown', e => { if (e.key === 'ArrowRight') go(1); if (e.key === 'ArrowLeft') go(-1); });
let rt; addEventListener('resize', () => { clearTimeout(rt); rt = setTimeout(() => page && fit(), 150); });
for (const b of document.querySelectorAll('[data-tool]')) b.onclick = () => {
  tool = b.dataset.tool; document.querySelectorAll('[data-tool]').forEach(x => x.classList.toggle('on', x === b));
  showStyle();
};
// 色と太さは道具ごとに覚える
function load(key, init) {
  try { Object.assign(init, JSON.parse(localStorage.getItem(key))); } catch {}
  return init;
}
function store(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch {} }
const sizes = load('shodan-pen-sizes', {pen:1, marker:1, laser:1});
const colors = load('shodan-pen-colors', {pen:'#111111', marker:'#f5b800', laser:'#e52222'});
function showStyle() {
  const off = tool === 'eraser';
  document.querySelectorAll('.size').forEach(x => { x.disabled = off; x.classList.toggle('on', +x.dataset.size === sizes[tool]); });
  document.querySelectorAll('[data-color]').forEach(x => { x.disabled = off; x.classList.toggle('on', x.dataset.color === colors[tool]); });
}
for (const b of document.querySelectorAll('.size')) b.onclick = () => { sizes[tool] = +b.dataset.size; store('shodan-pen-sizes', sizes); showStyle(); };
for (const b of document.querySelectorAll('[data-color]')) b.onclick = () => { colors[tool] = b.dataset.color; store('shodan-pen-colors', colors); showStyle(); };
showStyle();

// ---- 書き込み入りPDFの書き出し ----
let ready = null;
$('#export').onclick = async () => {
  const btn = $('#export');
  if (ready) {   // 2回目のタップで共有（iPadは操作直後でないと共有画面が出ないため）
    const file = ready; ready = null; btn.textContent = '書き出し'; btn.classList.remove('on');
    if (navigator.canShare?.({files:[file]})) { try { await navigator.share({files:[file]}); } catch {} }
    else { const a = document.createElement('a'); a.href = URL.createObjectURL(file); a.download = file.name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 10000); }
    return;
  }
  btn.disabled = true; btn.textContent = '作成中…';
  try {
    const {PDFDocument, rgb, LineCapStyle} = PDFLib;
    const out = await PDFDocument.load(doc.data.slice(0));
    for (const [n, list] of Object.entries(ink)) {
      if (!list.length) continue;
      const vp = (await pdf.getPage(+n)).getViewport({scale:1}), pg = out.getPage(n-1);
      for (const s of list) {
        const pts = s.p.map(([x,y]) => vp.convertToPdfPoint(x*vp.width, y*vp.height));
        if (pts.length === 1) pts.push([pts[0][0]+.1, pts[0][1]]);
        const n2 = v => v.toFixed(2);
        const path = pts.map(([x,y], i) => `${i ? 'L' : 'M'}${n2(x)} ${n2(-y)}`).join(' ');
        const c = [1,3,5].map(i => parseInt(s.c.slice(i, i+2), 16) / 255);
        pg.drawSvgPath(path, {x:0, y:0, borderColor:rgb(...c), borderWidth:WIDTH[s.t]*(s.w || 1)*vp.width,
          borderOpacity:s.t === 'marker' ? .35 : 1, borderLineCap:LineCapStyle.Round});
      }
    }
    ready = new File([await out.save()], doc.name.replace(/\.pdf$/i, '') + ' 書き込み.pdf', {type:'application/pdf'});
    btn.textContent = '共有・保存'; btn.classList.add('on');
  } catch (e) { alert('書き出せませんでした（保護されたPDFの可能性があります）\n' + e.message); btn.textContent = '書き出し'; }
  btn.disabled = false;
};
const resetExport = () => { ready = null; $('#export').textContent = '書き出し'; $('#export').classList.remove('on'); };
area.addEventListener('pointerdown', resetExport);
['#undo','#clear','#back'].forEach(s => $(s).addEventListener('click', resetExport));

// ---- オフライン準備 ----
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').then(() => navigator.serviceWorker.ready)
    .then(() => $('#status').textContent = '✓ オフラインで使えます（PDFと書き込みはこの端末内だけに保存）')
    .catch(() => $('#status').textContent = 'オフライン準備に失敗しました。Wi-Fiで開き直してください');
} else $('#status').textContent = 'この開き方ではオフライン利用できません（https で開いてください）';
showList();
