// Server for the Kundalik app: checks sign-in codes, stores marks, sends push notifications to parents.
// Several madrasas share one server: each madrasa's data lives in its own collections ("<id>:students" ...);
// the first madrasa (m0) keeps the original collection names.
import { createClient } from "npm:@supabase/supabase-js@2";
import webpush from "npm:web-push@3.6.7";

const sb = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, { auth: { persistSession: false } });
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status, headers: { ...CORS, "Content-Type": "application/json" } });
const SITE = "https://davlatkhodzhaev-ui.github.io/kundalik/";

// ---------- storage ----------
async function get(coll: string, id: string) {
  const { data, error } = await sb.from("kv").select("data").eq("coll", coll).eq("id", id).maybeSingle();
  if (error) throw error;
  return data ? data.data : null;
}
async function put(coll: string, id: string, data: unknown) {
  const { error } = await sb.from("kv").upsert({ coll, id, data, updated_at: new Date().toISOString() });
  if (error) throw error;
}
async function del(coll: string, id: string) {
  const { error } = await sb.from("kv").delete().eq("coll", coll).eq("id", id);
  if (error) throw error;
}
async function count(coll: string) {
  const { count: n, error } = await sb.from("kv").select("id", { count: "exact", head: true }).eq("coll", coll);
  if (error) throw error;
  return n || 0;
}
async function all(coll: string): Promise<Record<string, any>> {
  const out: Record<string, any> = {};
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("kv").select("id,data").eq("coll", coll).order("id").range(from, from + 999);
    if (error) throw error;
    for (const r of data || []) out[r.id] = r.data;
    if (!data || data.length < 1000) break;
  }
  return out;
}

// ---------- keys, tokens ----------
let KEYS: any = null;
async function keys() {
  if (KEYS) return KEYS;
  let k = await get("sys", "keys");
  if (!k) {
    const v = webpush.generateVAPIDKeys();
    k = { pub: v.publicKey, priv: v.privateKey, hmac: crypto.randomUUID() + crypto.randomUUID(), admin: "2026", teacher: "1111" };
    await put("sys", "keys", k);
    k = (await get("sys", "keys")) || k;
  }
  KEYS = k;
  return k;
}
const enc = new TextEncoder();
const b64u = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmac(secret: string, msg: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
async function mkToken(p: Record<string, unknown>) {
  const k = await keys();
  const body = b64u(enc.encode(JSON.stringify({ ...p, exp: Date.now() + 180 * 864e5 })).buffer);
  return body + "." + (await hmac(k.hmac, body));
}
async function rdToken(t: unknown): Promise<any> {
  if (!t || typeof t !== "string") return null;
  const [body, sig] = t.split(".");
  if (!body || !sig) return null;
  const k = await keys();
  if ((await hmac(k.hmac, body)) !== sig) return null;
  try {
    const bin = atob(body.replace(/-/g, "+").replace(/_/g, "/"));
    const p = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
    return p.exp > Date.now() ? p : null;
  } catch { return null; }
}

// ---------- books and the Quran (same tables as the app) ----------
const BOOKS: [string, number][] = [['Бароим',48],['Бидоя',21],['Мабдаул қироат 1',52],['Жаноҳ',35],['Мабдаул қироат 2',60],['Мабдаун наҳв',35],['Мабдаул қироат 3',57],['Мабдаул қироат 1 (таркиб)',52],['Тавҳид лин-нашиа',0],['Қуръон',0]];
const QB = BOOKS.length;
// lines in each of the 114 suras of the standard Madina mushaf
const QL: number[] = [7,711,402,439,323,343,388,148,313,200,210,200,90,101,79,217,172,169,107,144,147,148,118,144,107,148,126,163,120,94,57,43,149,95,84,84,103,77,132,146,88,92,99,42,50,66,59,64,37,39,39,35,38,38,45,47,63,49,51,35,22,19,21,28,29,28,33,32,27,24,24,28,20,26,17,25,22,20,20,15,12,9,19,12,12,7,8,11,16,9,7,8,5,3,4,8,3,10,4,5,5,3,2,4,3,3,4,2,3,3,3,2,3,4];
async function bookMax(m: string, bn: number) {
  const s = await get(C(m, "settings"), "books"), l = s && s.list && s.list[bn - 1];
  if (l && l.lessons !== undefined && l.lessons !== null && l.lessons !== "") return Number(l.lessons) || 0;
  return (BOOKS[bn - 1] || ["", 0])[1];
}

// ---------- madrasas ----------
// A stamp that changes on every write in a madrasa: a phone whose copy has the same stamp gets a tiny
// "nothing changed" answer instead of the whole data again (saves internet for teachers and the server quota).
async function curRev(m: string) { const x = await get("sys", "rev:" + m); return x ? String(x.v) : "0"; }
async function bumpRev(m: string) { await put("sys", "rev:" + m, { v: Date.now().toString(36) + Math.random().toString(36).slice(2, 6) }); }
function phash(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i += 7) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36) + s.length.toString(36); }

// the newest app version: pages still running an older one reload themselves
const APPV = 4;
const C = (m: string, coll: string) => (!m || m === "m0" ? coll : m + ":" + coll);
const MC: Record<string, { v: any; t: number }> = {};
async function mad(m: string) {
  const c = MC[m];
  if (c && Date.now() - c.t < 15e3) return c.v;
  const v = await get("madrasa", m);
  MC[m] = { v, t: Date.now() };
  return v;
}
async function putMad(m: string, v: any) { await put("madrasa", m, v); MC[m] = { v, t: Date.now() }; }
const digits = (n: number) => String(Math.floor(10 ** (n - 1) + Math.random() * 9 * 10 ** (n - 1)));
async function freeMcode() {
  const used = new Set(Object.values(await all("madrasa")).map((x: any) => x.code));
  for (let i = 0; i < 500; i++) { const c = digits(4); if (!used.has(c)) return c; }
  return digits(6);
}
// one-time move to the several-madrasa layout: the existing data becomes madrasa m0
let MIG = false;
async function migrate() {
  if (MIG) return;
  if (!(await get("sys", "mig1"))) {
    const k = await keys();
    if (!(await get("madrasa", "m0"))) await putMad("m0", { name: "Асосий мадраса", code: await freeMcode(), teacher: k.teacher || "1111", on: true, tv: 0, created: Date.now() });
    const students = await all("students");
    for (const sid in students) if (students[sid].code) await put("pcode", students[sid].code, { m: "m0", sid });
    if (!k.owner) { k.owner = digits(8); await put("sys", "keys", k); KEYS = k; }
    await put("sys", "mig1", { at: Date.now() });
  }
  MIG = true;
}
// who is calling and for which madrasa; null when the token is missing, expired, or the madrasa is switched off
async function ctx(p: any): Promise<any> {
  if (!p) return null;
  if (p.r === "ega") return { p, m: null, md: null };
  const m = p.m || "m0", md = await mad(m);
  if (!md || md.on === false) return null;
  if ((p.r === "ustoz" || p.r === "rahbar") && (p.tv || 0) !== (md.tv || 0)) return null;
  return { p, m, md };
}

// wrong-code limit: 4-digit codes are easy to guess, so each address gets 8 wrong tries per 15 minutes
async function tooMany(ip: string) {
  const f = (await get("fails", ip)) || { n: 0, ts: 0 };
  return Date.now() - f.ts < 15 * 60e3 && f.n >= 15;
}
async function failed(ip: string) {
  const f = (await get("fails", ip)) || { n: 0, ts: 0 };
  const fresh = Date.now() - f.ts < 15 * 60e3;
  await put("fails", ip, { n: fresh ? f.n + 1 : 1, ts: fresh ? f.ts : Date.now() });
}

// ---------- helpers ----------
const todayBishkek = () => new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
const addDaysStr = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s);
const isId = (s: unknown) => typeof s === "string" && /^[A-Za-z0-9_-]{1,40}$/.test(s);
const rid = (p: string) => p + crypto.randomUUID().replace(/-/g, "").slice(0, 10);
const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);
function pubStudent(st: any) { const { code: _c, parent: _p, ...r } = st; return r; }
async function freeCode(m: string, want?: string, except?: string) {
  if (want) {
    if (!/^\d{4,6}$/.test(want)) return null;
    const x = await get("pcode", want);
    return !x || (x.m === m && x.sid === except) ? want : null;
  }
  for (let i = 0; i < 50; i++) { const c = digits(6); if (!(await get("pcode", c))) return c; }
  return null;
}

async function state(p: any, m: string, md: any) {
  const [groups, students, marks, daymeta, settings] = await Promise.all([all(C(m, "groups")), all(C(m, "students")), all(C(m, "marks")), all(C(m, "days")), all(C(m, "settings"))]);
  if (!Object.keys(groups).length) {
    groups.gb = { name: "Ётоқда қоладиганлар", kind: "b", teachers: [] };
    groups.gd = { name: "Келиб кетадиганлар", kind: "d", teachers: [] };
    await put(C(m, "groups"), "gb", groups.gb); await put(C(m, "groups"), "gd", groups.gd);
  }
  const priv = p && (p.r === "rahbar" || p.r === "ustoz");
  const st: Record<string, any> = {};
  for (const id in students) st[id] = priv ? students[id] : pubStudent(students[id]);
  const days: Record<string, any> = {};
  for (const id in daymeta) days[id] = { ...daymeta[id], rows: {} };
  // parents and visitors get the last 60 days; teachers get everything (reports)
  const from = priv ? "" : addDaysStr(todayBishkek(), -60);
  for (const mid in marks) {
    const m = marks[mid]; const s = students[m.sid]; if (!s) continue;
    if (from && m.date < from) continue;
    const did = s.gid + "_" + m.date;
    if (!days[did]) days[did] = { gid: s.gid, date: m.date, topic: "", hw: "", rows: {} };
    const { sid: _s, date: _d, nk: _n, pa: _p, ...row } = m;
    if (!priv) { delete row.by; delete row.at; delete row.nt; }
    days[did].rows[m.sid] = row;
  }
  return { groups, students: st, days, settings, madrasa: priv ? { name: md.name, code: md.code, teacher: md.teacher } : { name: md.name } };
}

// Move a student's book forward or back by the lessons/lines handed in. Done here, from the stored values,
// so a phone or tablet that still shows an old copy can never put the lesson number back.
/* the student's other days that have lessons handed in from a book */
async function marksOf(m: string, sid: string) {
  const { data, error } = await sb.from("kv").select("id,data").eq("coll", C(m, "marks")).like("id", sid + "_%").order("id").range(0, 1999);
  if (error) throw error;
  return (data || []).map((x: any) => x.data).filter((d: any) => d && d.sid === sid && d.date);
}

/* Days follow each other: when lessons are put on an earlier day, the later days' lesson numbers move on by the same
   amount, and a new day starts right after the day before it. So days can be filled in any order. */
async function chainDays(m: string, sid: string, date: string, r: any, bn: number, dl: number, cur: number) {
  const n = (x: any) => (x && x.ab && Number(x.ab[bn])) || 0;
  const days = (await marksOf(m, sid)).filter((d: any) => d.date !== date && n(d) > 0);
  const before = days.filter((d: any) => d.date < date).sort((a: any, b: any) => a.date < b.date ? 1 : -1)[0];
  const after = days.filter((d: any) => d.date > date).sort((a: any, b: any) => a.date < b.date ? -1 : 1);
  const now = n(r), was = now - dl;
  if (now > 0 && was <= 0) {
    let start = 0;
    /* the newest day starts at the student's lesson as it is now (a teacher may have corrected it by hand);
       days follow the day before only when an earlier day is being filled in */
    if (!after.length) start = cur;
    else if (before && before.af && before.af[bn]) start = Number(before.af[bn]) + n(before);
    else if (after[0] && after[0].af && after[0].af[bn]) start = Number(after[0].af[bn]);
    else if (after.length) start = Math.max(1, cur - after.reduce((s: number, d: any) => s + n(d), 0));
    if (start >= 1) r.af = { ...(r.af || {}), [bn]: start };
  }
  for (const d of after) {
    if (!d.af || !d.af[bn]) continue;
    d.af = { ...d.af, [bn]: Math.max(1, Number(d.af[bn]) + dl) };
    await put(C(m, "marks"), d.sid + "_" + d.date, d);
  }
}

async function applyAdv(m: string, sid: string, date: string, ar: any, qu: any) {
    const st = await get(C(m, "students"), sid); if (!st) return null;
    const id = sid + "_" + date;
    const r: any = (await get(C(m, "marks"), id)) || { sid, date };
    const src = ar && typeof ar === "object" ? ar : {};
    for (const k of Object.keys(src).slice(0, 4)) {
      const bn = Math.floor(Number(k)), dl = Math.floor(Number(src[k]));
      if (!(bn >= 1 && bn < QB) || !dl || Math.abs(dl) > 99) continue;
      const slot = (st.book || 1) === bn ? 1 : st.book2 === bn ? 2 : 0; if (!slot) continue;
      const lf = slot === 2 ? "lesson2" : "lesson", cur = st[lf] || 1, max = await bookMax(m, bn);
      const af = { ...(r.af || {}) }, has = r.ab && r.ab[bn];
      if (!has) delete af[bn]; else if (dl > 0 && !af[bn]) af[bn] = cur;
      if (Object.keys(af).length) r.af = af; else delete r.af;
      await chainDays(m, sid, date, r, bn, dl, cur);
      // a book with a known number of lessons ends: handing in past the last lesson marks it finished
      // (fin1 / fin2 = the finished book's number) instead of making up lessons that are not in the book
      const ff = slot === 2 ? "fin2" : "fin1", pos = cur + (st[ff] === bn ? 1 : 0), np = pos + dl;
      let nx = Math.max(1, np);
      if (max) { if (np > max) { st[ff] = bn; nx = max; } else { if (st[ff] === bn) delete st[ff]; nx = Math.max(1, np); } }
      st[lf] = nx;
    }
    const dq = Math.floor(Number(qu)) || 0;
    if (dq && Math.abs(dq) <= 999) {
      const slot = st.book === QB ? 1 : st.book2 === QB ? 2 : 0;
      if (slot) {
        const lf = slot === 2 ? "lesson2" : "lesson";
        let su = Math.max(1, Math.min(114, st[lf] || 1)), ln = st.qline || 0;
        if (r.qu === "y" && dq > 0 && !r.qs) { r.qs = su; r.ql = ln; }
        if (r.qu !== "y") { delete r.qs; delete r.ql; }
        const dir = st.qdir === "rev" ? -1 : 1; ln += dq;
        while (ln >= QL[su - 1]) { const nx = su + dir; if (nx < 1 || nx > 114) { ln = QL[su - 1]; break; } ln -= QL[su - 1]; su = nx; }
        while (ln < 0) { const pv = su - dir; if (pv < 1 || pv > 114) { ln = 0; break; } su = pv; ln += QL[su - 1]; }
        st[lf] = su; if (ln) st.qline = ln; else delete st.qline;
      }
    }
    await put(C(m, "students"), sid, st);
    await put(C(m, "marks"), id, r);
    return { student: st, mark: r };
}

/* the subjects a student has: Arabic when one of the books is not the Quran, the Quran when one of them is */
function subjectsOf(st: any): string[] {
  const bk = [st.book || 1, st.book2].filter((x) => x), o: string[] = [];
  if (bk.some((x) => x !== QB)) o.push("ar");
  if (bk.some((x) => x === QB)) o.push("qu");
  return o.length ? o : ["ar"];
}

/* "absent" notices waiting their 2 minutes, kept per madrasa */
const WAIT_MS = 120000;
// for now the owner wants "absent" to reach the parent at once; set to true to bring back the 2-minute wait
const ABSENT_WAIT = false;
async function addPending(m: string, id: string) {
  const l: string[] = ((await get("sys", "pend:" + m)) || {}).ids || [];
  if (!l.includes(id)) l.push(id);
  await put("sys", "pend:" + m, { ids: l.slice(-500) });
}
async function flushPending(m: string) {
  const rec = await get("sys", "pend:" + m); const l: string[] = (rec && rec.ids) || []; if (!l.length) return;
  const keep: string[] = [];
  for (const id of l) {
    const r = await get(C(m, "marks"), id);
    if (!r || !r.pa) continue;                       // corrected meanwhile, or already sent
    if (Date.now() - r.pa < WAIT_MS) { keep.push(id); continue; }
    delete r.pa;
    if (r.a === "a" && r.nk !== "a" && r.date === todayBishkek()) { r.nk = "a"; await put(C(m, "marks"), id, r); await notify(m, r.sid, r); }
    else await put(C(m, "marks"), id, r);
  }
  await put("sys", "pend:" + m, { ids: keep });
}
/* send the waiting notice once its 2 minutes are up, even if no phone asks the server in the meantime */
function laterFlush(m: string) {
  const er = (globalThis as any).EdgeRuntime;
  if (er && er.waitUntil) er.waitUntil(new Promise((ok) => setTimeout(ok, WAIT_MS + 3000)).then(() => flushPending(m)).catch(() => {}));
}

/* a copy of the madrasa's data (without photos) once a day, kept 30 days; only the owner can bring one back */
async function dailyBackup(m: string) {
  const day = todayBishkek(), mark = await get("sys", "bk:" + m);
  if (mark && mark.day === day) return;
  await put("sys", "bk:" + m, { day });
  const [groups, students, marks, days, settings] = await Promise.all([all(C(m, "groups")), all(C(m, "students")), all(C(m, "marks")), all(C(m, "days")), all(C(m, "settings"))]);
  const st: Record<string, any> = {}; for (const id in students) { const { photo: _p, ...x } = students[id]; st[id] = x; }
  await put("backup:" + m, day, { day, groups, students: st, marks, days, settings });
  const old = await all("backup:" + m), cut = addDaysStr(day, -30);
  for (const id of Object.keys(old)) if (id < cut) await del("backup:" + m, id);
}

async function notify(m: string, sid: string, row: any) {
  const st = await get(C(m, "students"), sid); if (!st) return;
  const k = await keys();
  const body = row.a === "a"
    ? `${st.name} бугун дарсга келмади.`
    : `${st.name} дарсга ${row.a === "l" ? "кечикиб келди" : "келди"}.` + subjectsOf(st).map((k) => ` ${k === "ar" ? "Араб тили" : "Қуръон"}: ${row[k] === "y" ? "топширди" : "топширмади"}.`).join("");
  const subs = await all(C(m, "push"));
  let sent = 0, failed = 0;
  const mine = Object.entries(subs).filter(([, s]) => (s.sids || []).includes(sid));
  await Promise.all(mine.map(async ([id, s]) => {
    try {
      await webpush.sendNotification(s.sub, JSON.stringify({ title: "Кундалик", body, url: SITE }), {
        vapidDetails: { subject: SITE, publicKey: k.pub, privateKey: k.priv }, TTL: 6 * 3600,
        urgency: row.a === "a" ? "high" : "normal",
      });
      sent++;
    } catch (e: any) {
      failed++;
      console.log("push failed", e && e.statusCode, String((e && e.body) || (e && e.message) || "").slice(0, 120));
      if (e && (e.statusCode === 404 || e.statusCode === 410)) await del(C(m, "push"), id);
    }
  }));
  // what happened is kept on the day, so teachers can see whether the parent was reached
  const r2 = await get(C(m, "marks"), sid + "_" + row.date);
  if (r2) { r2.nt = { t: new Date().toISOString(), s: sent, f: failed }; await put(C(m, "marks"), sid + "_" + row.date, r2); }
  return { sent, failed };
}

// ---------- actions ----------
async function handle(b: any, ip: string) {
  const a = b.a;
  if (a === "ping") return { ok: true };
  if (a === "push.key") return { key: (await keys()).pub };
  if (a === "login" || a === "addchild") {
    if (await tooMany(ip)) return { error: "wait" };
    const k = await keys(); const code = str(b.code, 12);
    const findMad = async (mc: string) => { const ms = await all("madrasa"); return Object.keys(ms).find((x) => ms[x].code === mc && ms[x].on !== false); };
    if (a === "login" && b.role === "ega") { if (k.owner && code === k.owner) return { token: await mkToken({ r: "ega" }), role: "ega" }; }
    else if (a === "login" && b.role === "ustoz") {
      const m = await findMad(str(b.mcode, 10));
      if (m) { const md = await mad(m); if (md.teacher === code) return { token: await mkToken({ r: "ustoz", m, tv: md.tv || 0 }), role: "ustoz" }; }
    }
    else if (a === "login" && b.role === "hujra") {
      const m = /^\d{4,6}$/.test(code) ? await findMad(code) : undefined;
      if (m) return { token: await mkToken({ r: "hujra", m }), role: "hujra" };
    }
    else if (/^\d{4,6}$/.test(code)) {
      const x = await get("pcode", code), md = x ? await mad(x.m) : null;
      if (x && md && md.on !== false && (await get(C(x.m, "students"), x.sid))) {
        const prev = a === "addchild" ? await rdToken(b.t) : null;
        if (prev && prev.r === "ota-ona" && (prev.m || "m0") !== x.m) return { error: "otherMadrasa" };
        const sids = Array.from(new Set([...(prev && prev.r === "ota-ona" ? prev.s : []), x.sid]));
        return { token: await mkToken({ r: "ota-ona", m: x.m, s: sids }), role: "ota-ona", sids };
      }
    }
    await failed(ip);
    return { error: "code" };
  }
  const c = await ctx(await rdToken(b.t));
  if (a === "state") {
    if (!c || !c.m) return { error: "auth" };
    // waiting "absent" notices go out on the next check after their 2 minutes; teachers' first check of a day
    // also keeps a copy of the madrasa's data
    try { await flushPending(c.m); if (c.p.r === "ustoz") await dailyBackup(c.m); } catch (_e) { /* never block reading */ }
    const rv = await curRev(c.m), extra: any = { role: c.p.r, sids: c.p.s || [], appv: APPV, rev: rv };
    // keep people signed in: a token with less than 60 days left is quietly replaced
    if (c.p.exp && c.p.exp - Date.now() < 60 * 864e5) { const { exp: _e, ...rest } = c.p; extra.nt = await mkToken(rest); }
    if (b.rev && b.rev === rv) return { same: true, ...extra };
    if (c.p.r === "ustoz") { try { const ps = await all(C(c.m, "push")); const on = new Set<string>(); for (const id in ps) for (const x of (ps[id].sids || [])) on.add(x); extra.pushOn = [...on]; } catch (_e) { /* optional */ } }
    const s: any = await state(c.p, c.m, c.md);
    if (b.lite) for (const id in s.students) { const ph = s.students[id].photo; if (ph) { s.students[id] = { ...s.students[id], pv: phash(ph) }; delete s.students[id].photo; } }
    return { ...s, ...extra };
  }
  if (a === "photos") {
    if (!c || !c.m) return { error: "auth" };
    const ids = Array.isArray(b.sids) ? b.sids.filter(isId).slice(0, 80) : [];
    const out: Record<string, string> = {};
    await Promise.all(ids.map(async (id: string) => { const s = await get(C(c.m, "students"), id); if (s && s.photo) out[id] = s.photo; }));
    return { photos: out };
  }
  if (!c) return { error: "auth" };
  const p = c.p, m: string = c.m;

  // ---------- owner: the list of madrasas ----------
  if (p.r === "ega") {
    if (a === "madrasa.list") {
      const ms = await all("madrasa");
      const list = await Promise.all(Object.entries(ms).map(async ([id, x]: [string, any]) => ({ id, name: x.name, code: x.code, teacher: x.teacher, on: x.on !== false, created: x.created || 0, n: await count(C(id, "students")) })));
      return { list: list.sort((x, y) => x.created - y.created) };
    }
    if (a === "madrasa.add") {
      const name = str(b.name, 80); if (!name) return { error: "bad" };
      const id = rid("m");
      await putMad(id, { name, code: await freeMcode(), teacher: digits(4), on: true, tv: 0, created: Date.now() });
      return { ok: true, id };
    }
    if (a === "madrasa.put" || a === "madrasa.enter") {
      if (!isId(b.mid)) return { error: "bad" };
      const md = await get("madrasa", b.mid); if (!md) return { error: "bad" };
      if (a === "madrasa.enter") return { token: await mkToken({ r: "ustoz", m: b.mid, tv: md.tv || 0 }), role: "ustoz" };
      if ("name" in b && str(b.name, 80)) md.name = str(b.name, 80);
      if ("on" in b) md.on = !!b.on;
      if (b.regen === "teacher") { md.teacher = digits(4); md.tv = (md.tv || 0) + 1; }
      if (b.regen === "code") md.code = await freeMcode();
      await putMad(b.mid, md); await bumpRev(b.mid);
      return { ok: true };
    }
    return { error: "auth" };
  }
  const staff = p.r === "rahbar" || p.r === "ustoz";

  if (a === "seen") {
    if (p.r !== "ota-ona" || !(p.s || []).includes(b.sid) || !isDate(b.date)) return { error: "auth" };
    const id = b.sid + "_" + b.date; const mk = await get(C(m, "marks"), id);
    if (mk) { await put(C(m, "marks"), id, { ...mk, seen: true }); await bumpRev(m); }
    return { ok: true };
  }
  if (a === "push.sub") {
    if (p.r !== "ota-ona" || !b.sub || typeof b.sub.endpoint !== "string") return { error: "auth" };
    const id = (await hmac("push", b.sub.endpoint)).slice(0, 40);
    const had = await get(C(m, "push"), id);
    await put(C(m, "push"), id, { sids: p.s, sub: b.sub });
    if (!had) await bumpRev(m);   // teachers' screens show who has notifications on
    return { ok: true };
  }
  if (a === "push.unsub") {
    if (b.endpoint) { await del(C(m, "push"), (await hmac("push", String(b.endpoint))).slice(0, 40)); await bumpRev(m); }
    return { ok: true };
  }
  if (!staff) return { error: "auth" };

  if (a === "teacher.code") {
    const code = str(b.code, 10); if (!/^\d{4,8}$/.test(code)) return { error: "bad" };
    const md = { ...c.md, teacher: code, tv: (c.md.tv || 0) + 1 };
    await putMad(m, md); await bumpRev(m);
    return { ok: true, token: await mkToken({ r: "ustoz", m, tv: md.tv }) };
  }

  if (a === "mark") {
    if (!isId(b.sid) || !isDate(b.date) || !b.patch) return { error: "bad" };
    const st = await get(C(m, "students"), b.sid); if (!st) return { error: "bad" };
    const id = b.sid + "_" + b.date;
    const r: any = { ...((await get(C(m, "marks"), id)) || {}), sid: b.sid, date: b.date };
    const wasA = r.a;
    // the phone says what it saw before the tap; if another teacher changed it meanwhile, nothing is written
    if (b.prev && typeof b.prev === "object") for (const f of Object.keys(b.prev).slice(0, 16)) {
      const was = b.prev[f] === undefined ? null : b.prev[f], now = r[f] === undefined ? null : r[f];
      if (JSON.stringify(was) !== JSON.stringify(now)) return { error: "stale" };
    }
    const ok: Record<string, string[]> = { a: ["p", "l", "a"], ar: ["y", "n"], qu: ["y", "n"] };
    for (const f of Object.keys(ok)) if (f in b.patch) { if (ok[f].includes(b.patch[f])) r[f] = b.patch[f]; else delete r[f]; }
    // how many lessons were handed in / not handed in that day, per subject
    for (const f of ["arn", "qun", "arx", "qux"]) if (f in b.patch) { const n = Math.floor(Number(b.patch[f])); if (n >= 1 && n <= 99) r[f] = n; else delete r[f]; }
    // lessons per book (book number -> count) and the sura the Quran lines came from
    if ("ab" in b.patch) { const o: Record<string, number> = {}; const src = b.patch.ab; if (src && typeof src === "object") for (const k of Object.keys(src).slice(0, 4)) { const bn = Math.floor(Number(k)), n = Math.floor(Number(src[k])); if (bn >= 1 && bn <= 99 && n >= 1 && n <= 99) o[String(bn)] = n; } if (Object.keys(o).length) r.ab = o; else delete r.ab; }
    // the lesson each book started from that day, and the line the Quran work started from
    if ("af" in b.patch) { const o: Record<string, number> = {}; const src = b.patch.af; if (src && typeof src === "object") for (const k of Object.keys(src).slice(0, 4)) { const bn = Math.floor(Number(k)), n = Math.floor(Number(src[k])); if (bn >= 1 && bn <= 99 && n >= 1 && n <= 999) o[String(bn)] = n; } if (Object.keys(o).length) r.af = o; else delete r.af; }
    if ("ql" in b.patch) { const n = b.patch.ql === null ? -1 : Math.floor(Number(b.patch.ql)); if (n >= 0 && n <= 999) r.ql = n; else delete r.ql; }
    if ("qs" in b.patch) { const n = Math.floor(Number(b.patch.qs)); if (n >= 1 && n <= 114) r.qs = n; else delete r.qs; }
    // exam step recorded on the day it happened
    if ("ex" in b.patch) { if (["start", "pass", "fail", "repass", "refail", "cancel"].includes(b.patch.ex)) r.ex = b.patch.ex; else delete r.ex; }
    // an absent day is not stored as "not handed in" (the reports count it so anyway). When the day is changed from
    // "absent" to "came", the "not handed in" that older pages filled in by themselves is taken away; the ones a
    // teacher tapped carry a count (arx / qux) and stay
    if (wasA === "a" && r.a !== "a") for (const k of ["ar", "qu"]) if (r[k] === "n" && !r[k + "x"]) delete r[k];
    delete r.seen;
    // who marked it and when (the name the phone was given once; the code stays shared)
    const by = str(b.by, 40); if (by) r.by = by; r.at = new Date().toISOString();
    // the parent is told once the day is complete: attendance plus each subject the student actually has
    const subj = subjectsOf(st);
    const sig = r.a === "a" ? "a" : (r.a && subj.every((k) => r[k]) ? r.a + subj.map((k) => r[k]).join("") : "");
    let send = !!sig && sig !== r.nk && b.date === todayBishkek();
    // "absent" waits 2 minutes, so a wrong tap that is corrected meanwhile never reaches the parent
    let later = false;
    if (send && sig === "a" && ABSENT_WAIT) { send = false; later = true; r.pa = Date.now(); }
    else { delete r.pa; if (sig) r.nk = sig; }
    await put(C(m, "marks"), id, r);
    if (later) await addPending(m, id);
    let moved: any = null;
    if (b.adv && typeof b.adv === "object") moved = await applyAdv(m, b.sid, b.date, b.adv.ar, b.adv.qu);
    await bumpRev(m);
    if (send) await notify(m, b.sid, r);
    if (later) laterFlush(m);
    return { ok: true, notified: send, ...(moved || {}) };
  }
  if (a === "adv") {
    if (!isId(b.sid) || !isDate(b.date)) return { error: "bad" };
    const res = await applyAdv(m, b.sid, b.date, b.ar, b.qu); if (!res) return { error: "bad" };
    await bumpRev(m);
    return { ok: true, ...res };
  }
  if (a === "day.put") {
    if (!isId(b.gid) || !isDate(b.date) || !["topic", "hw"].includes(b.f)) return { error: "bad" };
    const id = b.gid + "_" + b.date;
    const d = (await get(C(m, "days"), id)) || { gid: b.gid, date: b.date, topic: "", hw: "" };
    d[b.f] = str(b.v, 300);
    await put(C(m, "days"), id, d);
    await bumpRev(m);
    return { ok: true };
  }
  if (a === "student.put") {
    const students = await all(C(m, "students")); const d = b.data || {};
    const isNew = !b.sid; const sid = isNew ? rid("s") : b.sid;
    if (!isId(sid) || (!isNew && !students[sid])) return { error: "bad" };
    const st: any = { ...(students[sid] || {}) };
    if ("name" in d) st.name = str(d.name, 80);
    if ("gid" in d && isId(d.gid)) st.gid = d.gid;
    if ("parent" in d) st.parent = str(d.parent, 120);
    // Book and lesson numbers are only taken when the teacher sets them on purpose (or for a new student);
    // older copies of the app sent the whole student back and could undo lessons handed in on another device.
    const prog = isNew || b.prog === true;
    const ob1 = st.book || 1, ob2 = st.book2;
    for (const f of ["book", "lesson", "book2", "lesson2"]) if (f in d && prog) { const n = Math.floor(Number(d[f])); if (n >= 1 && n <= 999) st[f] = n; else delete st[f]; }
    // a finished-book mark belongs to that book only
    if ((st.book || 1) !== ob1) delete st.fin1;
    if (st.book2 !== ob2) delete st.fin2;
    // the lesson each book was left at, so switching back continues from there
    if ("bl" in d && prog) { const o: Record<string, number> = {}; const src = d.bl; if (src && typeof src === "object") for (const k of Object.keys(src).slice(0, 20)) { const bn = Math.floor(Number(k)), n = Math.floor(Number(src[k])); if (bn >= 1 && bn <= 99 && n >= 1 && n <= 999) o[String(bn)] = n; } if (Object.keys(o).length) st.bl = o; else delete st.bl; }
    // Quran: lines done inside the current sura, and which way the next sura lies
    if ("qline" in d && prog) { const n = Math.floor(Number(d.qline)); if (n >= 1 && n <= 999) st.qline = n; else delete st.qline; }
    if ("qdir" in d && prog) { if (d.qdir === "rev") st.qdir = "rev"; else delete st.qdir; }
    if ("exam" in d) { if (d.exam && ["prep", "pass", "fail", "repass", "refail"].includes(d.exam.s)) st.exam = { s: d.exam.s, b: Math.floor(Number(d.exam.b)) || 1 }; else delete st.exam; }
    if ("photo" in d) { if (typeof d.photo === "string" && d.photo.startsWith("data:image/") && d.photo.length < 60000) st.photo = d.photo; else delete st.photo; }
    const oldCode = st.code;
    if ("code" in d && str(d.code)) { const pc = await freeCode(m, str(d.code, 6), sid); if (!pc) return { error: "codeTaken" }; st.code = pc; }
    if (!st.code) { const pc = await freeCode(m, undefined, sid); if (!pc) return { error: "bad" }; st.code = pc; }
    if (!st.name || !st.gid) return { error: "bad" };
    await put(C(m, "students"), sid, st);
    if (st.code !== oldCode) { await put("pcode", st.code, { m, sid }); if (oldCode) { const x = await get("pcode", oldCode); if (x && x.m === m && x.sid === sid) await del("pcode", oldCode); } }
    await bumpRev(m);
    return { ok: true, sid, student: st };
  }
  // Teachers and the admin have the same rights.
  if (a === "student.del") {
    if (isId(b.sid)) {
      const st = await get(C(m, "students"), b.sid);
      if (st && st.code) { const x = await get("pcode", st.code); if (x && x.m === m && x.sid === b.sid) await del("pcode", st.code); }
      await del(C(m, "students"), b.sid);
      await bumpRev(m);
    }
    return { ok: true };
  }
  if (a === "group.put") {
    const gid = b.gid && isId(b.gid) ? b.gid : rid("g"); const d = b.data || {};
    await put(C(m, "groups"), gid, { name: str(d.name, 80), kind: ["b", "d"].includes(d.kind) ? d.kind : "", teachers: Array.isArray(d.teachers) ? d.teachers.map((x: unknown) => str(x, 60)).filter(Boolean).slice(0, 20) : [] });
    await bumpRev(m);
    return { ok: true, gid };
  }
  if (a === "books.put") {
    const list = (Array.isArray(b.list) ? b.list : []).slice(0, 20).map((x: any) => ({ name: str(x && x.name, 80), lessons: Math.max(0, Math.floor(Number(x && x.lessons)) || 0) }));
    await put(C(m, "settings"), "books", { list });
    await bumpRev(m);
    return { ok: true };
  }
  return { error: "unknown" };
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  try {
    const b = await req.json();
    const ip = (req.headers.get("x-forwarded-for") || "x").split(",")[0].trim().replace(/[^0-9a-fA-F.:]/g, "").slice(0, 45) || "x";
    await migrate();
    return json(await handle(b, ip));
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
});
