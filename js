// ==UserScript==
// @name         quiz.com answer sniffer
// @namespace    venice.qz
// @version      5.0
// @description  Captures quiz.com answer audio, auto-answers, and saves a full ordered answer sheet
// @match        https://quiz.com/*
// @match        https://*.quiz.com/*
// @run-at       document-start
// @grant        none
// @noframes
// ==/UserScript==
(() => {
'use strict';
if (window.__QZ_ON) return;
window.__QZ_ON = true;

/* ---------------- config ---------------- */
const CK = 'qz5.cfg', QK = 'qz5.quiz';
const DEF = { auto:false, wait:350, jitter:300, click:true, fill:true, drag:true, submit:false, flash:true, log:false, show:true };
const cfg = Object.assign({}, DEF, (()=>{ try { return JSON.parse(localStorage.getItem(CK)||'{}'); } catch { return {}; } })());
const saveCfg = () => { try { localStorage.setItem(CK, JSON.stringify(cfg)); } catch {} };

/* ---------------- helpers ---------------- */
const HANDLE = /^[\u2261\u22ee\u22ef\u2630\u2807\u2263\u22ee]{1,3}$/;
const NOISE  = /^(submit|check|next|continue|skip|start|play|pause|hint|share|back|done|finish|retry|try again|see results?|restart|home|menu|log ?in|sign ?up|copy|save)$/i;
const JUNK   = /^(tap|click|drag|choose|select|pick|press|swipe)\b.*\b(to|an?|the)\b|^(question|slide|part)\s*\d+|^of\s*\d+$|^\d+\s*(of|\/)\s*\d+$/i;

const sleep = ms => new Promise(r => setTimeout(r, ms));
const clean = s => (s||'').replace(/[\u2261\u22ee\u22ef\u2630\u2807\u2263]/g,' ').replace(/\s+/g,' ').trim();
const key = s => (s||'').normalize('NFD').replace(/[\u0300-\u036f]/g,'')
  .toLowerCase().replace(/[\u2018\u2019]/g,"'").replace(/[^a-z0-9' ]+/g,' ').replace(/\s+/g,' ').trim();
const toks = s => new Set(key(s).split(' ').filter(Boolean));
function jac(a,b){ const A=toks(a),B=toks(b); if(!A.size||!B.size) return 0; let i=0; for(const t of A) if(B.has(t)) i++; return i/(A.size+B.size-i); }

function norm(s){
  let t = clean(s).replace(/[\u2018\u2019]/g,"'").replace(/[\u201c\u201d]/g,'"');
  for(let i=0;i<5;i++){
    const b = t;
    t = t.replace(/^(?:the\s+)?(?:correct\s+|right\s+)?answer\s*(?:is|was|:|-)?\s*/i,'')
         .replace(/^(?:you\s+(?:said|answered|picked|chose)|it(?:'s| is)|that(?:'s| is)|so,?)\s+/i,'')
         .replace(/^["'(\[]+/,'').replace(/["')\]]+$/,'')
         .trim();
    if(t === b) break;
  }
  return t.replace(/[,.;:!\-–—]*\s*(correct|right|yes|exactly|well done|nice|good job|spot on)!?$/i,'')
          .replace(/[.?!,:;]+$/,'').trim();
}

/* ---------------- state ---------------- */
let panel=null, out=null, quizOut=null, logEl=null, dot=null, chip=null;
let entries=[], cur=null, slideN=0, busy=false, hidden=false, rafId=0, actT=0, flushT=0, emptyT=0, pT=0;
const queue = new Set();

function loadQuiz(){
  try { const r = localStorage.getItem(QK); if(r) entries = JSON.parse(r) || []; } catch {}
  if(!Array.isArray(entries) || !entries.length) entries = [{key:'#0', idx:0, q:'', answers:[], acted:''}];
  cur = entries[entries.length-1];
  slideN = cur.idx || 0;
}
function persist(){
  if(pT) return;
  pT = setTimeout(()=>{ pT=0; try { localStorage.setItem(QK, JSON.stringify(entries.slice(-200))); } catch {} }, 400);
}

const say = m => { if(logEl) logEl.textContent = m; };
function dbg(m){ say(m); if(cfg.log) console.log('%c[qz]','color:#0f8',m); }

/* ---------------- dom probing ---------------- */
function visible(el){
  if(!el || !el.isConnected) return false;
  if(el.closest('#qzp,#qzchip')) return false;
  const r = el.getBoundingClientRect();
  return r.width > 4 && r.height > 4;
}
const rowText = el => clean(el.innerText || el.textContent || '');

function byPos(list){
  return list.slice().sort((a,b)=>{
    const ra=a.getBoundingClientRect(), rb=b.getBoundingClientRect();
    const dy = Math.round(ra.top/8) - Math.round(rb.top/8);
    return dy || (ra.left - rb.left);
  });
}
function prune(list){
  return list.filter(el => !list.some(o => o!==el && el.contains(o) && rowText(o).length >= rowText(el).length*0.6));
}

function rows(){
  const found = [];
  const push = el => { if(el && !found.includes(el)) found.push(el); };

  const handles = [...document.querySelectorAll('span,div,i,b,em,strong')]
    .filter(e => visible(e) && e.children.length===0 && HANDLE.test((e.textContent||'').trim()));
  for(const h of handles){
    let p = h.parentElement, hops = 0;
    while(p && hops++ < 4 && rowText(p).length < 3) p = p.parentElement;
    if(p && visible(p)) push(p);
  }
  if(found.length >= 2) return byPos(prune(found)).slice(0,14);

  for(const el of document.querySelectorAll('[data-testid*="answer" i],[data-testid*="option" i],[class*="answer" i],[class*="option" i],[class*="choice" i],[class*="tile" i],[class*="chip" i],[draggable="true"]')){
    if(!visible(el)) continue;
    const t = rowText(el);
    if(!t || t.length > 160 || NOISE.test(t)) continue;
    push(el);
  }
  if(found.length) return byPos(prune(found)).slice(0,14);

  const btns = [...document.querySelectorAll('button,[role="button"]')].filter(el=>{
    if(!visible(el)) return false;
    const t = rowText(el);
    return t.length >= 1 && t.length <= 160 && !NOISE.test(t);
  });
  return byPos(prune(btns)).slice(0,14);
}

function findRow(text){
  const t = key(text);
  if(!t) return null;
  let best = null, score = 0;
  for(const el of rows()){
    const k = key(rowText(el));
    if(!k) continue;
    let s = 0;
    if(k === t) s = 100;
    else if(k.includes(t) || t.includes(k)) s = 82 - Math.min(22, Math.abs(k.length - t.length));
    else s = jac(k, t) * 70;
    if(s > score){ score = s; best = el; }
  }
  return score >= 50 ? { el:best, score } : null;
}
function resolveAll(ans){
  const out = [];
  for(const a of ans){ const h = findRow(a); if(!h) return null; out.push(h.el); }
  return out;
}

const QSEL = '[data-testid*="question" i],[class*="question" i],[class*="prompt" i],h1,h2,h3,[role="heading"]';
function qText(){
  const list = [...document.querySelectorAll(QSEL)].filter(e=>{
    if(!visible(e) || e.closest('button')) return false;
    const t = clean(e.innerText);
    return t.length > 3 && t.length < 400 && !NOISE.test(t);
  });
  if(!list.length) return '';
  return clean(list[0].innerText).replace(/^(question|slide|part)\s*\d+\s*(of|\/)?\s*\d*\s*[:.\-–]?\s*/i,'');
}

function inputEl(){
  return [...document.querySelectorAll('input[type="text"],input:not([type]),textarea,[contenteditable="true"]')]
    .filter(e=>visible(e) && !e.readOnly && !e.disabled)[0] || null;
}
function actionButton(re){
  return [...document.querySelectorAll('button,[role="button"]')]
    .filter(e=>visible(e) && re.test(clean(e.innerText)))[0] || null;
}

/* ---------------- input synthesis ---------------- */
function clickThrough(el){
  const r = el.getBoundingClientRect();
  const x = r.left + r.width/2, y = r.top + r.height/2;
  const base = { bubbles:true, cancelable:true, composed:true, clientX:x, clientY:y, button:0, buttons:0, pointerId:1, pointerType:'mouse', isPrimary:true };
  try { el.scrollIntoView({ block:'center', behavior:'instant' }); } catch {}
  el.dispatchEvent(new PointerEvent('pointerdown', { ...base, buttons:1 }));
  el.dispatchEvent(new MouseEvent('mousedown', { ...base, buttons:1 }));
  el.dispatchEvent(new PointerEvent('pointerup', base));
  el.dispatchEvent(new MouseEvent('mouseup', base));
  el.dispatchEvent(new MouseEvent('click', base));
  try { el.click(); } catch {}
}

function flash(el){
  if(!cfg.flash || !el) return;
  const prev = el.style.boxShadow;
  el.style.boxShadow = '0 0 0 3px #00ff88, 0 0 18px #00ff88';
  setTimeout(()=>{ if(el.isConnected) el.style.boxShadow = prev; }, 1400);
}

function fill(el, text){
  const d = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value');
  if(d && d.set) d.set.call(el, text); else el.textContent = text;
  el.dispatchEvent(new Event('input', { bubbles:true }));
  el.dispatchEvent(new Event('change', { bubbles:true }));
}

function handleOf(el){
  return [...el.querySelectorAll('span,div,i,b,em,strong')].find(c => HANDLE.test((c.textContent||'').trim())) || el;
}
async function dragTo(src, dst){
  const h = handleOf(src);
  const a = h.getBoundingClientRect(), b = dst.getBoundingClientRect();
  const x0 = a.left + a.width/2, y0 = a.top + a.height/2;
  const x1 = b.left + b.width/2, y1 = b.top + b.height/2;
  const ev = (type,x,y,btn) => h.dispatchEvent(new PointerEvent(type, {
    bubbles:true, cancelable:true, composed:true, pointerId:1, pointerType:'mouse',
    isPrimary:true, button:0, buttons:btn, clientX:x, clientY:y
  }));
  ev('pointerdown', x0, y0, 1);
  await sleep(30);
  for(let s=1;s<=12;s++){ ev('pointermove', x0+(x1-x0)*s/12, y0+(y1-y0)*s/12, 1); await sleep(20); }
  ev('pointerup', x1, y1, 0);
  await sleep(160);
}

/* ---------------- slide model ---------------- */
function newSlide(k, q){
  slideN++;
  cur = { key:k, idx:slideN, q:q||'', answers:[], acted:'' };
  entries.push(cur);
  persist();
  render();
  dbg('new slide ' + slideN);
}
function adopt(k, q){
  if(cur && cur.key[0] === '#'){
    cur.key = k; cur.q = q || cur.q;
    persist(); render();
  }
}
function checkSlide(){
  const q = qText(), k = key(q);
  if(k){
    clearTimeout(emptyT); emptyT = 0;
    if(cur && k === cur.key){ cur.q = q; return; }
    if(cur && cur.key && cur.key[0] === '#'){ adopt(k, q); return; }
    newSlide(k, q);
  } else if(cur && cur.key && cur.key[0] !== '#'){
    if(emptyT) return;
    emptyT = setTimeout(()=>{ emptyT = 0; newSlide('#' + (slideN+1), ''); }, 700);
  }
}

/* ---------------- capture ---------------- */
function feed(raw){
  if(typeof raw !== 'string') return;
  const t = raw.trim();
  if(t.length < 2 || t.length > 400) return;
  if(/^(https?:|data:|blob:)/i.test(t)) return;
  queue.add(t);
  if(flushT) return;
  flushT = setTimeout(()=>{
    flushT = 0;
    const items = [...queue]; queue.clear();
    for(const s of items) decide(s);
  }, 170);
}

function decide(raw){
  checkSlide();
  let t = raw;
  const q = qText(), qk = key(q);

  // "What is X? Paris" -> take the tail
  const qi = t.indexOf('?');
  if(qi > -1 && qi < t.length - 2){
    const head = t.slice(0, qi + 1), tail = t.slice(qi + 1);
    const hk = key(head);
    if(qk && (hk.includes(qk) || qk.includes(hk))) t = tail;
  }

  const n = norm(t);
  const k = key(n);
  if(!k) return;
  if(JUNK.test(k)) return;
  if(qk && k.length > 2 && (k === qk || k.includes(qk) || qk.includes(k))) return;

  if(!cur) newSlide('#' + (slideN+1), q);
  if(cur.answers.some(a => a.key === k || a.key.includes(k) || k.includes(a.key))) return;

  cur.answers.push({ text:n, key:k, at:Date.now() });
  persist();
  render();
  if(cfg.auto) actSoon();
}

const TTS = /tts|speech|synth|voice|audio|readaloud|read-aloud/i;
function fromUrl(u){
  if(!u) return;
  let url; try { url = new URL(u, location.href); } catch { return; }
  if(!TTS.test(url.pathname + url.search)) return;
  const p = url.searchParams;
  const t = p.get('text') || p.get('t') || p.get('q') || p.get('sentence') || p.get('say');
  if(t) feed(t);
}

const KHINT = /answer|correct|option|choice|text|label|title|question|prompt|word|solution|sentence|say|speech|tts|transcript/i;
function scanJson(node, d){
  if(!node || d > 6) return;
  if(Array.isArray(node)){ for(const v of node) scanJson(v, d+1); return; }
  if(typeof node !== 'object') return;
  for(const [k,v] of Object.entries(node)){
    if(typeof v === 'string'){ if(KHINT.test(k)) feed(v); }
    else scanJson(v, d+1);
  }
}
function scanBody(body){
  if(!body) return;
  try {
    if(typeof body === 'string' && /^[[{]/.test(body.trim())) scanJson(JSON.parse(body), 0);
    else if(body instanceof URLSearchParams){ for(const [,v] of body) feed(v); }
  } catch {}
}

/* ---------------- network hooks ---------------- */
const of = window.fetch;
window.fetch = function(a, init){
  try {
    fromUrl(typeof a === 'string' ? a : a && a.url);
    scanBody(init && init.body);
  } catch {}
  const p = of.apply(this, arguments);
  try {
    p.then(res => {
      const ct = (res.headers.get('content-type') || '');
      if(/json/i.test(ct)){
        res.clone().json().then(j => scanJson(j, 0)).catch(()=>{});
      }
    }).catch(()=>{});
  } catch {}
  return p;
};

const oo = XMLHttpRequest.prototype.open, os = XMLHttpRequest.prototype.send;
XMLHttpRequest.prototype.open = function(m, u, ...r){
  try { this.__qzu = u; fromUrl(u); } catch {}
  return oo.call(this, m, u, ...r);
};
XMLHttpRequest.prototype.send = function(body){
  try { scanBody(body); } catch {}
  try {
    this.addEventListener('load', () => {
      const ct = (this.getResponseHeader && this.getResponseHeader('content-type')) || '';
      if(/json/i.test(ct) && typeof this.responseText === 'string'){
        try { scanJson(JSON.parse(this.responseText), 0); } catch {}
      }
    });
  } catch {}
  return os.apply(this, arguments);
};

const OWS = window.WebSocket;
if(OWS){
  const W = function(...a){
    const ws = new OWS(...a);
    ws.addEventListener('message', ev => {
      try { scanJson(JSON.parse(ev.data), 0); } catch { feed(String(ev.data)); }
    });
    return ws;
  };
  W.prototype = OWS.prototype;
  Object.assign(W, { CONNECTING:0, OPEN:1, CLOSING:2, CLOSED:3 });
  window.WebSocket = W;
}

if(window.speechSynthesis){
  const sp = speechSynthesis.speak.bind(speechSynthesis);
  speechSynthesis.speak = u => { try { feed(u.text); } catch {} return sp(u); };
}

/* ---------------- acting ---------------- */
function actSoon(){
  if(actT) return;
  actT = setTimeout(()=>{ actT = 0; act(false).catch(()=>{}); }, 220);
}

async function act(force){
  if(busy || !cur) return;
  if(!cfg.auto && !force) return;
  const e = cur;
  const ans = e.answers.map(a => a.text).filter(Boolean);
  if(!ans.length) return;
  const stamp = ans.join('\u0001');
  if(e.acted === stamp) return;

  const rs = rows();
  const multi = ans.length > 1;
  if(multi && rs.length < ans.length) return;
  const targets = multi ? resolveAll(ans) : (findRow(ans[0]) ? [findRow(ans[0]).el] : null);
  const inp = inputEl();
  if(!targets && !inp) return;
  if(multi && !targets) return;

  busy = true;
  e.acted = stamp;
  if(dot) dot.style.background = '#ffd166';
  dbg('armed');

  await sleep(cfg.wait + Math.random() * cfg.jitter);
  if(e !== cur){ busy = false; return; }

  try {
    const ordered = rs.length === ans.length;
    if(multi && cfg.drag && ordered && handleOf(rs[0]) !== rs[0]){
      dbg('reordering');
      for(let i=0;i<ans.length;i++){
        const live = rows();
        const from = live.findIndex(el => key(rowText(el)) === key(ans[i]));
        if(from < 0 || from === i) continue;
        await dragTo(live[from], live[i]);
      }
      dbg('reordered');
    } else if(targets && cfg.click){
      for(const el of targets){ flash(el); clickThrough(el); await sleep(180); }
      dbg('clicked ' + targets.length);
    } else if(inp && cfg.fill){
      fill(inp, ans[0]);
      const b = actionButton(/^(try|check|submit|enter|go)$/i);
      if(b) clickThrough(b);
      dbg('filled');
    }
    if(cfg.submit){
      await sleep(200);
      const s = actionButton(/^(submit|check|next|continue)$/i);
      if(s){ clickThrough(s); dbg('submitted'); }
    }
    if(dot) dot.style.background = '#00ff88';
  } finally {
    busy = false;
    setTimeout(()=>{ if(!busy && dot) dot.style.background = '#333'; }, 1200);
  }
}

/* ---------------- save ---------------- */
function copy(text){
  try { navigator.clipboard.writeText(text); } catch {}
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
  document.body.appendChild(ta);
  ta.select();
  try { document.execCommand('copy'); } catch {}
  ta.remove();
}
function download(name, text, type){
  const url = URL.createObjectURL(new Blob([text], { type: type || 'text/plain' }));
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(()=>URL.revokeObjectURL(url), 4000);
}

function sheet(){
  const list = entries.filter(e => e.answers.length).sort((a,b)=>a.idx-b.idx);
  const lines = [`# quiz.com answers — ${new Date().toLocaleString()}`, `# ${list.length} slide(s)`, ''];
  list.forEach((e,i)=>{
    lines.push(`Q${i+1}: ${e.q || '(no question text)'}`);
    for(const a of e.answers) lines.push(`   -> ${a.text}`);
    lines.push('');
  });
  return { list, text: lines.join('\n') };
}

function saveQuiz(){
  const { list, text } = sheet();
  if(!list.length){ dbg('nothing to save'); return; }
  const stamp = new Date().toISOString().replace(/[:.]/g,'-');
  copy(text);
  download(`quiz-answers-${stamp}.txt`, text);
  download(`quiz-answers-${stamp}.json`,
    JSON.stringify(list.map((e,i)=>({ n:i+1, question:e.q, answers:e.answers.map(a=>a.text) })), null, 2),
    'application/json');
  if(quizOut) quizOut.textContent = text;
  dbg(`saved ${list.length} slides`);
}

/* ---------------- render ---------------- */
function render(){
  if(out){
    const a = cur ? cur.answers.map(x=>x.text) : [];
    out.textContent = a.length ? (a.length === 1 ? a[0] : a.map((t,i)=>(i+1)+'. '+t).join('\n')) : '…';
  }
  if(quizOut){
    const n = entries.filter(e=>e.answers.length).length;
    quizOut.textContent = n ? `saved slides: ${n}\n(last ${n} kept across reloads)` : 'no answers recorded yet';
  }
}

/* ---------------- ui ---------------- */
const CSS = `
#qzp{position:fixed;top:12px;left:12px;z-index:2147483647;width:330px;background:#0c0d0f;
border:1px solid #1e2226;border-radius:11px;color:#e7fff1;overflow:hidden;box-sizing:border-box;
font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;box-shadow:0 10px 34px rgba(0,0,0,.7)}
#qzp .h{display:flex;align-items:center;gap:7px;padding:9px 11px;background:#121417;cursor:move;border-bottom:1px solid #1e2226}
#qzp .dot{width:7px;height:7px;border-radius:50%;background:#333;flex:0 0 auto;transition:background .2s}
#qzp .ttl{font-size:10px;letter-spacing:1.1px;color:#00ff88;font-weight:700;flex:1}
#qzp .tb{background:none;border:1px solid #23282d;color:#8b9aa4;border-radius:5px;padding:1px 7px;font:10px ui-monospace,monospace;cursor:pointer}
#qzp .tb:hover{color:#e7fff1;border-color:#3a4248}
#qzp .tb.on{color:#0c0d0f;background:#00ff88;border-color:#00ff88}
#qzp .p{padding:10px 11px}
#qzp .ans{font-size:14px;font-weight:700;color:#00ff88;white-space:pre-line;word-break:break-word;max-height:170px;overflow:auto;user-select:text;min-height:20px}
#qzp .log{color:#5d6f63;font-size:10px;margin-top:5px;min-height:14px;word-break:break-word}
#qzp .sheet{color:#9fd6b7;font-size:10px;white-space:pre-wrap;word-break:break-word;max-height:210px;overflow:auto;background:#0a0b0d;border:1px solid #1a1e22;border-radius:6px;padding:6px;margin-top:6px}
#qzp .r{display:flex;gap:6px;margin-top:8px}
#qzp button.b{flex:1;background:#16191c;border:1px solid #23282d;color:#c9d6cd;border-radius:6px;padding:5px 6px;font:11px ui-monospace,monospace;cursor:pointer}
#qzp button.b:hover{background:#1d2125}
#qzp button.b.on{background:#00ff88;color:#0c0d0f;border-color:#00ff88;font-weight:700}
#qzp button.b.save{background:#1a2e22;border-color:#2c4a37;color:#8fe3b0}
#qzp input{width:100%;background:#16191c;border:1px solid #23282d;color:#e7fff1;border-radius:6px;padding:4px 6px;font:11px ui-monospace,monospace;text-align:center;box-sizing:border-box}
#qzp label{display:block;color:#7d8f85;font-size:10px;margin:7px 0 2px;letter-spacing:.4px}
#qzchip{position:fixed;top:12px;left:12px;z-index:2147483647;display:none;background:#0c0d0f;color:#00ff88;border:1px solid #1e2226;border-radius:8px;padding:5px 9px;font:11px ui-monospace,monospace;cursor:pointer}
`;

function build(){
  const st = document.createElement('style');
  st.textContent = CSS;
  document.head.appendChild(st);

  chip = document.createElement('div');
  chip.id = 'qzchip';
  chip.textContent = 'q';
  chip.onclick = toggle;
  document.body.appendChild(chip);

  panel = document.createElement('div');
  panel.id = 'qzp';
  panel.innerHTML = `
<div class="h"><span class="dot"></span><span class="ttl">QZ SNIFFER</span>
<button class="tb on" id="tA">answers</button><button class="tb" id="tQ">quiz</button><button class="tb" id="tS">set</button><button class="tb" id="tH">q</button></div>
<div class="p" id="pA">
  <div class="ans" id="qzo">waiting…</div>
  <div class="log" id="qzl"></div>
  <div class="r"><button class="b" id="qza"></button><button class="b" id="qzg">go</button><button class="b" id="qzc">copy</button></div>
</div>
<div class="p" id="pQ" style="display:none">
  <div class="sheet" id="qzq">no answers recorded yet</div>
  <div class="r"><button class="b save" id="qzs">save quiz</button><button class="b" id="qzc2">copy all</button></div>
  <div class="r"><button class="b" id="qzd">download</button><button class="b" id="qzx">clear quiz</button></div>
</div>
<div class="p" id="pS" style="display:none">
  <div class="r"><button class="b" id="qzclick"></button><button class="b" id="qzfill"></button><button class="b" id="qzdrag"></button></div>
  <div class="r"><button class="b" id="qzsub"></button><button class="b" id="qzflash"></button></div>
  <label>wait floor (ms)</label><input id="qzw" type="number" min="0" step="50">
  <label>jitter (ms)</label><input id="qzj" type="number" min="0" step="50">
  <div class="r"><button class="b" id="qzreset">reset</button><button class="b" id="qzdump">debug dump</button></div>
</div>`;
  document.body.appendChild(panel);

  out = panel.querySelector('#qzo');
  quizOut = panel.querySelector('#qzq');
  logEl = panel.querySelector('#qzl');
  dot = panel.querySelector('.dot');

  const tabs = { a: panel.querySelector('#pA'), q: panel.querySelector('#pQ'), s: panel.querySelector('#pS') };
  const tab = w => {
    for(const [k,el] of Object.entries(tabs)) el.style.display = k === w ? 'block' : 'none';
    panel.querySelector('#tA').classList.toggle('on', w === 'a');
    panel.querySelector('#tQ').classList.toggle('on', w === 'q');
    panel.querySelector('#tS').classList.toggle('on', w === 's');
  };
  panel.querySelector('#tA').onclick = () => tab('a');
  panel.querySelector('#tQ').onclick = () => tab('q');
  panel.querySelector('#tS').onclick = () => tab('s');
  panel.querySelector('#tH').onclick = toggle;

  const sync = () => {
    const ab = panel.querySelector('#qza');
    ab.textContent = cfg.auto ? 'auto: ON' : 'auto: OFF';
    ab.classList.toggle('on', cfg.auto);
    for(const [id, k] of [['#qzclick','click'],['#qzfill','fill'],['#qzdrag','drag'],['#qzsub','submit'],['#qzflash','flash']]){
      const b = panel.querySelector(id);
      b.textContent = k + ': ' + (cfg[k] ? 'ON' : 'OFF');
      b.classList.toggle('on', cfg[k]);
    }
    panel.querySelector('#qzw').value = cfg.wait;
    panel.querySelector('#qzj').value = cfg.jitter;
  };
  window.__QZsync = sync;

  const tog = k => () => { cfg[k] = !cfg[k]; saveCfg(); sync(); if(k === 'auto') actSoon(); };
  panel.querySelector('#qza').onclick = tog('auto');
  panel.querySelector('#qzclick').onclick = tog('click');
  panel.querySelector('#qzfill').onclick = tog('fill');
  panel.querySelector('#qzdrag').onclick = tog('drag');
  panel.querySelector('#qzsub').onclick = tog('submit');
  panel.querySelector('#qzflash').onclick = tog('flash');
  panel.querySelector('#qzw').oninput = e => { cfg.wait = Math.max(0, +e.target.value || 0); saveCfg(); };
  panel.querySelector('#qzj').oninput = e => { cfg.jitter = Math.max(0, +e.target.value || 0); saveCfg(); };
  panel.querySelector('#qzreset').onclick = () => { Object.assign(cfg, DEF); saveCfg(); sync(); };
  panel.querySelector('#qzg').onclick = () => act(true);
  panel.querySelector('#qzc').onclick = () => { copy(out.textContent.trim()); dbg('copied'); };
  panel.querySelector('#qzc2').onclick = () => { copy(sheet().text); dbg('copied all'); };
  panel.querySelector('#qzs').onclick = saveQuiz;
  panel.querySelector('#qzd').onclick = () => {
    const { text } = sheet();
    download(`quiz-answers-${Date.now()}.txt`, text);
  };
  panel.querySelector('#qzx').onclick = () => {
    entries = [{ key:'#0', idx:0, q:'', answers:[], acted:'' }];
    cur = entries[0]; slideN = 0;
    persist(); render(); dbg('quiz cleared');
  };
  panel.querySelector('#qzdump').onclick = () => {
    copy(JSON.stringify({
      q: qText(),
      rows: rows().map(e => ({ tag:e.tagName, cls:String(e.className).slice(0,100), text:rowText(e).slice(0,80) })),
      cur, cfg, entries: entries.length
    }, null, 2));
    dbg('debug copied');
  };

  sync();
  render();

  let drag = false, sx = 0, sy = 0;
  panel.querySelector('.h').addEventListener('mousedown', e => {
    if(e.target.tagName === 'BUTTON') return;
    drag = true;
    sx = e.clientX - panel.offsetLeft;
    sy = e.clientY - panel.offsetTop;
  });
  addEventListener('mousemove', e => {
    if(!drag) return;
    panel.style.left = (e.clientX - sx) + 'px';
    panel.style.top = (e.clientY - sy) + 'px';
  });
  addEventListener('mouseup', () => { drag = false; });
}

function toggle(){
  hidden = !hidden;
  panel.style.display = hidden ? 'none' : 'block';
  chip.style.display = hidden ? 'block' : 'none';
  cfg.show = !hidden;
  saveCfg();
}

addEventListener('keydown', e => {
  if(!e.target || /INPUT|TEXTAREA/.test(e.target.tagName) || e.target.isContentEditable) return;
  if(e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if(k === 'q') toggle();
  else if(k === 's') saveQuiz();
  else if(k === 'a'){ cfg.auto = !cfg.auto; saveCfg(); window.__QZsync && window.__QZsync(); }
  else if(k === 'g') act(true);
});

/* ---------------- boot ---------------- */
loadQuiz();

const obs = new MutationObserver(() => {
  if(rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    try { checkSlide(); if(cfg.auto) actSoon(); } catch {}
  });
});

const boot = () => {
  if(!document.body){ setTimeout(boot, 80); return; }
  build();
  obs.observe(document.documentElement, { childList:true, subtree:true, attributes:true, attributeFilter:['class','style','disabled','hidden'] });
  checkSlide();
  if(!cfg.show) toggle();
};

boot();

window.__QZ = { rows, findRow, qText, entries: () => entries, decide, feed, act, saveQuiz, state: () => ({ ...cfg }) };
console.log('%c[qz] v5 armed', 'color:#00ff88');
})();
