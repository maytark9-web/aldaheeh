// الدحيح — API on Cloudflare Pages Functions.
// Public:   GET  /api/content
// Student:  POST /api/student/sync      (phone + auth hash in body)
//           GET  /api/student/record    (x-phone, x-auth)
// Admin:    PUT  /api/content           (x-daheeh-key)
//           GET  /api/admin/students    (x-daheeh-key)
//           GET  /api/admin/student?phone=
//           POST /api/admin/attendance  {phone, sessionId, status}
//           GET  /api/admin/attendance?sessionId=

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,PUT,POST,DELETE,HEAD,OPTIONS',
  'access-control-allow-headers': 'content-type,x-daheeh-key,x-phone,x-auth',
  'access-control-max-age': '86400'
};
const EMPTY = { v: 1, updated: null, grades: {} };

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
  });
}
function same(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
/* أرقام الموبايل: بنقبل كل الأشكال ونخزّنها بشكل واحد 01XXXXXXXXX */
function normPhone(v) {
  let s = String(v == null ? '' : v);
  s = s.replace(/[\u0660-\u0669]/g, d => String(d.charCodeAt(0) - 0x0660))
       .replace(/[\u06F0-\u06F9]/g, d => String(d.charCodeAt(0) - 0x06F0))
       .replace(/[^0-9]/g, '');
  if (s.startsWith('0020')) s = s.slice(4);
  else if (s.startsWith('20') && s.length >= 12) s = s.slice(2);
  if (s.length === 10 && s.startsWith('1')) s = '0' + s;
  if (s.length === 11 && s.startsWith('01')) return s;
  return s;
}
const isPhone = p => /^01[0-9]{9}$/.test(normPhone(p));
const isAuth = a => typeof a === 'string' && a.length >= 16 && a.length <= 200;

/* دمج تقدم الطالب: اتحاد الدروس، وأحدث نتيجة لكل اختبار */
function mergeProgress(a, b) {
  a = a || {}; b = b || {};
  const out = { done: {}, scores: {}, exams: {}, notes: {} };
  for (const k of ['done', 'scores', 'exams', 'notes']) {
    const A = a[k] || {}, B = b[k] || {};
    const keys = new Set([...Object.keys(A), ...Object.keys(B)]);
    for (const key of keys) {
      const va = A[key], vb = B[key];
      if (va === undefined) { out[k][key] = vb; continue; }
      if (vb === undefined) { out[k][key] = va; continue; }
      if (k === 'done') { out[k][key] = 1; continue; }
      if (k === 'notes') { out[k][key] = String(vb).length >= String(va).length ? vb : va; continue; }
      const ta = (va && va.at) || 0, tb = (vb && vb.at) || 0;
      out[k][key] = tb >= ta ? vb : va;
    }
  }
  return out;
}

function marksOf(rec, content) {
  // إجمالي الدرجات لكل مادة وللكل، من امتحانات المنهج المنشورة
  const exams = Array.isArray(content.exams) ? content.exams : [];
  const byId = {};
  exams.forEach(e => { byId[e.id] = e; });
  const perSubject = {};
  let earned = 0, max = 0, taken = 0;
  const rows = [];
  const done = (rec.progress && rec.progress.exams) || {};
  Object.keys(done).forEach(id => {
    const e = byId[id];
    if (!e) return;
    const v = done[id] || {};
    const em = Number(v.earned != null ? v.earned : 0);
    const mx = Number(v.max != null ? v.max : (e.max || (e.qs || []).length || 0));
    earned += em; max += mx; taken++;
    const s = e.s || '—';
    perSubject[s] = perSubject[s] || { earned: 0, max: 0, taken: 0 };
    perSubject[s].earned += em; perSubject[s].max += mx; perSubject[s].taken++;
    rows.push({ id, t: e.t, s, earned: em, max: mx, at: v.at || 0 });
  });
  rows.sort((a, b) => (b.at || 0) - (a.at || 0));
  return { earned, max, taken, perSubject, rows };
}


/* ---------- فيديوهات مرفوعة (شرائح في KV) ---------- */
const CHUNK = 5 * 1024 * 1024;        // 5 ميجا للشريحة
const MAX_VIDEO = 120 * 1024 * 1024;  // سقف الفيديو الواحد
const MAX_TOTAL = 900 * 1024 * 1024;  // سقف التخزين كله

function mediaId() {
  const a = new Uint8Array(9);
  crypto.getRandomValues(a);
  return 'v' + Array.from(a).map(x => x.toString(36).padStart(2, '0')).join('');
}

async function mediaUsed(env) {
  let used = 0;
  const out = [];
  try {
    const res = await env.KV.list({ prefix: 'media:' });
    for (const k of (res.keys || [])) {
      if (!k.name.endsWith(':meta')) continue;
      const m = await env.KV.get(k.name, 'json');
      if (!m) continue;
      used += Number(m.size) || 0;
      out.push({ id: m.id, name: m.name, size: m.size, at: m.at, thumb: !!m.thumb, type: m.type, kind: m.kind || 'video' });
    }
  } catch (e) {}
  out.sort((a, b) => (b.at || 0) - (a.at || 0));
  return { used, list: out };
}

function mediaBody(env, id, meta, start, end) {
  const cs = Number(meta.chunkSize) || CHUNK;
  let pos = start;
  return new ReadableStream({
    async pull(ctrl) {
      if (pos > end) { ctrl.close(); return; }
      const ci = Math.floor(pos / cs);
      let buf;
      try { buf = await env.KV.get('media:' + id + ':c' + ci, 'arrayBuffer'); } catch (e) { ctrl.error(e); return; }
      if (!buf) { ctrl.error(new Error('chunk ' + ci + ' missing')); return; }
      const a = pos - ci * cs;
      const b = Math.min(buf.byteLength, end - ci * cs + 1);
      if (b <= a) { ctrl.error(new Error('bad chunk bounds')); return; }
      ctrl.enqueue(new Uint8Array(buf).slice(a, b));
      pos = ci * cs + b;
    }
  });
}

function mediaHeaders(meta, extra) {
  return Object.assign({
    ...CORS,
    'content-type': meta.type || 'video/mp4',
    'accept-ranges': 'bytes',
    'cache-control': 'public, max-age=31536000, immutable'
  }, extra);
}


/* هل الرابط ملف فيديو مباشر؟ وبنرفض المنصات اللي بتمنع التحميل */
const NOT_DIRECT = [
  ['youtube', /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i],
  ['tiktok', /(^|\.)tiktok\.com$/i],
  ['instagram', /(^|\.)instagram\.com$/i],
  ['facebook', /(^|\.)(facebook\.com|fb\.watch)$/i],
  ['twitter', /(^|\.)(twitter\.com|x\.com)$/i],
  ['vimeo', /(^|\.)vimeo\.com$/i],
  ['telegram', /(^|\.)(t\.me|telegram\.me)$/i]
];
function hostBlocked(h) {
  for (const [name, re] of NOT_DIRECT) if (re.test(h)) return name;
  return '';
}
function privateHost(h) {
  if (/^(localhost|127\.|0\.|10\.|169\.254\.|192\.168\.)/.test(h)) return true;
  const m = /^172\.(\d+)\./.exec(h);
  if (m && +m[1] >= 16 && +m[1] <= 31) return true;
  if (h.endsWith('.local') || h.endsWith('.internal')) return true;
  return false;
}


/* ---------- تقارير الأعطال: ملخّص قصير، مش سيل ---------- */
const REPORT_KEY = 'reports';
const REPORT_MAX = 120;

async function readReports(env) {
  try { return (await env.KV.get(REPORT_KEY, 'json')) || []; } catch (e) { return []; }
}
function digestOf(list) {
  const map = {};
  list.forEach(r => {
    const k = [r.kind || '?', r.page || '?', String(r.msg || '').slice(0, 120)].join(' | ');
    map[k] = map[k] || { kind: r.kind, page: r.page, msg: String(r.msg || '').slice(0, 160), count: 0, first: r.at, last: r.at };
    map[k].count++;
    if (r.at > map[k].last) map[k].last = r.at;
    if (r.at < map[k].first) map[k].first = r.at;
  });
  return Object.values(map).sort((a, b) => (b.last || 0) - (a.last || 0));
}

/* ---------- استيراد امتحان من صورة أو PDF (Workers AI) ---------- */
const Q_SCHEMA_PROMPT = 'حوّل محتوى الامتحان إلى JSON بالشكل ده بالظبط: {"questions":[{"q":"نص السؤال","type":"mcq|tf|short","o":["اختيار 1","اختيار 2"],"a":0,"max":2}]} — type= mcq للاختيار من متعدد، tf لصح/خطأ (o=["صح","خطأ"]، a=0 أو 1)، short للسؤال المقالي (o=[] و a=""). max = درجة السؤال لو مكتوبة، وإلا 1. اكتب النص عربي زي ما هو. مفيش أي كلام برّه الـ JSON.';
function parseJSONLoose(txt) {
  if (!txt) return null;
  const m = /\[[\s\S]*\]|\{[\s\S]*\}/.exec(String(txt));
  if (!m) return null;
  const raw = m[0];
  try {
    const v = JSON.parse(raw);
    if (Array.isArray(v)) return { questions: v };
    return v;
  } catch (e) { return null; }
}
function cleanQuestions(list) {
  const out = [];
  (Array.isArray(list) ? list : []).forEach(q => {
    if (!q || !q.q) return;
    let type = String(q.type || '').toLowerCase();
    let o = Array.isArray(q.o) ? q.o.map(x => String(x)).filter(x => x.trim()) : [];
    let a = q.a;
    o = o.map(x => String(x).replace(/^\s*(?:[أ-يa-zA-Z]\s*[)\-.]\s*)/, '').trim()).filter(x => x.length);
    if (type === 'tf' || (o.length === 2 && /^(صح|خطأ|true|false)$/i.test(o.join('')))) {
      type = 'tf'; o = ['صح', 'خطأ'];
      if (typeof a === 'number' || /^[01]$/.test(String(a))) a = Number(a) === 0 ? 0 : 1;
      else a = /true|صح|yes|نعم/i.test(String(a)) ? 0 : 1;
    } else if (type === 'short' || !o.length) {
      type = 'short'; o = []; a = '';
    } else {
      type = 'mcq';
      const n = Number(a);
      a = (!isNaN(n) && n >= 0 && n < o.length) ? n : 0;
    }
    const max = Math.max(1, Math.min(100, Number(q.max) || 1));
    out.push({ q: String(q.q).slice(0, 1000), type, o, a, max });
  });
  return out;
}


/* ---------- أرقام محظورة وحساب تجربة ---------- */
async function blockedList(env) {
  try { return (await env.KV.get('blocked', 'json')) || []; } catch (e) { return []; }
}
async function isBlocked(env, phone) {
  const l = await blockedList(env);
  return l.some(x => x.phone === phone);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const givenKey = request.headers.get('x-daheeh-key') || '';
    const admin = same(givenKey, env.ADMIN_KEY || '\u0000');

    /* ---------- المحتوى ---------- */
    if (url.pathname === '/api/content') {
      if (request.method === 'GET') {
        let raw = null;
        try { raw = await env.KV.get('content'); } catch (e) { return json({ error: 'storage' }, 500); }
        return new Response(raw || JSON.stringify(EMPTY), {
          headers: { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }
        });
      }
      if (request.method === 'PUT') {
        if (!admin) return json({ error: 'unauthorized' }, 401);
        const body = await request.text();
        if (body.length > 4000000) return json({ error: 'too large' }, 413);
        let data;
        try { data = JSON.parse(body); } catch (e) { return json({ error: 'bad json' }, 400); }
        if (!data || typeof data !== 'object' || !data.grades) return json({ error: 'bad shape' }, 400);
        data.v = 1; data.updated = new Date().toISOString();
        try { await env.KV.put('content', JSON.stringify(data)); } catch (e) { return json({ error: 'storage' }, 500); }
        return json({ ok: true, updated: data.updated });
      }
      return json({ error: 'method' }, 405);
    }

    /* ---------- سجل الطالب ---------- */
    if (url.pathname === '/api/student/sync' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const phone = normPhone(body.phone);
      const auth = String(body.auth || '');
      if (!isPhone(phone)) return json({ error: 'bad phone' }, 400);
      if (!isAuth(auth)) return json({ error: 'bad auth' }, 400);

      if (await isBlocked(env, phone)) return json({ error: 'blocked' }, 403);
      const key = 'student:' + phone;
      let rec = null;
      try { rec = await env.KV.get(key, 'json'); } catch (e) { return json({ error: 'storage' }, 500); }
      if (rec && rec.auth && !same(rec.auth, auth)) return json({ error: 'unauthorized' }, 401);
      const now = new Date().toISOString();
      const incoming = body.progress || {};
      if (!rec) {
        rec = { phone, name: String(body.name || '').slice(0, 80), g: String(body.g || ''), auth, createdAt: now, updatedAt: now, progress: mergeProgress({}, incoming), attendance: {} };
      } else {
        rec.name = String(body.name || rec.name || '').slice(0, 80);
        rec.g = String(body.g || rec.g || '');
        rec.progress = mergeProgress(rec.progress, incoming);
        rec.attendance = rec.attendance || {};
        rec.updatedAt = now;
      }
      try { await env.KV.put(key, JSON.stringify(rec)); } catch (e) { return json({ error: 'storage' }, 500); }
      let content = EMPTY;
      try { content = (await env.KV.get('content', 'json')) || EMPTY; } catch (e) {}
      return json({ ok: true, updatedAt: rec.updatedAt, progress: rec.progress, attendance: rec.attendance, marks: marksOf(rec, content) });
    }

    if (url.pathname === '/api/student/record' && request.method === 'GET') {
      const phone = normPhone(request.headers.get('x-phone'));
      const auth = String(request.headers.get('x-auth') || '');
      if (!isPhone(phone) || !isAuth(auth)) return json({ error: 'bad request' }, 400);
      if (await isBlocked(env, phone)) return json({ error: 'blocked' }, 403);
      let rec = null;
      try { rec = await env.KV.get('student:' + phone, 'json'); } catch (e) { return json({ error: 'storage' }, 500); }
      if (!rec) return json({ found: false }, 200);
      if (!same(rec.auth || '', auth)) return json({ error: 'unauthorized' }, 401);
      let content = EMPTY;
      try { content = (await env.KV.get('content', 'json')) || EMPTY; } catch (e) {}
      return json({
        found: true,
        student: { phone: rec.phone, name: rec.name, g: rec.g, createdAt: rec.createdAt, updatedAt: rec.updatedAt },
        progress: rec.progress || {},
        attendance: rec.attendance || {},
        marks: marksOf(rec, content)
      });
    }

    /* ---------- لوحة المعلّم ---------- */
    if (url.pathname === '/api/admin/students' && request.method === 'GET') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      let content = EMPTY;
      try { content = (await env.KV.get('content', 'json')) || EMPTY; } catch (e) {}
      const g = url.searchParams.get('g') || '';
      const withTest = url.searchParams.get('include_test') === '1';
      let list = [];
      try {
        const res = await env.KV.list({ prefix: 'student:' });
        const keys = (res.keys || []).slice(0, 500);
        for (const k of keys) {
          const rec = await env.KV.get(k.name, 'json');
          if (!rec) continue;
          if (g && rec.g !== g) continue;
          if (rec.test && !withTest) continue;
          const m = marksOf(rec, content);
          const att = rec.attendance || {};
          const attended = Object.values(att).filter(v => v === 'in' || v === 'late').length;
          const missed = Object.values(att).filter(v => v === 'out').length;
          list.push({ phone: rec.phone, name: rec.name, g: rec.g, updatedAt: rec.updatedAt, marks: { earned: m.earned, max: m.max, taken: m.taken }, attended, missed });
        }
      } catch (e) { return json({ error: 'storage' }, 500); }
      list.sort((a, b) => String(a.name).localeCompare(String(b.name), 'ar'));
      return json({ count: list.length, students: list });
    }

    if (url.pathname === '/api/admin/student' && request.method === 'GET') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      const phone = normPhone(url.searchParams.get('phone'));
      if (!isPhone(phone)) return json({ error: 'bad phone' }, 400);
      if (await isBlocked(env, phone)) return json({ error: 'blocked' }, 403);
      let rec = null;
      try { rec = await env.KV.get('student:' + phone, 'json'); } catch (e) { return json({ error: 'storage' }, 500); }
      if (!rec) return json({ found: false }, 200);
      let content = EMPTY;
      try { content = (await env.KV.get('content', 'json')) || EMPTY; } catch (e) {}
      const m = marksOf(rec, content);
      return json({
        found: true,
        student: { phone: rec.phone, name: rec.name, g: rec.g, createdAt: rec.createdAt, updatedAt: rec.updatedAt },
        marks: m,
        attendance: rec.attendance || {},
        progressSummary: {
          lessonsDone: Object.keys((rec.progress || {}).done || {}).length,
          quizzes: Object.keys((rec.progress || {}).scores || {}).length,
          notes: Object.keys((rec.progress || {}).notes || {}).length
        }
      });
    }

    if (url.pathname === '/api/admin/student' && request.method === 'DELETE') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      const phone = normPhone(url.searchParams.get('phone'));
      if (!isPhone(phone)) return json({ error: 'bad phone' }, 400);
      try { await env.KV.delete('student:' + phone); } catch (e) { return json({ error: 'storage' }, 500); }
      if (url.searchParams.get('block') !== '0') {
        const l = await blockedList(env);
        if (!l.some(x => x.phone === phone)) {
          l.push({ phone, at: Date.now() });
          try { await env.KV.put('blocked', JSON.stringify(l)); } catch (e) {}
        }
      }
      return json({ ok: true, phone });
    }

    if (url.pathname === '/api/admin/blocked' && request.method === 'GET') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      return json({ phones: await blockedList(env) });
    }

    if (url.pathname === '/api/admin/block' && request.method === 'POST') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      let body; try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const phone = normPhone(body.phone);
      if (!isPhone(phone)) return json({ error: 'bad phone' }, 400);
      const l = await blockedList(env);
      if (!l.some(x => x.phone === phone)) l.push({ phone, at: Date.now(), note: String(body.note || '').slice(0, 80) });
      try { await env.KV.put('blocked', JSON.stringify(l)); } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ ok: true, phones: l });
    }

    if (url.pathname === '/api/admin/unblock' && request.method === 'POST') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      let body; try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const phone = normPhone(body.phone);
      const l = (await blockedList(env)).filter(x => x.phone !== phone);
      try { await env.KV.put('blocked', JSON.stringify(l)); } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ ok: true, phones: l });
    }

    if (url.pathname === '/api/admin/test-account' && request.method === 'POST') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      let body; try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const phone = normPhone(body.phone);
      const auth = String(body.auth || '');
      if (!isPhone(phone) || !isAuth(auth)) return json({ error: 'bad request' }, 400);
      const now = new Date().toISOString();
      let rec = null;
      try { rec = await env.KV.get('student:' + phone, 'json'); } catch (e) {}
      const fresh = { phone, name: String(body.name || 'حساب تجربة').slice(0, 60), g: String(body.g || ''), auth, createdAt: now, updatedAt: now, progress: { done: {}, scores: {}, exams: {}, notes: {} }, attendance: {}, test: true };
      if (body.reset) {
        rec = rec || fresh;
        rec.progress = { done: {}, scores: {}, exams: {}, notes: {} };
        rec.attendance = {};
        rec.auth = auth;
        rec.test = true;
        rec.updatedAt = now;
      } else {
        rec = Object.assign(fresh, rec ? { createdAt: rec.createdAt } : {});
        rec.test = true;
        rec.auth = auth;
        rec.name = fresh.name || rec.name;
        rec.g = fresh.g || rec.g;
        rec.updatedAt = now;
      }
      try { await env.KV.put('student:' + phone, JSON.stringify(rec)); } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ ok: true, phone, reset: !!body.reset });
    }

    if (url.pathname === '/api/admin/attendance' && request.method === 'POST') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const phone = normPhone(body.phone);
      const sessionId = String(body.sessionId || '');
      const status = String(body.status || '');
      if (!isPhone(phone) || !sessionId) return json({ error: 'bad request' }, 400);
      if (!['in', 'out', 'late'].includes(status)) return json({ error: 'bad status' }, 400);
      let rec = null;
      try { rec = await env.KV.get('student:' + phone, 'json'); } catch (e) { return json({ error: 'storage' }, 500); }
      if (!rec) return json({ error: 'not found' }, 404);
      rec.attendance = rec.attendance || {};
      rec.attendance[sessionId] = status;
      rec.updatedAt = new Date().toISOString();
      try { await env.KV.put('student:' + phone, JSON.stringify(rec)); } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ ok: true, attendance: rec.attendance });
    }

    if (url.pathname === '/api/admin/attendance' && request.method === 'GET') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      const sessionId = String(url.searchParams.get('sessionId') || '');
      let out = {};
      try {
        const res = await env.KV.list({ prefix: 'student:' });
        for (const k of (res.keys || []).slice(0, 500)) {
          const rec = await env.KV.get(k.name, 'json');
          if (!rec) continue;
          const st = (rec.attendance || {})[sessionId];
          if (st) out[rec.phone] = st;
        }
      } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ sessionId, attendance: out });
    }


    /* ---------- الفيديو المرفوع: بث مع دعم التقديم/الرجوع ---------- */
    if (url.pathname.startsWith('/media/')) {
      const id = url.pathname.slice(7).replace(/[^a-z0-9]/gi, '');
      if (!id) return new Response('bad id', { status: 400, headers: CORS });
      let meta = null;
      try { meta = await env.KV.get('media:' + id + ':meta', 'json'); } catch (e) { return new Response('storage', { status: 500, headers: CORS }); }
      if (!meta) return new Response('not found', { status: 404, headers: CORS });
      const size = Number(meta.size) || 0;
      if (request.method === 'HEAD') {
        return new Response(null, { status: 200, headers: mediaHeaders(meta, { 'content-length': String(size) }) });
      }
      if (request.method !== 'GET') return new Response('method', { status: 405, headers: CORS });
      const range = request.headers.get('range') || '';
      let start = 0, end = size - 1, status = 200;
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (m && (m[1] || m[2])) {
        if (m[1]) { start = parseInt(m[1], 10); if (m[2]) end = parseInt(m[2], 10); }
        else { const tail = parseInt(m[2], 10); start = Math.max(0, size - tail); }
        if (isNaN(start) || isNaN(end) || start > end || start >= size) {
          return new Response('range', { status: 416, headers: mediaHeaders(meta, { 'content-range': 'bytes */' + size }) });
        }
        if (end > size - 1) end = size - 1;
        status = 206;
      }
      const headers = mediaHeaders(meta, { 'content-length': String(end - start + 1) });
      if (status === 206) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + size;
      return new Response(mediaBody(env, id, meta, start, end), { status, headers });
    }

    if (url.pathname.startsWith('/doc/') && url.pathname.endsWith('/meta')) {
      const id = url.pathname.slice(5, -5).replace(/[^a-z0-9]/gi, '');
      let meta = null;
      try { meta = await env.KV.get('media:' + id + ':meta', 'json'); } catch (e) {}
      if (!meta) return json({ found: false });
      return json({ found: true, id, name: meta.name, type: meta.type, size: meta.size });
    }

    if (url.pathname.startsWith('/doc/')) {
      const id = url.pathname.slice(5).replace(/[^a-z0-9]/gi, '');
      if (!id) return new Response('bad id', { status: 400, headers: CORS });
      let meta = null;
      try { meta = await env.KV.get('media:' + id + ':meta', 'json'); } catch (e) {}
      if (!meta) return new Response('not found', { status: 404, headers: CORS });
      const size = Number(meta.size) || 0;
      if (request.method === 'HEAD') return new Response(null, { status: 200, headers: { ...CORS, 'content-type': meta.type || 'application/octet-stream', 'content-length': String(size), 'accept-ranges': 'bytes' } });
      const range = request.headers.get('range') || '';
      let start = 0, end = size - 1, status = 200;
      const m = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
      if (m && (m[1] || m[2])) {
        if (m[1]) { start = parseInt(m[1], 10); if (m[2]) end = parseInt(m[2], 10); }
        else { const tail = parseInt(m[2], 10); start = Math.max(0, size - tail); }
        if (isNaN(start) || isNaN(end) || start > end || start >= size) return new Response('range', { status: 416, headers: { ...CORS, 'content-range': 'bytes */' + size } });
        if (end > size - 1) end = size - 1;
        status = 206;
      }
      const headers = {
        ...CORS,
        'content-type': meta.type || 'application/octet-stream',
        'content-length': String(end - start + 1),
        'accept-ranges': 'bytes',
        'content-disposition': 'inline; filename="' + encodeURIComponent(meta.name || 'handout') + '"',
        'cache-control': 'public, max-age=31536000, immutable'
      };
      if (status === 206) headers['content-range'] = 'bytes ' + start + '-' + end + '/' + size;
      return new Response(mediaBody(env, id, meta, start, end), { status, headers });
    }

    if (url.pathname.startsWith('/thumb/')) {
      const id = url.pathname.slice(7).replace(/[^a-z0-9]/gi, '');
      let buf = null;
      try { buf = await env.KV.get('thumb:' + id, 'arrayBuffer'); } catch (e) {}
      if (!buf) return new Response('not found', { status: 404, headers: CORS });
      return new Response(buf, { status: 200, headers: { ...CORS, 'content-type': 'image/jpeg', 'cache-control': 'public, max-age=604800' } });
    }

    /* ---------- الرفع من لوحة النشر ---------- */
    if (url.pathname === '/api/admin/storage' && request.method === 'GET') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      const u = await mediaUsed(env);
      return json({
        used: u.used, cap: MAX_TOTAL,
        videos: u.list.filter(x => x.kind !== 'doc'),
        docs: u.list.filter(x => x.kind === 'doc')
      });
    }

    if (url.pathname === '/api/admin/media/init' && request.method === 'POST') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const size = Number(body.size) || 0;
      const cap = body.kind === 'doc' ? 40 * 1024 * 1024 : MAX_VIDEO;
      if (!size || size > cap) return json({ error: 'too large', max: cap }, 413);
      const u = await mediaUsed(env);
      if (u.used + size > MAX_TOTAL) return json({ error: 'storage full', used: u.used, cap: MAX_TOTAL }, 507);
      const id = mediaId();
      const chunks = Math.ceil(size / CHUNK);
      const meta = {
        id,
        name: String(body.name || 'video.mp4').slice(0, 120),
        type: String(body.type || 'video/mp4').slice(0, 60),
        size, chunks, chunkSize: CHUNK, at: Date.now(), thumb: false,
        kind: body.kind === 'doc' ? 'doc' : 'video'
      };
      try { await env.KV.put('media:' + id + ':meta', JSON.stringify(meta)); } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ id, chunkSize: CHUNK, chunks, url: '/media/' + id });
    }

    /* ---------- نزّل فيديو من لينك مباشر على المنصة ---------- */
    if (url.pathname === '/api/admin/media/fetch' && request.method === 'POST') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const raw = String(body.url || '').trim();
      let target;
      try { target = new URL(raw); } catch (e) { return json({ error: 'bad url' }, 400); }
      if (!/^https?:$/.test(target.protocol)) return json({ error: 'bad url' }, 400);
      const blocked = hostBlocked(target.hostname);
      if (blocked) return json({ error: 'not direct', site: blocked }, 422);
      if (privateHost(target.hostname)) return json({ error: 'bad url' }, 400);
      if (/\.m3u8($|\?)/i.test(target.pathname + target.search)) return json({ error: 'hls' }, 422);

      let upstream;
      try {
        upstream = await fetch(target.toString(), {
          headers: { 'user-agent': 'DaheehBot/1.0', 'accept': 'video/*,*/*;q=0.8' },
          redirect: 'follow'
        });
      } catch (e) { return json({ error: 'unreachable' }, 502); }
      if (!upstream.ok || !upstream.body) return json({ error: 'unreachable', status: upstream.status }, 502);

      const ctype = String(upstream.headers.get('content-type') || '').split(';')[0].trim();
      if (!/^video\/|^application\/(octet-stream|mp4)$/.test(ctype)) {
        try { upstream.body.cancel(); } catch (e) {}
        return json({ error: 'not direct', type: ctype || 'unknown' }, 422);
      }
      const total = Number(upstream.headers.get('content-length') || 0);
      if (total && total > MAX_VIDEO) { try { upstream.body.cancel(); } catch (e) {} return json({ error: 'too large', max: MAX_VIDEO }, 413); }
      const used = await mediaUsed(env);
      if (total && used.used + total > MAX_TOTAL) { try { upstream.body.cancel(); } catch (e) {} return json({ error: 'storage full', used: used.used, cap: MAX_TOTAL }, 507); }

      const id = mediaId();
      const chunkSize = CHUNK;
      const name = String(body.name || target.pathname.split('/').pop() || 'video.mp4').slice(0, 120);
      const meta = { id, name, type: ctype || 'video/mp4', size: total || 0, chunks: total ? Math.ceil(total / CHUNK) : 0, chunkSize, at: Date.now(), thumb: false, src: target.toString() };
      try { await env.KV.put('media:' + id + ':meta', JSON.stringify(meta)); } catch (e) { return json({ error: 'storage' }, 500); }

      const reader = upstream.body.getReader();
      let part = new Uint8Array(CHUNK), filled = 0, idx = 0, size = 0, failed = '';
      const flush = async () => {
        if (!filled) return;
        await env.KV.put('media:' + id + ':c' + idx, part.slice(0, filled));
        idx++; filled = 0;
      };
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          size += value.byteLength;
          if (size > MAX_VIDEO) { failed = 'too large'; break; }
          let off = 0;
          while (off < value.byteLength) {
            const room = CHUNK - filled;
            const take = Math.min(room, value.byteLength - off);
            part.set(value.subarray(off, off + take), filled);
            filled += take; off += take;
            if (filled === CHUNK) await flush();
          }
          /* حدّث العدد المتوقع عشان شريط التقدم في اللوحة */
          meta.chunks = Math.max(idx + (filled ? 1 : 0), meta.chunks || 0);
        }
        if (filled) await flush();
      } catch (e) { failed = 'cut'; }

      if (failed) {
        try {
          for (let i = 0; i <= idx; i++) await env.KV.delete('media:' + id + ':c' + i);
          await env.KV.delete('media:' + id + ':meta');
        } catch (e) {}
        return json({ error: failed === 'too large' ? 'too large' : 'cut', max: MAX_VIDEO }, failed === 'too large' ? 413 : 502);
      }

      meta.size = size;
      meta.chunks = idx;
      try { await env.KV.put('media:' + id + ':meta', JSON.stringify(meta)); } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ ok: true, id, size, chunks: idx, url: '/media/' + id, name });
    }

    if (url.pathname.startsWith('/api/admin/media/') && url.pathname.endsWith('/status') && request.method === 'GET') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      const id = url.pathname.slice('/api/admin/media/'.length, -'/status'.length).replace(/[^a-z0-9]/gi, '');
      if (!id) return json({ error: 'bad id' }, 400);
      let meta = null;
      try { meta = await env.KV.get('media:' + id + ':meta', 'json'); } catch (e) { return json({ error: 'storage' }, 500); }
      if (!meta) return json({ error: 'not found' }, 404);
      const got = [];
      try {
        const res = await env.KV.list({ prefix: 'media:' + id + ':c' });
        for (const k of (res.keys || [])) {
          const i = parseInt(k.name.slice(('media:' + id + ':c').length), 10);
          if (!isNaN(i)) got.push(i);
        }
      } catch (e) {}
      got.sort((a, b) => a - b);
      return json({ id, size: meta.size, chunks: meta.chunks, chunkSize: meta.chunkSize, got, name: meta.name, thumb: !!meta.thumb });
    }

    if (url.pathname.startsWith('/api/admin/media/') && request.method === 'PUT') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      const rest = url.pathname.slice('/api/admin/media/'.length);
      const parts = rest.split('/');
      const id = (parts[0] || '').replace(/[^a-z0-9]/gi, '');
      if (!id) return json({ error: 'bad id' }, 400);
      if (parts[1] === 'thumb') {
        const buf = await request.arrayBuffer();
        if (!buf || buf.byteLength > 600000) return json({ error: 'too large' }, 413);
        try { await env.KV.put('thumb:' + id, buf); } catch (e) { return json({ error: 'storage' }, 500); }
        let meta = null;
        try { meta = await env.KV.get('media:' + id + ':meta', 'json'); } catch (e) {}
        if (meta) { meta.thumb = true; try { await env.KV.put('media:' + id + ':meta', JSON.stringify(meta)); } catch (e) {} }
        return json({ ok: true, thumb: '/thumb/' + id });
      }
      const i = parseInt(parts[1], 10);
      if (isNaN(i) || i < 0 || i > 400) return json({ error: 'bad part' }, 400);
      let meta = null;
      try { meta = await env.KV.get('media:' + id + ':meta', 'json'); } catch (e) { return json({ error: 'storage' }, 500); }
      if (!meta) return json({ error: 'no upload' }, 404);
      const buf = await request.arrayBuffer();
      if (!buf || buf.byteLength > CHUNK + 1024) return json({ error: 'part too large' }, 413);
      try { await env.KV.put('media:' + id + ':c' + i, buf); } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ ok: true, i, got: buf.byteLength });
    }

    if (url.pathname.startsWith('/api/admin/media/') && request.method === 'DELETE') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      const id = url.pathname.slice('/api/admin/media/'.length).replace(/[^a-z0-9]/gi, '');
      if (!id) return json({ error: 'bad id' }, 400);
      let meta = null;
      try { meta = await env.KV.get('media:' + id + ':meta', 'json'); } catch (e) {}
      const chunks = meta ? Number(meta.chunks) || 0 : 0;
      try {
        for (let i = 0; i < chunks; i++) await env.KV.delete('media:' + id + ':c' + i);
        await env.KV.delete('media:' + id + ':meta');
        await env.KV.delete('thumb:' + id);
      } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ ok: true, id });
    }


    /* ---------- تقرير عطل من الطالب ---------- */
    if (url.pathname === '/api/report' && request.method === 'POST') {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const at = Date.now();
      const rec = {
        at,
        kind: String(body.kind || 'other').slice(0, 40),
        page: String(body.page || '').slice(0, 120),
        msg: String(body.msg || '').slice(0, 400),
        ua: String(body.ua || '').slice(0, 120),
        g: String(body.g || '').slice(0, 60),
        v: String(body.v || '').slice(0, 20)
      };
      const list = await readReports(env);
      list.push(rec);
      while (list.length > REPORT_MAX) list.shift();
      try { await env.KV.put(REPORT_KEY, JSON.stringify(list)); } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ ok: true });
    }

    if (url.pathname === '/api/admin/reports' && request.method === 'GET') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      const list = await readReports(env);
      return json({ total: list.length, groups: digestOf(list), recent: list.slice(-30).reverse() });
    }

    if (url.pathname === '/api/admin/reports/clear' && request.method === 'POST') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      try { await env.KV.put(REPORT_KEY, '[]'); } catch (e) { return json({ error: 'storage' }, 500); }
      return json({ ok: true });
    }

    /* ---------- استيراد امتحان من صورة أو PDF ---------- */
    if (url.pathname === '/api/admin/exam/import' && request.method === 'POST') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      const key = env.GEMINI_KEY || '';
      if (!key) return json({ error: 'no-ai' }, 501);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const data = String(body.data || '');
      const kind = body.kind === 'pdf' ? 'pdf' : 'image';
      if (data.length < 100) return json({ error: 'empty' }, 400);
      if (data.length > 14000000) return json({ error: 'too large' }, 413);
      const b64 = data.replace(/^data:[^,]*,/, '');
      const mime = kind === 'pdf' ? 'application/pdf' : (body.mime || 'image/jpeg');

      const prompt = 'انت بتقرا ورقة امتحان مصرية. اقرا كل الأسئلة اللي فيها بالعربي زي ما هي مكتوبة، ومتألفش أي سؤال مش موجود. '
        + 'رجّع JSON بس بالشكل ده: {"questions":[{"q":"نص السؤال","type":"mcq|tf|short","o":["اختيار 1","اختيار 2"],"a":0,"max":2}]} — '
        + 'type= mcq للاختيار من متعدد، tf لصح/خطأ (o=["صح","خطأ"] و a=0 أو 1)، short للسؤال المقالي (o=[] و a=""). '
        + 'max = درجة السؤال لو مكتوبة في الورقة، وإلا 1. '
        + 'في سؤال صح/خطأ: احكم بنفسك لو الجملة علمياً صحيحة (a=0 يعني صح) أو غلط (a=1 يعني خطأ)، ومتخمّنش. '
        + 'في الاختيار من متعدد: a = ترتيب الإجابة الصحيحة (0 للأولى). شيل حروف الاختيارات (أ، ب، ج، a، b) من نص الاختيار. '
        + 'لو جزء من الورقة مش مقروء، سيب السؤال اللي مش واضح برّه ومتخمّنش.';

      const models = ['gemini-3.5-flash-lite', 'gemini-3.8-flash-lite', 'gemini-3.5-flash'];
      let text = '', used = '', lastErr = '';
      for (const m of models) {
        try {
          const r = await fetch('https://generativelanguage.googleapis.com/v1beta/models/' + m + ':generateContent', {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
            body: JSON.stringify({
              contents: [{ parts: [{ text: prompt }, { inline_data: { mime_type: mime, data: b64 } }] }],
              generationConfig: { temperature: 0.1, maxOutputTokens: 8192, responseMimeType: 'application/json' }
            })
          });
          if (!r.ok) { const eb = await r.json().catch(() => ({})); lastErr = 'http ' + r.status + ' ' + String((eb.error && eb.error.message) || '').slice(0, 120); continue; }
          const j = await r.json();
          const cand = (j.candidates || [])[0];
          const parts = (cand && cand.content && cand.content.parts) || [];
          text = parts.map(x => x.text || '').join('');
          if (text) { used = m; break; }
          lastErr = 'empty answer';
        } catch (e) { lastErr = 'network'; }
      }
      if (!text) return json({ error: 'ai-failed', detail: lastErr || 'no answer' }, 502);

      let questions = cleanQuestions((parseJSONLoose(text) || {}).questions || []);
      if (!questions.length) return json({ error: 'no-questions' }, 422);
      return json({ ok: true, questions, count: questions.length, source: kind });
    }

    if (url.pathname === '/api/admin/import-ready' && request.method === 'GET') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      return json({ ready: !!env.GEMINI_KEY });
    }




    if (url.pathname === '/api/ping') return json({ ok: true, t: Date.now() });

    return env.ASSETS.fetch(request);
  }
};
