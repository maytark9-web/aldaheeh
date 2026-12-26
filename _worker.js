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
  'access-control-allow-methods': 'GET,PUT,POST,OPTIONS',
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
const isPhone = p => /^01[0-9]{9}$/.test(String(p || ''));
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });

    const admin = same(request.headers.get('x-daheeh-key') || '', env.ADMIN_KEY || '\u0000');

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
      const phone = String(body.phone || '').trim();
      const auth = String(body.auth || '');
      if (!isPhone(phone)) return json({ error: 'bad phone' }, 400);
      if (!isAuth(auth)) return json({ error: 'bad auth' }, 400);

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
      const phone = String(request.headers.get('x-phone') || '').trim();
      const auth = String(request.headers.get('x-auth') || '');
      if (!isPhone(phone) || !isAuth(auth)) return json({ error: 'bad request' }, 400);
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
      let list = [];
      try {
        const res = await env.KV.list({ prefix: 'student:' });
        const keys = (res.keys || []).slice(0, 500);
        for (const k of keys) {
          const rec = await env.KV.get(k.name, 'json');
          if (!rec) continue;
          if (g && rec.g !== g) continue;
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
      const phone = String(url.searchParams.get('phone') || '');
      if (!isPhone(phone)) return json({ error: 'bad phone' }, 400);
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

    if (url.pathname === '/api/admin/attendance' && request.method === 'POST') {
      if (!admin) return json({ error: 'unauthorized' }, 401);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: 'bad json' }, 400); }
      const phone = String(body.phone || '');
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

    if (url.pathname === '/api/ping') return json({ ok: true, t: Date.now() });

    return env.ASSETS.fetch(request);
  }
};
