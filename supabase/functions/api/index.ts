// Server for the Kundalik app: checks sign-in codes, stores marks, sends push notifications to parents.
// Several madrasas share one server: each madrasa's data lives in its own collections ("<id>:students" ...);
// the first madrasa (m0) keeps the original collection names.
import { createClient } from "npm:@supabase/supabase-js@2.120.0";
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
/* read a row with its version (the time it was last written) */
async function getV(coll: string, id: string): Promise<{ d: any; v: string | null }> {
  const { data, error } = await sb.from("kv").select("data,updated_at").eq("coll", coll).eq("id", id).maybeSingle();
  if (error) throw error;
  return data ? { d: data.data, v: data.updated_at as string } : { d: null, v: null };
}
/* write only if nobody else wrote the row since it was read (v = the version that was read; null = must not exist yet) */
async function cas(coll: string, id: string, data: unknown, v: string | null) {
  const row = { coll, id, data, updated_at: new Date().toISOString() };
  if (v === null) { const { error } = await sb.from("kv").insert(row); if (error && error.code === "23505") return false; if (error) throw error; return true; }
  const { data: d, error } = await sb.from("kv").update(row).eq("coll", coll).eq("id", id).eq("updated_at", v).select("id");
  if (error) throw error;
  return (d || []).length === 1;
}
/* read-change-write with up to 4 tries when another phone writes the same row at the same moment;
   fn returns the new value, or undefined to write nothing */
async function upd(coll: string, id: string, fn: (cur: any) => any) {
  for (let i = 0; i < 4; i++) {
    const cur = await getV(coll, id); const nx = fn(cur.d === null ? null : JSON.parse(JSON.stringify(cur.d)));
    if (nx === undefined) return cur.d;
    if (await cas(coll, id, nx, cur.v)) return nx;
  }
  throw new Error("busy " + coll);
}
async function all(coll: string): Promise<Record<string, any>> {
  const out: Record<string, any> = Object.create(null);
  for (let from = 0; ; from += 1000) {
    const { data, error } = await sb.from("kv").select("id,data").eq("coll", coll).order("id").range(from, from + 999);
    if (error) throw error;
    for (const r of data || []) out[r.id] = r.data;
    if (!data || data.length < 1000) break;
  }
  return out;
}
/* parents and visitors need only recent days: the date filter runs in the database, not here */
async function marksSince(coll: string, from: string): Promise<Record<string, any>> {
  const out: Record<string, any> = Object.create(null);
  for (let o = 0; ; o += 1000) {
    const { data, error } = await sb.from("kv").select("id,data").eq("coll", coll).gte("data->>date", from).order("id").range(o, o + 999);
    if (error) throw error;
    for (const r of data || []) out[r.id] = r.data;
    if (!data || data.length < 1000) break;
  }
  return out;
}

// ---------- keys, tokens ----------
// read again every minute, so an owner code change made on one server copy reaches the others
let KEYS: any = null, KEYS_T = 0;
async function keys() {
  if (KEYS && Date.now() - KEYS_T < 60e3) return KEYS;
  let k = await get("sys", "keys");
  if (!k) {
    const v = webpush.generateVAPIDKeys();
    // no fixed codes: the first madrasa's teacher code is random (see migrate) and the owner code is made there too
    k = { pub: v.publicKey, priv: v.privateKey, hmac: crypto.randomUUID() + crypto.randomUUID() };
    await put("sys", "keys", k);
    k = (await get("sys", "keys")) || k;
  }
  KEYS = k; KEYS_T = Date.now();
  return k;
}
/* compares two strings in the same time whatever they contain */
function same(a: string, b: string) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let x = 0; for (let i = 0; i < a.length; i++) x |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return x === 0;
}
const enc = new TextEncoder();
const b64u = (buf: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
async function hmac(secret: string, msg: string) {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return b64u(await crypto.subtle.sign("HMAC", key, enc.encode(msg)));
}
async function mkToken(p: Record<string, unknown>) {
  const k = await keys();
  // iat = when the person first signed in; a token is renewed for at most a year from then (see "state")
  const body = b64u(enc.encode(JSON.stringify({ iat: Date.now(), ...p, exp: Date.now() + 180 * 864e5 })).buffer);
  return body + "." + (await hmac(k.hmac, body));
}
async function rdToken(t: unknown): Promise<any> {
  if (!t || typeof t !== "string") return null;
  const [body, sig] = t.split(".");
  if (!body || !sig) return null;
  const k = await keys();
  if (!same(await hmac(k.hmac, body), sig)) return null;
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

// ---------- madrasas ----------
// A stamp that changes on every write in a madrasa: a phone whose copy has the same stamp gets a tiny
// "nothing changed" answer instead of the whole data again (saves internet for teachers and the server quota).
async function curRev(m: string) { const x = await get("sys", "rev:" + m); return x ? String(x.v) : "0"; }
/* Т11-В / Ў32: the stamps form one chain — each new stamp is written only on top of the one just read, so [before, after]
   tells a phone whether its own write was the only change since its copy (then it need not read everything again) */
async function bumpRev(m: string): Promise<[string | null, string]> {
  for (let i = 0; i < 6; i++) {
    const cur = await getV("sys", "rev:" + m), nv = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    if (await cas("sys", "rev:" + m, { v: nv }, cur.v)) return [cur.d ? String(cur.d.v) : "0", nv];
  }
  const nv = Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  await put("sys", "rev:" + m, { v: nv });
  return [null, nv];          // could not tell what came before: the phone reads everything again, as before
}
/* the day row as "state" gives it to a teacher (same fields left out) */
function teacherRow(x: any) { if (!x) return null; const { sid: _s, date: _d, nk: _n, tl: _t, pa: _p, pn: _w, ops: _o, ...row } = x; return row; }
function phash(s: string) { let h = 2166136261; for (let i = 0; i < s.length; i += 7) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36) + s.length.toString(36); }

// the newest app version: pages still running an older one reload themselves
const APPV = 5;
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
// random codes from the system's cryptographic source (Math.random can be predicted); the first digit is never 0
const digits = (n: number) => { const a = new Uint32Array(n); crypto.getRandomValues(a); return Array.from(a, (x, i) => String(i ? x % 10 : 1 + (x % 9))).join(""); };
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
    if (!(await get("madrasa", "m0"))) await putMad("m0", { name: "Асосий мадраса", code: await freeMcode(), teacher: k.teacher || digits(4), on: true, tv: 0, created: Date.now() });
    const students = await all("students");
    for (const sid in students) if (students[sid].code) await put("pcode", students[sid].code, { m: "m0", sid });
    if (!k.owner) { k.owner = digits(8); await put("sys", "keys", k); KEYS = k; KEYS_T = Date.now(); }
    await put("sys", "mig1", { at: Date.now() });
  }
  MIG = true;
}
// who is calling and for which madrasa; null when the token is missing, expired, or the madrasa is switched off
async function ctx(p: any): Promise<any> {
  if (!p) return null;
  if (p.r === "ega") { const k = await keys(); return (p.ov || 0) === (k.otv || 0) ? { p, m: null, md: null } : null; }
  const m = p.m || "m0", md = await mad(m);
  if (!md || md.on === false) return null;
  if ((p.r === "ustoz" || p.r === "rahbar") && (p.tv || 0) !== (md.tv || 0)) return null;
  // a visitor's sign-in ends when the owner gives the madrasa a new code
  if (p.r === "hujra" && (p.cv || 0) !== (md.cv || 0)) return null;
  // a parent keeps only the children whose code is still the one he signed in with (code changed or child removed:
  // that child drops out; none left: signed out)
  if (p.r === "ota-ona") {
    const ok: string[] = [];
    for (const sid of (Array.isArray(p.s) ? p.s : []).slice(0, 10)) {
      if (!isId(sid)) continue;
      const st = await get(C(m, "students"), sid);
      if (st && st.code && p.c && typeof p.c[sid] === "string" && same(p.c[sid], await pcv(st.code))) ok.push(sid);
    }
    if (!ok.length) return null;
    p = { ...p, s: ok };
  }
  return { p, m, md };
}
/* a short fingerprint of a parent code, kept in the parent's token: when the code changes, the fingerprint no longer matches */
async function pcv(code: string) { return (await hmac((await keys()).hmac, "pc:" + code)).slice(0, 10); }

// Wrong-code limit. Short codes are easy to guess, so sign-in tries are counted in the database in one atomic step
// (SQL function fail_hit, migration 0002) and counted BEFORE the code is checked, so many tries sent at once cannot
// slip through together:
//   - per address: 15 tries per 15 minutes (a right code clears the address's count);
//   - all addresses together, per role: more than BRAKE wrong codes in 15 minutes slow new sign-ins for everyone
//     (phones already signed in keep working);
//   - teacher sign-in, per madrasa code: 20 tries per 15 minutes (an address can be faked, the madrasa code cannot).
const WIN = 900, PER_IP = 15, BRAKE = 100, PER_MC = 20;
async function hit(k: string, win = WIN) { const { data, error } = await sb.rpc("fail_hit", { k, win_s: win }); if (error) throw error; return Number(data) || 0; }
async function peek(k: string, win = WIN) { const x = await getV("fails", k); return x.d && x.v && Date.parse(x.v) > Date.now() - win * 1000 ? Number(x.d.n) || 0 : 0; }
/* hourly counts of wrong codes, for the owner's "wrong codes in the last 24 hours" warning */
const hourKey = () => "h:" + new Date().toISOString().slice(0, 13);
async function fails24() {
  const { data, error } = await sb.from("kv").select("id,data").eq("coll", "fails").like("id", "h:%");
  if (error) throw error;
  const cut = "h:" + new Date(Date.now() - 24 * 3600e3).toISOString().slice(0, 13);
  return (data || []).filter((r: any) => r.id > cut).reduce((s: number, r: any) => s + (Number(r.data && r.data.n) || 0), 0);
}

// ---------- helpers ----------
const todayBishkek = () => new Date(Date.now() + 6 * 3600e3).toISOString().slice(0, 10);
const addDaysStr = (d: string, n: number) => new Date(Date.parse(d + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);
// a real calendar day, not before 2024 and not after tomorrow
const isDate = (s: unknown) => typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s) && !isNaN(Date.parse(s + "T00:00:00Z")) && new Date(Date.parse(s + "T00:00:00Z")).toISOString().slice(0, 10) === s && s >= "2024-01-01" && s <= addDaysStr(todayBishkek(), 1);
// starts with a letter or digit, so "__proto__" and the like can never be an id
const isId = (s: unknown) => typeof s === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]{0,39}$/.test(s) && s !== "constructor";
const rid = (p: string) => p + crypto.randomUUID().replace(/-/g, "").slice(0, 10);
const str = (v: unknown, max = 200) => String(v ?? "").trim().slice(0, max);
// text shown on other people's screens: the app escapes it anyway, this keeps markup characters out of storage too
const clean = (v: unknown, max = 200) => str(String(v ?? "").replace(/[<>"`\u0000-\u001f]/g, ""), max);
const PHOTO = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+={0,2}$/;
function pubStudent(st: any) { const { code: _c, parent: _p, tot: _t, noad: _n, stay: _s, pb: _b, ...r } = st; return r; }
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
  const priv = p && (p.r === "rahbar" || p.r === "ustoz");
  // everyone gets the last 60 days, filtered in the database (owner 2026-12-17, T11-A / К35: teachers too; older days stay
  // in the database and in the daily copy, they are only not sent to the phone)
  const from = p && p.r === "rahbar" ? "" : addDaysStr(todayBishkek(), -60);
  const [groups, students, marks, daymeta, settings] = await Promise.all([all(C(m, "groups")), all(C(m, "students")), from ? marksSince(C(m, "marks"), from) : all(C(m, "marks")), all(C(m, "days")), all(C(m, "settings"))]);
  if (!Object.keys(groups).length) {
    groups.gb = { name: "Ётоқда қоладиганлар", kind: "b", teachers: [] };
    groups.gd = { name: "Келиб кетадиганлар", kind: "d", teachers: [] };
    await put(C(m, "groups"), "gb", groups.gb); await put(C(m, "groups"), "gd", groups.gd);
  }
  const st: Record<string, any> = {};
  for (const id in students) st[id] = priv ? students[id] : pubStudent(students[id]);
  // the owner chose (2026-12-10) that the standing screen keeps showing every child as before; only what no screen
  // shows is held back: other children's "seen" ticks, and the topic / homework of groups that are not the parent's
  const own = new Set<string>(p && p.r === "ota-ona" ? (p.s || []) : []);
  const ownG = new Set<string>([...own].map((x) => students[x] && students[x].gid).filter(Boolean));
  const days: Record<string, any> = {};
  for (const id in daymeta) { const d = daymeta[id]; if (from && d.date < from) continue; days[id] = priv || ownG.has(d.gid) ? { ...d, rows: {} } : { gid: d.gid, date: d.date, topic: "", hw: "", rows: {} }; }
  for (const mid in marks) {
    const m = marks[mid]; const s = students[m.sid]; if (!s) continue;
    if (from && m.date < from) continue;
    const did = s.gid + "_" + m.date;
    if (!days[did]) days[did] = { gid: s.gid, date: m.date, topic: "", hw: "", rows: {} };
    const { sid: _s, date: _d, nk: _n, tl: _t, pa: _p, pn: _w, ops: _o, ...row } = m;
    // a teacher's note reaches only that child's parents and the teachers
    if (!priv) { delete row.by; delete row.at; delete row.nt; delete row.rt; delete row.v; delete row.dn; if (!own.has(m.sid)) { delete row.seen; delete row.izar; delete row.izqu; } }
    days[did].rows[m.sid] = row;
  }
  return { groups, students: st, days, settings, madrasa: priv ? { name: md.name, code: md.code, teacher: md.teacher } : { name: md.name } };
}

// ---------- lesson numbers and grades ----------
// One source for every number. A day's mark keeps which lessons were taken: from af[book], ab[book] lessons in a row, and
// the grade bg[book] ("y" яхши, "h" чала, "n" топширолмади); for the Quran a list qp of [sura, first line, last line] and
// the grade qu. rt[book] / rt.qu = when that part of the mark was put. The student keeps only the starting point of each
// book: tot[book] = { n lessons done, t when, by who corrected it, ok confirmed } (the Quran: { s, l } = sura and lines
// done in it). How far the child is = the furthest "яхши" put after that point, never less than the point itself. It is
// worked out again from the marks after every change and stored in lesson / lesson2 / qline / fin, where every version of
// the app reads it. So filling in an earlier day or removing a mark never moves the numbers of the other marks.
// ar, arn, arx, qs, ql, qun, qux are kept as before, for the iPhone app that still carries the older page.
async function marksOf(m: string, sid: string) {
  const { data, error } = await sb.from("kv").select("id,data").eq("coll", C(m, "marks")).like("id", sid + "_%").order("id").range(0, 1999);
  if (error) throw error;
  return (data || []).map((x: any) => x.data).filter((d: any) => d && d.sid === sid && d.date);
}
const GR = ["y", "h", "n"];
const int = (v: unknown) => { const n = Math.floor(Number(v)); return isFinite(n) ? n : 0; };
const QSUM: number[] = [0]; for (const x of QL) QSUM.push(QSUM[QSUM.length - 1] + x);
const QTOT = QSUM[114];
/* a place in the Quran as one number, counted in the child's own direction (1 → 114, or 114 → 1), and back */
const qNum = (su: number, ln: number, rev: boolean) => (rev ? QTOT - QSUM[su] : QSUM[su - 1]) + ln;
function qAt(p: number, rev: boolean): [number, number] {
  for (let i = 1; i <= 114; i++) { const su = rev ? 115 - i : i, a = qNum(su, 0, rev); if (p < a + QL[su - 1]) return [su, Math.max(0, p - a)]; }
  return rev ? [1, QL[0]] : [114, QL[113]];
}
const slotOf = (st: any, bn: number) => (st.book || 1) === bn ? 1 : st.book2 === bn ? 2 : 0;
const arBooksOf = (st: any): number[] => [st.book || 1, st.book2].filter((x) => x && x !== QB);
async function maxes(m: string): Promise<(bn: number) => number> {
  const s = await get(C(m, "settings"), "books"), l = (s && s.list) || [];
  return (bn) => { const x = l[bn - 1]; return x && x.lessons !== undefined && x.lessons !== null && x.lessons !== "" ? Number(x.lessons) || 0 : (BOOKS[bn - 1] || ["", 0])[1]; };
}
/* the starting point of a book that has none yet: where the child stands now */
function base0(st: any, bn: number, max: number) {
  const two = slotOf(st, bn) === 2, ls = Math.max(1, (two ? st.lesson2 : st.lesson) || 1);
  if (bn === QB) { const su = Math.min(114, ls); return { s: su, l: Math.max(0, Math.min(QL[su - 1], st.qline || 0)), t: 0 }; }
  return { n: (two ? st.fin2 : st.fin1) === bn ? max || ls : ls - 1, t: 0 };
}
/* lesson / lesson2 / qline / fin1 / fin2 worked out from the starting points and the marks */
function setPlace(st: any, marks: any[], maxOf: (bn: number) => number) {
  for (const slot of [1, 2]) {
    const bn = slot === 2 ? st.book2 : st.book || 1; if (!bn) continue;
    const lf = slot === 2 ? "lesson2" : "lesson", ff = slot === 2 ? "fin2" : "fin1", max = maxOf(bn);
    st.tot = st.tot || {}; const b = st.tot[bn] || (st.tot[bn] = base0(st, bn, max));
    if (bn === QB) {
      const rev = st.qdir === "rev"; let p = qNum(b.s, b.l, rev);
      for (const r of marks) if (r.qu === "y" && Array.isArray(r.qp) && r.rt && r.rt.qu > b.t) for (const x of r.qp) p = Math.max(p, qNum(x[0], x[2], rev));
      const [su, ln] = qAt(p, rev); st[lf] = su; if (ln) st.qline = ln; else delete st.qline;
      continue;
    }
    let n = b.n;
    for (const r of marks) if (r.bg && r.bg[bn] === "y" && r.rt && r.rt[bn] > b.t) n = Math.max(n, r.af[bn] + r.ab[bn] - 1);
    // a book with a known number of lessons ends (fin1 / fin2 = the finished book's number); no lessons are made up past it
    if (max && n >= max) { st[ff] = bn; st[lf] = max; } else { if (st[ff] === bn) delete st[ff]; st[lf] = n + 1; }
  }
}
/* bring the student's place up to date; fn may change the starting points first (undefined = leave the student as he is) */
async function place(m: string, sid: string, fn?: (st: any, maxOf: (bn: number) => number, marks: any[]) => any) {
  const maxOf = await maxes(m);
  for (let i = 0; i < 6; i++) {
    const sv = await getV(C(m, "students"), sid); if (!sv.d) return null;
    // the marks are read after the student: if another phone changes either meanwhile, the write below is refused and all is read again
    const marks = await marksOf(m, sid), st = JSON.parse(JSON.stringify(sv.d));
    setPlace(st, [], maxOf); if (fn && fn(st, maxOf, marks) === undefined) return sv.d;
    setPlace(st, marks, maxOf);
    if (JSON.stringify(st) === JSON.stringify(sv.d) || (await cas(C(m, "students"), sid, st, sv.v))) return st;
  }
  throw new Error("busy place");
}
/* n lines on from a place, as a list of [sura, first line, last line] */
function qSpan(su: number, ln: number, n: number, rev: boolean) {
  const out: number[][] = []; let p = qNum(su, ln, rev); const end = Math.min(QTOT, p + n);
  while (p < end && out.length < 114) { const [s, l] = qAt(p, rev), k = Math.min(QL[s - 1] - l, end - p); out.push([s, l + 1, l + k]); p += k; }
  return out;
}
/* the list of suras a phone sent: real suras, real lines, each sura once */
function cleanQp(v: unknown) {
  const seen = new Set<number>(), out: number[][] = [];
  for (const x of Array.isArray(v) ? v.slice(0, 114) : []) {
    const su = int(x && x[0]); if (su < 1 || su > 114 || seen.has(su)) continue;
    const a = Math.max(1, Math.min(QL[su - 1], int(x[1]) || 1)), b = Math.max(a, Math.min(QL[su - 1], int(x[2]) || QL[su - 1]));
    seen.add(su); out.push([su, a, b]);
  }
  return out;
}
const qLines = (qp: any) => (Array.isArray(qp) ? qp : []).reduce((s: number, x: number[]) => s + x[2] - x[1] + 1, 0);
/* a correction is later than every mark it covers, a mark later than the starting point it is put after (two servers' clocks may differ) */
const afterMarks = (marks: any[], bn: number) => marks.reduce((t, r) => Math.max(t, (r.rt && r.rt[bn === QB ? "qu" : bn]) || 0), Date.now());
/* put the changed lesson part of a mark into its full form. now2 = the patch came from the new page (grades and numbers);
   otherwise it is the older page's way («how many lessons», handed in or not): «топширди» becomes «яхши», the lessons
   start right after the ones already done, and «топширмади» stays "n" */
function shape(r: any, was: any, patch: any, st: any, maxOf: (bn: number) => number, now2: boolean) {
  const t = Object.values(st.tot || {}).reduce((x: number, b: any) => Math.max(x, (b.t || 0) + 1), Date.now()), rt: Record<string, number> = { ...(r.rt || {}) };
  if (["ar", "arn", "arx", "ab", "af", "bg"].some((f) => f in patch)) {
    const next = (bn: number) => { const max = maxOf(bn), sl = slotOf(st, bn); if (!sl) return 1; const fin = (sl === 2 ? st.fin2 : st.fin1) === bn; const n = (sl === 2 ? st.lesson2 : st.lesson) || 1; return fin ? max || n : n; };
    const bg: Record<string, string> = {}, ab: Record<string, number> = {}, af: Record<string, number> = {};
    if (now2) {
      const g = patch.bg || {}, sn = patch.ab || {}, sf = patch.af || {};
      for (const k of Object.keys(g).slice(0, 4)) {
        const bn = int(k); if (bn < 1 || bn >= QB || !GR.includes(g[k])) continue;
        const max = maxOf(bn); let f = int(sf[k]), n = Math.min(99, int(sn[k])); if (f < 1 || f > 999) f = next(bn); if (n < 1) n = 1;
        if (max) { f = Math.min(f, max); n = Math.min(n, max - f + 1); }
        bg[bn] = g[k]; af[bn] = f; ab[bn] = n;
      }
    } else if (r.ar === "y") {
      const src: Record<string, number> = r.ab || { [arBooksOf(st)[0] || 1]: r.arn || 1 };
      for (const k of Object.keys(src)) {
        const bn = int(k); if (bn >= QB) continue;
        bg[bn] = "y"; ab[bn] = src[k];
        // the same day's lessons only got longer or shorter: they start where they started
        af[bn] = was && was.ar === "y" && was.ab && was.ab[bn] && was.af && was.af[bn] ? was.af[bn] : next(bn);
      }
    }
    const ks = Object.keys(bg);
    for (const f of ["bg", "ab", "af"]) delete r[f];
    if (ks.length) {
      r.bg = bg; r.ab = ab; r.af = af;
      const gs = ks.map((k) => bg[k]); r.ar = gs.every((x) => x === "y") ? "y" : gs.every((x) => x === "n") ? "n" : "h";
      const sum = ks.reduce((s, k) => s + ab[k], 0); delete r.arn; delete r.arx; if (r.ar === "y") r.arn = Math.min(99, sum); if (r.ar === "n") r.arx = Math.min(99, sum);
    } else if (now2) { delete r.ar; delete r.arn; delete r.arx; }
    for (const k of Object.keys(rt)) if (k !== "qu" && !bg[k]) delete rt[k];
    for (const k of ks) if (!rt[k] || !was || !was.bg || was.bg[k] !== bg[k] || was.af[k] !== af[k] || was.ab[k] !== ab[k]) rt[k] = t;
  }
  if (["qu", "qun", "qux", "qs", "ql", "qp"].some((f) => f in patch)) {
    const rev = st.qdir === "rev", sl = slotOf(st, QB), at = (): [number, number] => sl ? [Math.max(1, Math.min(114, (sl === 2 ? st.lesson2 : st.lesson) || 1)), st.qline || 0] : [1, 0];
    let qp: number[][] = [];
    if (now2) { qp = r.qu ? cleanQp(patch.qp) : []; if (r.qu && !qp.length) qp = qSpan(...at(), 1, rev); }
    else if (r.qu === "y" && (sl || r.qs)) {
      const same = was && was.qu === "y" && was.qs; const [su, ln] = same ? [was.qs, was.ql || 0] : sl ? at() : [r.qs, r.ql || 0];
      qp = qSpan(su, ln, r.qun || 1, rev);
    }
    for (const f of ["qp", "qs", "ql"]) delete r[f];
    if (now2) { delete r.qun; delete r.qux; }
    if (qp.length) {
      r.qp = qp; r.qs = qp[0][0]; r.ql = qp[0][1] - 1;
      if (now2 && r.qu === "y") r.qun = qLines(qp); if (now2 && r.qu === "n") r.qux = qLines(qp);
      if (!rt.qu || !was || was.qu !== r.qu || JSON.stringify(was.qp) !== JSON.stringify(qp)) rt.qu = t;
    } else delete rt.qu;
  }
  delete r.rt; if (Object.keys(rt).length) r.rt = rt;
}
/* a mark put before this way of counting is part of the starting point. When such a mark is removed or changed and it was
   the last one, the starting point goes back to before it (a number a teacher corrected by hand is never touched) */
function undoOld(st: any, was: any, r: any, maxOf: (bn: number) => number) {
  if (!was) return;
  if (was.ar === "y" && was.ab && was.af && !was.bg) for (const k of Object.keys(was.ab)) {
    const bn = int(k), b = st.tot && st.tot[bn], f = was.af[bn], to = f + was.ab[bn] - 1, max = maxOf(bn);
    if (!b || b.by || !f || (r.ar === "y" && r.ab && r.ab[bn] === was.ab[bn] && r.af && r.af[bn] === f)) continue;
    if (b.n === to || (max && b.n === max && to >= max)) b.n = f - 1;
  }
  const b = st.tot && st.tot[QB], rev = st.qdir === "rev";
  if (b && !b.by && was.qu === "y" && was.qs && !was.qp && !(r.qu === "y" && r.qs === was.qs && r.ql === was.ql && r.qun === was.qun)) {
    const a = qNum(was.qs, was.ql || 0, rev); if (qNum(b.s, b.l, rev) === Math.min(QTOT, a + (was.qun || 1))) { const [su, ln] = qAt(a, rev); b.s = su; b.l = ln; }
  }
}

/* the subjects a student has: Arabic when one of the books is not the Quran, the Quran when one of them is */
function subjectsOf(st: any): string[] {
  const bk = [st.book || 1, st.book2].filter((x) => x), o: string[] = [];
  if (bk.some((x) => x !== QB)) o.push("ar");
  if (bk.some((x) => x === QB)) o.push("qu");
  return o.length ? o : ["ar"];
}

/* notices waiting a little, kept per madrasa: "absent" (when ABSENT_WAIT is on) and, from the new page, the day's lessons:
   the teacher first puts the grade and then maybe a note, so the one notice goes out when he moves on to the next child
   ("mark.done") or NOTE_MS after his last change */
const WAIT_MS = 120000, NOTE_MS = 90000;
// for now the owner wants "absent" to reach the parent at once; set to true to bring back the 2-minute wait
const ABSENT_WAIT = false;
async function addPending(m: string, id: string) {
  await upd("sys", "pend:" + m, (x) => { const l: string[] = (x && x.ids) || []; return l.includes(id) ? undefined : { ids: [...l, id].slice(-500) }; });
}
async function flushPending(m: string) {
  const rec = await get("sys", "pend:" + m); const l: string[] = (rec && rec.ids) || []; if (!l.length) return;
  const gone: string[] = [];
  for (const id of l) {
    const r = await get(C(m, "marks"), id);
    if (r && r.pn) { if (Date.now() - r.pn < NOTE_MS) continue; await sendWaiting(m, id); gone.push(id); continue; }
    if (!r || !r.pa) { gone.push(id); continue; }                       // corrected meanwhile, or already sent
    if (Date.now() - r.pa < WAIT_MS) continue;
    gone.push(id); delete r.pa;
    await put(C(m, "marks"), id, r);
    if (r.a === "a" && r.nk !== "a" && r.date === todayBishkek()) { try { await notify(m, r.sid, r, "a"); } catch (e) { console.error("notify", e); } }
  }
  if (gone.length) await upd("sys", "pend:" + m, (x) => { const c: string[] = (x && x.ids) || [], k = c.filter((y) => !gone.includes(y)); return k.length === c.length ? undefined : { ids: k }; });
}
/* what the parent is told about, in short: the notice goes out once for each such state */
const sigOf = (r: any, st: any) => { const sj = subjectsOf(st); return r.a === "a" ? "a" : r.a && sj.every((k) => r[k]) ? r.a + sj.map((k) => r[k]).join("") : ""; };
/* Days marked on page 18 and later («Тайёр»): dn = 0 while the child is not finished, or the time «Тайёр» was pressed.
   tl = what the parent has been told already, piece by piece: a, qu, and every Arabic book by its number (ar on days
   without books). Only pieces that are new or changed are told, so no grade goes out twice. */
const byPiece = (r: any) => r.dn !== undefined || !!r.tl;
const marked = (r: any) => !!(r && (r.a || r.ar || r.qu));
function piecesOf(r: any): Record<string, string> {
  if (r.a === "a") return {};
  const o: Record<string, string> = {};
  if (r.bg) for (const b in r.bg) o[b] = r.bg[b]; else if (r.ar) o.ar = r.ar;
  if (r.qu) o.qu = r.qu;
  return o;
}
function toldOf(r: any, st: any): Record<string, string> {
  if (r.tl) return r.tl;
  if (!r.nk) return {};
  // told by the way before this one (nk = attendance and one letter for each subject)
  const o: Record<string, string> = { a: r.nk[0] }, p = piecesOf(r);
  subjectsOf(st).forEach((k, i) => { const g = r.nk[i + 1]; if (g) for (const u in p) if ((u === "qu") === (k === "qu")) o[u] = r[k] === g ? p[u] : g; });
  return o;
}
/* what is still to be told: { a: attendance changed, p: pieces, was: the parent was told something about it before } */
function newsOf(r: any, st: any) {
  const t = toldOf(r, st), p = piecesOf(r), l = Object.keys(p).filter((u) => t[u] !== p[u]);
  const aNew = !!r.a && t.a !== r.a;
  if (!(r.a && (r.a === "a" ? aNew : l.length || (t.a && aNew)))) return null;
  return { a: aNew, p: l, chg: !aNew && l.every((u) => !!t[u]), tl: { ...t, a: r.a, ...p } };
}
/* the waiting notice of one day: whoever takes the "waiting" mark off the row sends it, so it never goes out twice */
async function sendWaiting(m: string, id: string) {
  const cur = await get(C(m, "marks"), id); if (!cur || !cur.pn) return;
  const st = await get(C(m, "students"), cur.sid); let row: any = null, sig = "", news: any = null;
  await upd(C(m, "marks"), id, (x) => {
    row = null; news = null; if (!x || !x.pn) return undefined;
    delete x.pn; sig = st ? sigOf(x, st) : ""; if (!sig || x.date !== todayBishkek()) return x;
    if (byPiece(x)) { news = newsOf(x, st); if (news) { row = JSON.parse(JSON.stringify(x)); x.tl = news.tl; } }
    else if (sig !== x.nk) row = x;
    return x;
  });
  if (!row) return;
  if (news) { await tell(m, id, row, news); await bumpRev(m); return; }
  try { await notify(m, row.sid, row, sig); }
  catch (e) { console.error("notify", e); await upd(C(m, "marks"), id, (x) => x ? { ...x, pn: Date.now() } : undefined); await addPending(m, id); }
  await bumpRev(m);
}
/* send what was just taken for telling (tl is already written on the day, so another phone does not send it too);
   when sending breaks down, tl goes back to what it was and the notice waits again */
async function tell(m: string, id: string, row: any, news: any) {
  try { return await notify(m, row.sid, row, undefined, news); }
  catch (e) {
    console.error("notify", e);
    await upd(C(m, "marks"), id, (x) => { if (!x) return undefined; if (JSON.stringify(x.tl) === JSON.stringify(news.tl)) { if (row.tl) x.tl = row.tl; else delete x.tl; } x.pn = Date.now(); return x; });
    await addPending(m, id); return null;
  }
}
/* «Тайёр»: the child is finished for this day. Grades put so far are told at once, without waiting for the other subject */
async function finish(m: string, b: any): Promise<any> {
  const id = b.sid + "_" + b.date, st = await get(C(m, "students"), b.sid); if (!st) return { error: "bad" };
  let row: any = null, news: any = null, empty = false;
  await upd(C(m, "marks"), id, (x) => {
    row = news = null; empty = !marked(x); if (empty) return undefined;
    if (!x.a) x.a = "p";
    x.dn = Date.now(); delete x.pn; const by = clean(b.by, 40); if (by) x.by = by;
    if (x.date === todayBishkek()) { news = newsOf(x, st); if (news) { row = JSON.parse(JSON.stringify(x)); x.tl = news.tl; } }
    return x;
  });
  if (empty) return { error: "empty" };
  let will = false; const rvx = await bumpRev(m);
  if (news) {
    will = Object.values(await all(C(m, "push"))).some((s: any) => (s.sids || []).includes(b.sid));
    // the phone gets its answer after 1.5 seconds at the latest; a slow push service goes on in the background
    const job = tell(m, id, row, news).then(() => bumpRev(m)), er = (globalThis as any).EdgeRuntime;
    if (er && er.waitUntil) { er.waitUntil(job.catch(() => {})); await Promise.race([job.catch(() => {}), new Promise((ok) => setTimeout(ok, 1500))]); return { ok: true, will, row: teacherRow(await get(C(m, "marks"), id)) }; }
    await job; return { ok: true, will, row: teacherRow(await get(C(m, "marks"), id)) };
  }
  return { ok: true, will, rv: rvx, gid: st.gid, row: teacherRow(await get(C(m, "marks"), id)) };
}
/* send the waiting notice once its time is up, even if no phone asks the server in the meantime */
function laterFlush(m: string, ms = WAIT_MS) {
  const er = (globalThis as any).EdgeRuntime;
  if (er && er.waitUntil) er.waitUntil(new Promise((ok) => setTimeout(ok, ms + 3000)).then(() => flushPending(m)).catch(() => {}));
}

/* a copy of the madrasa's data (without photos) once a day, kept 30 days; only the owner can bring one back */
async function dailyBackup(m: string) {
  await oilaDaily();        // the families («Менинг оилам») are copied once a day too, whichever madrasa opens first
  const day = todayBishkek(), mark = await get("sys", "bk:" + m);
  if (mark && mark.day === day) return;
  const [groups, students, marks, days, settings, madrasa, oylik] = await Promise.all([all(C(m, "groups")), all(C(m, "students")), all(C(m, "marks")), all(C(m, "days")), all(C(m, "settings")), get("madrasa", m), all(C(m, "oylik"))]);
  const st: Record<string, any> = {}; for (const id in students) { const { photo: _p, ...x } = students[id]; st[id] = x; }
  await put("backup:" + m, day, { day, madrasa, groups, students: st, marks, days, settings, oylik });
  // "done today" is written only after the copy is stored, so a failed day is tried again on the next check
  await put("sys", "bk:" + m, { day });
  const old = await all("backup:" + m), cut = addDaysStr(day, -30);
  for (const id of Object.keys(old)) if (id < cut) await del("backup:" + m, id);
  // wrong-code counters older than a day are not needed any more
  const { error } = await sb.from("kv").delete().eq("coll", "fails").lt("updated_at", new Date(Date.now() - 864e5).toISOString());
  if (error) throw error;
}

/* one notice to one phone; a phone that is gone for good is taken off the list */
async function pushOne(m: string, id: string, s: any, title: string, body: string, tag: string, urgent: boolean, k: any): Promise<boolean> {
  if (s.apns) {
    const r = await apnsSend(s.apns.t, s.apns.e, title, body, tag, urgent);
    if (r.ok) { if (r.env !== s.apns.e) await upd(C(m, "push"), id, (x) => x && x.apns ? { ...x, apns: { ...x.apns, e: r.env } } : undefined); return true; }
    console.log("apns failed", r.why);
    if (r.gone) await del(C(m, "push"), id);
    return false;
  }
  try {
    await webpush.sendNotification(s.sub, JSON.stringify({ title, body, url: SITE }), {
      vapidDetails: { subject: SITE, publicKey: k.pub, privateKey: k.priv }, TTL: 6 * 3600,
      urgency: urgent ? "high" : "normal", timeout: 8000,
    });
    return true;
  } catch (e: any) {
    console.log("push failed", e && e.statusCode, String((e && e.body) || (e && e.message) || "").slice(0, 120));
    if (e && (e.statusCode === 404 || e.statusCode === 410)) await del(C(m, "push"), id);
    return false;
  }
}
/* the lesson, the grade and the teacher's note, for a day marked on the new page */
const GW: Record<string, string> = { y: "яхши", h: "чала", n: "топширолмади" };
function lessonText(r: any, k: string, names: (bn: number) => string, only?: string[]) {
  const nt = r["iz" + k] ? ` Изоҳ: «${r["iz" + k]}».` : "";
  if (k === "ar") return " " + (r.bg ? Object.keys(r.bg).filter((b) => !only || only.includes(b)).map((b) => { const f = r.af[b], to = f + r.ab[b] - 1; return `${names(Number(b))}: ${f === to ? f : f + "–" + to}-дарс, ${GW[r.bg[b]]}.`; }).join(" ") : `Араб тили: ${GW[r.ar]}.`) + nt;
  const q = r.qp || [], one = q.length === 1 ? q[0] : null;
  const what = one ? `${one[0]}-сура${one[1] === 1 && one[2] === QL[one[0] - 1] ? "" : `, ${one[1] === one[2] ? one[1] : one[1] + "–" + one[2]}-қатор`}, ` : q.length ? `${q.length} та сура (${q.length < 4 ? q.map((x: number[]) => x[0]).join(", ") : q[0][0] + "–" + q[q.length - 1][0]}), ` : "";
  return ` Қуръон: ${what}${GW[r.qu]}.${nt}`;
}
/* nk = the "already told" mark: stored only after the notices went out, so a failure is retried by the next mark */
async function notify(m: string, sid: string, row: any, nk?: string, news?: any) {
  const st = await get(C(m, "students"), sid); if (!st) return;
  const k = await keys(), bl = ((await get(C(m, "settings"), "books")) || {}).list || [], names = (bn: number) => (bl[bn - 1] && bl[bn - 1].name) || (BOOKS[bn - 1] || ["Китоб"])[0];
  // owner 2026-12-22: a phone that follows one child gets «Фарзандингиз» (no name on the lock screen);
  // a phone that follows two or more children still gets the name, so the parent knows which child it is
  const les = (k: string, only?: string[]) => row.v === 2 ? lessonText(row, k, names, only) : ` ${k === "ar" ? "Араб тили" : "Қуръон"}: ${row[k] === "y" ? "топширди" : "топширмади"}.`;
  const text = (who: string) => news && row.a !== "a"
    ? (news.a ? `${who} дарсга ${row.a === "l" ? "кечикиб келди" : "келди"}.` : `${who}нинг ${news.chg ? "баҳоси ўзгарди" : "бугунги дарси"}.`) + (news.p.some((u: string) => u !== "qu") ? les("ar", news.p) : "") + (news.p.includes("qu") ? les("qu") : "")
    : row.a === "a"
    ? `${who} бугун дарсга келмади.`
    : `${who} дарсга ${row.a === "l" ? "кечикиб келди" : "келди"}.` + subjectsOf(st).map((k) => les(k)).join("");
  const subs = await all(C(m, "push"));
  let sent = 0, failed = 0;
  const mine = Object.entries(subs).filter(([, s]) => (s.sids || []).includes(sid));
  await Promise.all(mine.map(async ([id, s]) => {
    const body = text((s.sids || []).length > 1 ? st.name : "Фарзандингиз");
    if (await pushOne(m, id, s, "Кундалик", body, sid, row.a === "a", k)) sent++; else failed++;
  }));
  // what happened is kept on the day, so teachers can see whether the parent was reached
  await upd(C(m, "marks"), sid + "_" + row.date, (r2) => { if (!r2) return undefined; r2.nt = { t: new Date().toISOString(), s: sent, f: failed }; if (nk) r2.nk = nk; return r2; });
  return { sent, failed };
}

// ---------- the month's rating ----------
// Score of a month = the average of its grades (яхши 10, чала 5, топширолмади 0) with one decimal; an absent day counts as
// "not handed in" for each of the child's subjects, as before; while an exam is being prepared only «яхши» counts.
// The page only shows what this returns; it does no counting of its own.
const M0 = "2027-01";                                   // the first month of this rating
const MN = ["Январь", "Февраль", "Март", "Апрель", "Май", "Июнь", "Июль", "Август", "Сентябрь", "Октябрь", "Ноябрь", "Декабрь"];
const isMonth = (s: unknown) => typeof s === "string" && /^20\d\d-(0[1-9]|1[0-2])$/.test(s);
const prevMonth = (ym: string) => addDaysStr(ym + "-01", -1).slice(0, 7);
const MIN_G = 10;
const BALL: Record<string, number> = { y: 10, h: 5, n: 0 };
function monthRows(ym: string, students: Record<string, any>, marks: any[]) {
  const by: Record<string, any[]> = {};
  for (const r of marks) if (r && students[r.sid] && r.date.slice(0, 7) <= ym) (by[r.sid] = by[r.sid] || []).push(r);
  const rows = Object.keys(students).map((sid) => {
    const st = students[sid], sj = subjectsOf(st), l = (by[sid] || []).sort((a, b) => a.date < b.date ? -1 : 1);
    let sum = 0, n = 0, g = 0, les = 0, ds = 0, came = 0, all = 0; const ex: Record<string, string> = {};
    for (const r of l) {
      // an exam is on: from "start" until it is passed, each book by itself (older days do not say the book: "?")
      const now: Record<string, string> = r.exb || (r.ex ? { "?": r.ex } : {}); if (r.exb) delete ex["?"];
      const free = Object.keys({ ...ex, ...now }).some((k) => now[k] ? now[k] === "start" : ex[k] === "start" || ex[k] === "fail" || ex[k] === "refail");
      Object.assign(ex, now);
      if (r.date.slice(0, 7) !== ym) continue;
      if (r.a) { all++; if (r.a !== "a") came++; }
      if (r.a === "a") { if (!free) { n += sj.length; ds += sj.length; } continue; }
      for (const k of ["ar", "qu"]) {
        const gs: string[] = (r[k] ? (k === "ar" && r.bg ? Object.values(r.bg) as string[] : [r[k]]) : []).filter((x) => BALL[x] !== undefined && (!free || x === "y"));
        if (!gs.length) continue;
        ds++; for (const x of gs) { sum += BALL[x]; n++; g++; }
        if (k === "ar") { if (r.bg) { for (const b in r.bg) if (r.bg[b] === "y") les += r.ab[b]; } else if (r.ar === "y") les += r.arn || 1; }
        else if (r.qu === "y") les += Math.max(1, Math.ceil((r.qun || 1) / 15));
      }
    }
    return { s: sid, b: n ? Math.round(sum / n * 10) / 10 : 0, g, les, at: all ? Math.round(came / all * 1000) / 1000 : 0, w: ds / sj.length, few: false };
  });
  // fewer marks than half of the group's average: no place in the list («белгиси кам»)
  const gr: Record<string, number[]> = {};
  for (const r of rows) (gr[students[r.s].gid] = gr[students[r.s].gid] || []).push(r.w);
  for (const r of rows) { const x = gr[students[r.s].gid]; r.few = !r.w || r.w < x.reduce((a, b) => a + b, 0) / x.length / 2; }
  const nm = (r: any) => String(students[r.s].name || "");
  return rows.sort((a, b) => Number(a.few) - Number(b.few) || b.b - a.b || b.les - a.les || b.at - a.at || nm(a).localeCompare(nm(b), "uz")).map(({ w: _w, ...r }) => r);
}
/* the best student: the first in the list with at least MIN_G graded lessons; "grown most" needs that many in both months */
const winOf = (rows: any[]) => rows.find((r) => !r.few && r.g >= MIN_G) || null;
function upOf(rows: any[], old: any[]) {
  let best: any = null;
  for (const r of rows) { const o = old.find((x) => x.s === r.s); if (!o || r.g < MIN_G || o.g < MIN_G) continue; const d = Math.round((r.b - o.b) * 10) / 10; if (d > 0 && (!best || d > best.d)) best = { s: r.s, d }; }
  return best;
}
/* a child marked "not to be announced" (noad) keeps the place in the list, but is never the best student or the one grown most: the next one is */
const picks = (rows: any[], old: any[], st: Record<string, any>) => { const l = rows.filter((r) => st[r.s] && !st[r.s].noad), w = winOf(l); return { win: w ? { s: w.s, b: w.b } : null, up: upOf(l, old) }; };
async function monthOf(m: string, ym: string, students?: Record<string, any>) {
  const kept = await get(C(m, "oylik"), ym), st = students || (await all(C(m, "students")));
  if (kept) return { ...kept, rows: kept.rows.filter((r: any) => st[r.s]) };
  const calc = async (x: string) => monthRows(x, st, Object.values(await marksSince(C(m, "marks"), addDaysStr(x + "-01", -60))));
  const rows = await calc(ym), pm = prevMonth(ym);
  const old = pm >= M0 ? ((await get(C(m, "oylik"), pm)) || { rows: await calc(pm) }).rows : [];
  return { month: ym, rows, ...picks(rows, old, st) };
}
/* On the 1st, by day (from 09:00), the month before is closed: its list is kept as it is and one notice goes to every phone
   of the madrasa that has notices on. It starts with the first phone that asks the server that day. Each phone is taken
   with an "insert" before it is written to, so a run that was cut short goes on with the others and nobody gets two. */
const CLOSED: Record<string, boolean> = {};
async function closeMonth(m: string) {
  const now = new Date(Date.now() + 6 * 3600e3), ym = prevMonth(todayBishkek().slice(0, 7)), id = "oy:" + m + ":" + ym, claims = "oyx:" + m + ":" + ym;
  if (now.getUTCDate() > 7 || now.getUTCHours() < 9 || now.getUTCHours() >= 21 || ym < M0 || CLOSED[id]) return;
  const t = Date.now(), free = (x: any) => !x || (!x.done && !(x.run > t - 10 * 60000)); let mine = false;
  const cur = await get("sys", id); if (cur && cur.done) { CLOSED[id] = true; return; }
  await upd("sys", id, (x) => { mine = free(x); return mine ? { run: t } : undefined; });
  if (!mine) return;
  const students = await all(C(m, "students"));
  await cas(C(m, "oylik"), ym, { ...(await monthOf(m, ym, students)), at: t }, null);     // already kept by a cut-short run: that one stays
  const r = await get(C(m, "oylik"), ym), who = r.win && students[r.win.s]; let sent = 0, failed = 0;
  if (who) {
    const k = await keys(), subs = await all(C(m, "push")), title = MN[Number(ym.slice(5)) - 1] + " ойининг энг яхши ўқувчиси";
    await Promise.all(Object.entries(subs).map(async ([sid, s]) => { if (!(await cas(claims, sid, { t }, null))) return; if (await pushOne(m, sid, s, title, who.name + ". Табриклаймиз!", "oy", false, k)) sent++; else failed++; }));
  }
  await put("sys", id, { done: t, sent, failed }); CLOSED[id] = true;
  const { error } = await sb.from("kv").delete().eq("coll", claims); if (error) throw error;
  await bumpRev(m);
}
async function monthJob(m: string) {
  const job = closeMonth(m).catch((e) => console.error("month", e)), er = (globalThis as any).EdgeRuntime;
  if (er && er.waitUntil) er.waitUntil(job); else await job;
}

/* take a student off every notification subscription of the madrasa (code changed or student removed) */
async function dropPush(m: string, sid: string) {
  const subs = await all(C(m, "push"));
  for (const id in subs) {
    const s = subs[id], l = (s.sids || []) as string[];
    if (!l.includes(sid)) continue;
    const rest = l.filter((x) => x !== sid);
    if (rest.length) await put(C(m, "push"), id, { ...s, sids: rest }); else await del(C(m, "push"), id);
  }
}
// ---------- Apple notifications (the iPhone app) ----------
// The key, its id, the team and the app id come only from the server's secrets (Supabase → Edge Functions → Secrets):
// APNS_KEY_P8, APNS_KEY_ID, APNS_TEAM_ID, APNS_TOPIC. Without them iPhone notices are counted as not sent, nothing else changes.
const APNS_HOST = { p: "https://api.push.apple.com", s: "https://api.sandbox.push.apple.com" } as Record<string, string>;
const APNS_TOK = /^[0-9a-f]{64,200}$/;
let APJ: { t: number; jwt: string; kid: string } | null = null;
function apnsCfg() {
  const p8 = Deno.env.get("APNS_KEY_P8"), kid = Deno.env.get("APNS_KEY_ID"), team = Deno.env.get("APNS_TEAM_ID"), topic = Deno.env.get("APNS_TOPIC");
  return p8 && kid && team && topic && /BEGIN PRIVATE KEY/.test(p8) ? { p8, kid, team, topic } : null;
}
const apB64 = (u: Uint8Array) => btoa(String.fromCharCode(...u)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
// Apple wants a signed pass (JWT, ES256) renewed at most every 60 minutes and not more often than every 20: kept 40 minutes
async function apnsJwt(c: { p8: string; kid: string; team: string }) {
  if (APJ && APJ.kid === c.kid && Date.now() - APJ.t < 40 * 60e3) return APJ.jwt;
  const der = Uint8Array.from(atob(c.p8.replace(/-----[^-]+-----/g, "").replace(/\s+/g, "")), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const enc = new TextEncoder();
  const head = apB64(enc.encode(JSON.stringify({ alg: "ES256", kid: c.kid }))), claims = apB64(enc.encode(JSON.stringify({ iss: c.team, iat: Math.floor(Date.now() / 1000) })));
  const sig = new Uint8Array(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(head + "." + claims)));
  APJ = { t: Date.now(), jwt: head + "." + claims + "." + apB64(sig), kid: c.kid };
  return APJ.jwt;
}
/* one notice to one iPhone. The phone's token belongs either to Apple's real service (App Store, TestFlight) or to its
   test service (an app run from Xcode); a token sent to the wrong one is answered "BadDeviceToken", so the other is
   tried once and the one that worked is remembered. Answer: ok, gone (Apple says the token is dead), env that worked. */
async function apnsSend(tokn: string, env: string, title: string, body: string, sid: string, urgent: boolean) {
  const c = apnsCfg(); if (!c) return { ok: false, gone: false, env, why: "no-key" };
  const jwt = await apnsJwt(c);
  const payload = JSON.stringify({ aps: { alert: { title, body }, sound: "default", "thread-id": sid }, sid });
  const order = env === "s" ? ["s", "p"] : ["p", "s"];
  let why = "";
  for (const e of order) {
    const ctl = new AbortController(), tm = setTimeout(() => ctl.abort(), 8000);
    try {
      const r = await fetch(APNS_HOST[e] + "/3/device/" + tokn, {
        method: "POST", body: payload, signal: ctl.signal,
        headers: { authorization: "bearer " + jwt, "apns-topic": c.topic, "apns-push-type": "alert", "apns-priority": urgent ? "10" : "5",
          "apns-expiration": String(Math.floor(Date.now() / 1000) + 6 * 3600), "content-type": "application/json" },
      });
      if (r.status === 200) return { ok: true, gone: false, env: e, why: "" };
      let reason = ""; try { reason = String((await r.json()).reason || ""); } catch { /* no body */ }
      why = r.status + " " + reason;
      if (r.status === 410 || reason === "Unregistered") return { ok: false, gone: true, env: e, why };
      if (reason === "BadDeviceToken") continue;        // maybe the other service's token: try it
      if (r.status === 403 && /ProviderToken/.test(reason)) APJ = null;   // the pass went stale: make a new one next time
      return { ok: false, gone: false, env: e, why };
    } catch (x: any) { why = String((x && x.message) || x).slice(0, 80); return { ok: false, gone: false, env: e, why }; }
    finally { clearTimeout(tm); }
  }
  return { ok: false, gone: true, env, why };        // neither service knows this token
}
// only the browsers' own push services; anything else is refused (the server must not send requests to any address)
const PUSH_HOST = /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|[a-z0-9-]+\.notify\.windows\.com|web\.push\.apple\.com|[a-z0-9-]+\.push\.apple\.com)$/;
const MAX_PUSH = 6;
/* a browser's notification address: https, one of the push services above, keys of the right shape */
function subOk(sub: any): boolean {
  if (!sub || typeof sub.endpoint !== "string") return false;
  const e: string = sub.endpoint, kk = sub.keys;
  let u: URL | null = null; try { u = new URL(e); } catch { /* not an address */ }
  return !(!u || u.protocol !== "https:" || u.port || u.username || u.password || !PUSH_HOST.test(u.hostname) || e.length > 600
    || !kk || typeof kk.p256dh !== "string" || !/^[A-Za-z0-9_-]{20,120}$/.test(kk.p256dh) || typeof kk.auth !== "string" || !/^[A-Za-z0-9_-]{8,60}$/.test(kk.auth));
}

// ---------- «Менинг оилам»: the family part ----------
// Nothing to do with the madrasas: a mother marks her children's home lessons, the father (any number of phones) sees
// them and gets one notice per child. Everything lives in its own collections:
//   oila / <f>                 { dc: father's code, oc: mother's code, kids: [{ id, name, c }], created,
//                                ok: { v, t } the mother's consent: which text (O_OK) and when,
//                                dv, ov: how many times each code was renewed, dop, oop: the last renewal's one-time key }
//   oila_kod / <code>          { f, r: "dada" | "ona" }
//   oila_kun:<f> / <kid>_<day> { k, date, m: { q|h|a|n: "y"|"n" }, n: { q|h|a|n: note }, at, sg }
//   oila_push:<f> / <id>       { sub } or { apns }, v: the father's code it came with (dv)
//   oila_zaxira / <day>_<f>    { day, f, fam, days }: the daily copy, see oilaBackup
// The family pass is signed over "oila:" + body, so the madrasa part never accepts it and the family part never accepts
// a madrasa pass. A pass also carries the number of its code (dv / ov): once the mother renews a code, every phone that
// came in with the old one is out ("newcode") and gets no more notices.
const OL: [string, string][] = [["q", "Қуръон"], ["h", "Уй вазифаси"], ["a", "Араб тили"], ["n", "Намоз"]];
// the consent text the app shows now; a new text gets a new number
const O_OK = "1";
const O_KIDS = 12, O_PUSH = 10, O_TRIES = 10, O_NEW = 30, O_DAYS = 30;
const oVer = (fam: any, r: string): number => (r === "ona" ? fam.ov : fam.dv) || 0;
async function oToken(f: string, r: string, v: number) {
  const body = b64u(enc.encode(JSON.stringify({ f, r, v, exp: Date.now() + 180 * 864e5 })).buffer);
  return body + "." + (await hmac((await keys()).hmac, "oila:" + body));
}
async function oRead(t: unknown): Promise<any> {
  if (!t || typeof t !== "string") return null;
  const [body, sig] = t.split(".");
  if (!body || !sig || !same(await hmac((await keys()).hmac, "oila:" + body), sig)) return null;
  try { const p = JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))); return p.exp > Date.now() ? p : null; } catch { return null; }
}
/* a free 6-digit code, taken with "insert" so two families can never get the same one */
async function oCode(f: string, r: string) {
  for (let i = 0; i < 50; i++) { const c = digits(6); if (await cas("oila_kod", c, { f, r }, null)) return c; }
  throw new Error("no free code");
}
/* everything a family has. The family row itself goes last, so a deletion cut short can be run again */
async function oWipe(f: string, fam: any) {
  for (const coll of ["oila_kun:" + f, "oila_push:" + f]) { const { error } = await sb.from("kv").delete().eq("coll", coll); if (error) throw error; }
  for (const c of [fam.dc, fam.oc]) if (c) await del("oila_kod", c);
  await del("oila", f);
}
/* after a write: if the family (or the child) was deleted or the code renewed in the meantime, the row just written goes too */
async function oStill(f: string, coll: string, id: string, ok: (fam: any) => boolean) {
  const fam = await get("oila", f);
  if (fam && !fam.off && ok(fam)) return true;
  await del(coll, id); return false;
}
const oName = (v: unknown) => clean(v, 40).replace(/\s+/g, " ");
/* the notice: marked lessons in order with ✓ / ✗ and the first note (the rest are read in the app) */
function oText(m: any, n: any) {
  const on = OL.filter(([k]) => m[k]), first = on.find(([k]) => n[k]), q = (k: string) => first && first[0] === k ? ` «${n[k]}»` : "";
  if (on.length === OL.length && on.every(([k]) => m[k] === "y")) return "Тўрталасини ҳам бажарди ✓" + (first ? q(first[0]) : "");
  return on.map(([k, t]) => `${t} ${m[k] === "y" ? "✓" : "✗"}${q(k)}`).join(" · ");
}
async function oNotify(f: string, dv: number, kid: string, title: string, body: string) {
  const subs = Object.entries(await all("oila_push:" + f)).filter(([, s]) => (s.v || 0) === dv), k = await keys(), coll = "oila_push:" + f;
  let sent = 0;
  await Promise.all(subs.map(async ([id, s]) => {
    try {
      if (s.apns) {
        const r = await apnsSend(s.apns.t, s.apns.e, title, body, kid, true);
        if (r.ok) { sent++; if (r.env !== s.apns.e) await upd(coll, id, (x) => x && x.apns ? { ...x, apns: { ...x.apns, e: r.env } } : undefined); }
        else { console.log("oila apns failed", r.why); if (r.gone) await del(coll, id); }
        return;
      }
      await webpush.sendNotification(s.sub, JSON.stringify({ title, body, url: SITE }), { vapidDetails: { subject: SITE, publicKey: k.pub, privateKey: k.priv }, TTL: 6 * 3600, urgency: "high", timeout: 8000 });
      sent++;
    } catch (e: any) {
      console.log("oila push failed", e && e.statusCode);
      if (e && (e.statusCode === 404 || e.statusCode === 410)) await del(coll, id);
    }
  }));
  return { phones: subs.length, sent };
}
/* the families' daily copy, taken with the madrasas' one (dailyBackup) or on a family's first check of the day: one row
   for each family with its codes, children and marks, without the phones that get notices. Kept 30 days; a deleted
   family is not copied any more, so it is gone from the copies 30 days later too. */
const O_KEEP = 30;
async function oilaBackup() {
  const day = todayBishkek(), now = Date.now(); let mine = false;
  const free = (x: any) => !x || (x.day !== day && !(x.run > now - 10 * 60000));
  if (!free(await get("sys", "bk:oila"))) return;
  // one request does it; another may take over when this one has not finished in 10 minutes
  await upd("sys", "bk:oila", (x) => { mine = free(x); return mine ? { ...(x || {}), run: now } : undefined; });
  if (!mine) return;
  const { error } = await sb.from("kv").delete().eq("coll", "oila_zaxira").lt("id", addDaysStr(day, 1 - O_KEEP));
  if (error) throw error;
  const ids = Object.keys(await all("oila"));
  for (let i = 0; i < ids.length; i += 10) {
    await Promise.all(ids.slice(i, i + 10).map(async (f) => {
      const days = await all("oila_kun:" + f), fam = await get("oila", f);      // the family is read last: deleted meanwhile → no copy
      if (fam && !fam.off) await put("oila_zaxira", day + "_" + f, { day, f, fam, days });
    }));
  }
  await put("sys", "bk:oila", { day });      // only now: a copy cut short is taken again
}
/* on the real server the copy goes on after the answer, so nobody waits for it */
async function oilaDaily() {
  const job = oilaBackup().catch((e) => console.error("oila backup", e)), er = (globalThis as any).EdgeRuntime;
  if (er && er.waitUntil) er.waitUntil(job); else await job;
}
async function oila(a: string, b: any, ip: string): Promise<any> {
  if (a === "oila.new") {
    const names = (Array.isArray(b.kids) ? b.kids : []).map(oName).filter(Boolean).slice(0, O_KIDS);
    if (!names.length || typeof b.op !== "string" || !/^[A-Za-z0-9]{20,64}$/.test(b.op)) return { error: "bad" };
    if (b.ok !== O_OK) return { error: "consent" };      // no family without the parent's consent
    // the phone's one-time key decides the family's id: sent again after a network failure it opens the same family
    const f = "f" + (await hmac((await keys()).hmac, "oila-op:" + b.op)).replace(/[-_]/g, "x").slice(0, 24);
    let fam = await get("oila", f);
    if (!fam) {
      if ((await hit("oc:" + ip, 3600)) > O_NEW) return { error: "wait" };
      const dc = await oCode(f, "dada"), oc = await oCode(f, "ona");
      fam = { dc, oc, kids: names.map((name: string, c: number) => ({ id: rid("k"), name, c })), ok: { v: O_OK, t: Date.now() }, created: Date.now() };
      if (!(await cas("oila", f, fam, null))) { await del("oila_kod", dc); await del("oila_kod", oc); fam = await get("oila", f); }
    }
    if (!fam || fam.off) return { error: "bad" };
    return { token: await oToken(f, "ona", oVer(fam, "ona")), role: "ona", dc: fam.dc, oc: fam.oc };
  }
  if (a === "oila.login") {
    // Wrong codes per address: every try is counted before the code is checked and right ones are given back, so many
    // tries sent at once cannot slip through and signing in with one's own code does not clear the wrong ones.
    // Both counts belong to the same 15-minute slot. All addresses together have a brake too, as in the madrasa part.
    const slot = Math.floor(Date.now() / (WIN * 1000)), kt = "ot:" + slot + ":" + ip, ko = "oo:" + slot + ":" + ip;
    if ((await hit(kt)) - (await peek(ko)) > O_TRIES || (await peek("all:oila")) > BRAKE) return { error: "wait" };
    const code = str(b.code, 12), x = /^\d{6}$/.test(code) ? await get("oila_kod", code) : null, fam = x ? await get("oila", x.f) : null;
    // the family's own record decides: a renewed code is dead at once, even if its row is still there
    if (!fam || fam.off || (x.r === "ona" ? fam.oc : fam.dc) !== code) { await hit("all:oila"); return { error: "code" }; }
    await hit(ko);
    return { token: await oToken(x.f, x.r, oVer(fam, x.r)), role: x.r };
  }
  const p = await oRead(b.t); if (!p) return { error: "auth" };
  const f: string = p.f, fam = await get("oila", f); if (!fam) return { error: "auth" };
  const mother = p.r === "ona", days = "oila_kun:" + f, push = "oila_push:" + f, today = todayBishkek();
  if (a === "oila.del") {
    if (!mother) return { error: "auth" };
    if ((p.v || 0) !== oVer(fam, "ona")) return { error: "newcode" };
    await upd("oila", f, (x) => x ? { ...x, off: true } : undefined);     // from here on nobody can write into it
    await oWipe(f, fam);
    return { ok: true };
  }
  if (fam.off) return { error: "auth" };

  if (a === "oila.code") {                     // the mother renews the father's code or her own
    const r = b.r === "ona" ? "ona" : b.r === "dada" ? "dada" : "", K = r === "ona" ? ["oc", "ov", "oop"] : ["dc", "dv", "dop"];
    if (!mother) return { error: "auth" };
    if (!r || typeof b.op !== "string" || !/^[A-Za-z0-9]{20,64}$/.test(b.op)) return { error: "bad" };
    const op = await hmac((await keys()).hmac, "oila-code:" + f + ":" + b.op);
    const done = async (x: any) => ({ ok: true, code: x[K[0]], ...(r === "ona" ? { token: await oToken(f, "ona", oVer(x, "ona")) } : {}) });
    // sent again after a lost answer: the same new code, also for a mother whose own pass went out with the old one
    if (fam[K[2]] === op) return await done(fam);
    if ((p.v || 0) !== oVer(fam, "ona")) return { error: "newcode" };
    if ((await hit("oc:" + ip, 3600)) > O_NEW) return { error: "wait" };
    const code = await oCode(f, r); let old = "", nx: any = null;
    await upd("oila", f, (x) => {
      old = ""; nx = null;
      if (!x || x.off || x[K[2]] === op || (p.v || 0) !== oVer(x, "ona")) return undefined;
      old = x[K[0]]; nx = { ...x, [K[0]]: code, [K[1]]: (x[K[1]] || 0) + 1, [K[2]]: op }; return nx;
    });
    if (!nx) {
      await del("oila_kod", code);
      const x = await get("oila", f); if (!x || x.off) return { error: "auth" };
      return x[K[2]] === op ? await done(x) : { error: "newcode" };
    }
    await del("oila_kod", old);
    if (r === "dada") { const subs = await all(push); for (const id in subs) if ((subs[id].v || 0) !== nx.dv) await del(push, id); }
    // deleted at the same moment: the new code goes too
    const x = await get("oila", f); if (!x || x.off) { await del("oila_kod", code); return { error: "auth" }; }
    return await done(nx);
  }
  if ((p.v || 0) !== oVer(fam, p.r)) return { error: "newcode" };

  if (a === "oila.state") {
    await oilaDaily();
    const rows = await marksSince(days, addDaysStr(today, -O_DAYS)), out: Record<string, any> = {};
    for (const id in rows) { const { sg: _s, ...r } = rows[id]; out[id] = r; }
    const res: any = { role: p.r, kids: fam.kids, days: out, today, appv: APPV };
    if (mother) { if (!fam.ok) res.ask = true; res.dc = fam.dc; res.oc = fam.oc; res.phones = await count(push); }
    if (p.exp - Date.now() < 60 * 864e5) res.nt = await oToken(f, p.r, p.v || 0);
    return res;
  }
  if (a === "oila.push.sub" || a === "oila.push.apns") {
    if (mother) return { error: "auth" };
    const web = a === "oila.push.sub";
    if (web ? !subOk(b.sub) : typeof b.token !== "string" || !APNS_TOK.test(b.token)) return { error: "bad" };
    const id = web ? (await hmac("push", b.sub.endpoint)).slice(0, 40) : "a" + (await hmac("apns", b.token)).slice(0, 39);
    const had = await get(push, id);
    if (!had && (await count(push)) >= O_PUSH) return { error: "oilaMax" };
    await put(push, id, web ? { sub: { endpoint: b.sub.endpoint, keys: { p256dh: b.sub.keys.p256dh, auth: b.sub.keys.auth } }, v: p.v || 0 } : { apns: { t: b.token, e: (had && had.apns && had.apns.e) || "p" }, v: p.v || 0 });
    return (await oStill(f, push, id, (x) => oVer(x, "dada") === (p.v || 0))) ? { ok: true } : { error: "auth" };
  }
  if (a === "oila.push.unsub") {
    if (typeof b.apns === "string") await del(push, "a" + (await hmac("apns", b.apns)).slice(0, 39));
    else if (b.endpoint) await del(push, (await hmac("push", String(b.endpoint))).slice(0, 40));
    return { ok: true };
  }
  if (!mother) return { error: "auth" };       // the father only looks

  if (a === "oila.agree") {                    // a family opened before the consent was asked: given once, the first one stays
    if (b.ok !== O_OK) return { error: "consent" };
    const x = await upd("oila", f, (y) => !y || y.off || y.ok ? undefined : { ...y, ok: { v: O_OK, t: Date.now() } });
    return x && !x.off ? { ok: true } : { error: "auth" };
  }
  if (!fam.ok && (a === "oila.kid" || a === "oila.save")) return { error: "consent" };

  if (a === "oila.kid") {                      // add a child, or rename one (kid)
    const name = oName(b.name); if (!name) return { error: "bad" };
    let err = "", id = "";
    await upd("oila", f, (x) => {
      err = ""; id = "";
      if (!x || x.off) { err = "auth"; return undefined; }
      if (b.kid) { const k = x.kids.find((y: any) => y.id === b.kid); if (!k) { err = "bad"; return undefined; } k.name = name; id = k.id; return x; }
      if (x.kids.length >= O_KIDS) { err = "kidsMax"; return undefined; }
      id = rid("k"); x.kids.push({ id, name, c: 1 + Math.max(-1, ...x.kids.map((y: any) => y.c)) }); return x;
    });
    return err ? { error: err } : { ok: true, kid: id };
  }
  if (a === "oila.kiddel") {
    if (!isId(b.kid)) return { error: "bad" };
    await upd("oila", f, (x) => x && x.kids.some((y: any) => y.id === b.kid) ? { ...x, kids: x.kids.filter((y: any) => y.id !== b.kid) } : undefined);
    const { error } = await sb.from("kv").delete().eq("coll", days).like("id", b.kid.replace(/_/g, "\\_") + "\\_%");
    if (error) throw error;
    return { ok: true };
  }
  if (a === "oila.save") {
    const kid = fam.kids.find((x: any) => x.id === b.kid); if (!kid) return { error: "bad" };
    // today, or yesterday when the screen stayed open past midnight
    if (b.date !== today && b.date !== addDaysStr(today, -1)) return { error: "bad" };
    const id = kid.id + "_" + b.date, m: any = {}, n: any = {}, bm = b.m || {}, bn = b.n || {};
    for (const [k] of OL) { if (bm[k] === "y" || bm[k] === "n") m[k] = bm[k]; const t = clean(bn[k], 120); if (t) n[k] = t; }
    const any = Object.keys(m).length > 0;
    if (!any && !Object.keys(n).length) { await del(days, id); return { ok: true, row: null }; }
    const old = await get(days, id), sg = JSON.stringify([m, n]);
    const row: any = { k: kid.id, date: b.date, m, n, at: new Date().toISOString() };
    // the same marks saved again keep their time and send no second notice
    if (old && old.sg === sg) { const { sg: _s, ...r } = old; return { ok: true, row: r, same: true }; }
    await put(days, id, row);
    if (!(await oStill(f, days, id, (x) => x.kids.some((y: any) => y.id === kid.id)))) return { error: "auth" };
    let res: any = {};
    if (any) {
      try { res = await oNotify(f, oVer((await get("oila", f)) || fam, "dada"), kid.id, `${kid.name}нинг ${b.date === today ? "бугунги" : "кечаги"} дарслари`, oText(m, n)); }
      catch (e) { console.error("oila notify", e); }        // a notice problem must never make the save itself fail
    }
    // "already told" is written after the notices went out, and only onto the row they were about
    await upd(days, id, (x) => x && x.at === row.at ? { ...x, sg } : undefined);
    return { ok: true, row, ...res };
  }
  return { error: "unknown" };
}

// ---------- a day's mark ----------
const EXS = ["start", "pass", "fail", "repass", "refail", "cancel"];
async function mark(m: string, b: any): Promise<any> {
  if (!isId(b.sid) || !isDate(b.date) || !b.patch || typeof b.patch !== "object") return { error: "bad" };
  const [st, maxOf] = await Promise.all([get(C(m, "students"), b.sid), maxes(m)]); if (!st) return { error: "bad" };
  const id = b.sid + "_" + b.date, now2 = b.v === 2, patch = b.patch;
  const dn2 = b.dn === 1, soft: string[] = Array.isArray(b.soft) ? b.soft : [];        // dn: the page has «Тайёр» (18 and later)
  const op = typeof b.op === "string" && /^[A-Za-z0-9_-]{6,40}$/.test(b.op) ? b.op : "";
  const les = ["ar", "arn", "arx", "ab", "af", "bg", "qu", "qun", "qux", "qs", "ql", "qp"].some((f) => f in patch);
  let r: any = null, was: any = null, send = false, later = false, sig = "", again = false, news: any = null;
  for (let attempt = 0; ; attempt++) {
    const cur = await getV(C(m, "marks"), id); was = cur.d;
    r = { ...(was || {}), sid: b.sid, date: b.date };
    // sent twice because the first answer was lost: it is already in, only the answer is given again
    if (op && Array.isArray(r.ops) && r.ops.includes(op)) { again = true; break; }
    const wasA = r.a, wasFull = !!was && subjectsOf(st).every((k) => was[k]), keep = new Set<string>();
    // the phone says what it saw before the tap; if another teacher changed it meanwhile, nothing is written
    if (b.prev && typeof b.prev === "object") for (const f of Object.keys(b.prev).slice(0, 16)) {
      const x = b.prev[f] === undefined ? null : b.prev[f], now = r[f] === undefined ? null : r[f];
      if (JSON.stringify(x) === JSON.stringify(now)) continue;
      // «Келди» that came by itself with a grade gives way to what another teacher put («Кечикди»), only not to «Келмади»
      if (f === "a" && soft.includes("a") && now && now !== "a") { keep.add(f); continue; }
      return { error: "stale" };
    }
    const ok: Record<string, string[]> = { a: ["p", "l", "a"], ...(now2 ? { qu: GR } : { ar: ["y", "n"], qu: ["y", "n"] }) };
    for (const f of Object.keys(ok)) if (f in patch && !keep.has(f)) { if (ok[f].includes(patch[f])) r[f] = patch[f]; else delete r[f]; }
    if (!now2) {
      // how many lessons were handed in / not handed in that day, per subject; lessons per book (book number -> count)
      for (const f of ["arn", "qun", "arx", "qux"]) if (f in patch) { const n = int(patch[f]); if (n >= 1 && n <= 99) r[f] = n; else delete r[f]; }
      if ("ab" in patch) { const o: Record<string, number> = {}; const src = patch.ab; if (src && typeof src === "object") for (const k of Object.keys(src).slice(0, 4)) { const bn = int(k), n = int(src[k]); if (bn >= 1 && bn <= 99 && n >= 1 && n <= 99) o[String(bn)] = n; } if (Object.keys(o).length) r.ab = o; else delete r.ab; }
      if ("qs" in patch) { const n = int(patch.qs); if (n >= 1 && n <= 114) r.qs = n; else delete r.qs; }
      if ("ql" in patch) { const n = patch.ql === null ? -1 : int(patch.ql); if (n >= 0 && n <= 999) r.ql = n; else delete r.ql; }
    }
    if (les) { shape(r, was, patch, st, maxOf, now2); if (now2) r.v = 2; else delete r.v; }
    // the teacher's note of a subject, for this child's parents and the teachers only
    for (const f of ["izar", "izqu"]) if (f in patch) { const v = clean(patch[f], 200); if (v) r[f] = v; else delete r[f]; }
    // exam step recorded on the day it happened
    if ("ex" in patch) { if (EXS.includes(patch.ex)) r.ex = patch.ex; else { delete r.ex; delete r.exb; } }
    // … and of which book: every book's exam goes on by itself. An older page does not say the book
    if (r.ex && ("exb" in patch || "ex" in patch)) {
      const o: Record<string, string> = {}; const src = patch.exb && typeof patch.exb === "object" ? patch.exb : { ...(r.exb || {}), [(patch.ex !== "start" && st.exam && st.exam.b) || st.book || 1]: patch.ex };
      for (const k of Object.keys(src).slice(0, 6)) if (/^\d{1,2}$/.test(k) && int(k) >= 1 && int(k) <= QB && EXS.includes(src[k])) o[k] = src[k];
      if (Object.keys(o).length) r.exb = o; else delete r.exb;
    }
    // an absent day is not stored as "not handed in" (the reports count it so anyway). When the day is changed from
    // "absent" to "came", the "not handed in" that older pages filled in by themselves is taken away; the ones a
    // teacher tapped carry a count (arx / qux) and stay
    if (wasA === "a" && r.a !== "a") for (const k of ["ar", "qu"]) if (r[k] === "n" && !r[k + "x"]) delete r[k];
    // «Тайёр»: a day marked here for the first time is not finished yet; one that was complete before «Тайёр» existed stays so
    if (!marked(r)) delete r.dn;
    else if (dn2) { if (r.dn === undefined) r.dn = wasFull && wasA !== "a" ? Date.now() : 0; }
    else if (r.dn === 0) delete r.dn;
    delete r.seen;
    if (op) r.ops = [...(Array.isArray(r.ops) ? r.ops : []), op].slice(-20);
    // who marked it and when (the name the phone was given once; the code stays shared)
    const by = clean(b.by, 40); if (by) r.by = by; r.at = new Date().toISOString();
    // the parent is told once the day is complete: attendance plus each subject the student actually has
    sig = sigOf(r, st);
    news = byPiece(r) ? newsOf(r, st) : null;
    send = !!sig && b.date === todayBishkek() && (byPiece(r) ? !!news : sig !== r.nk);
    later = false; delete r.pa;
    // "absent" can wait 2 minutes, so a wrong tap that is corrected meanwhile never reaches the parent
    if (send && sig === "a" && ABSENT_WAIT) { send = false; later = true; r.pa = Date.now(); }
    // from the new page the lessons wait for the note, see NOTE_MS
    else if (send && sig !== "a" && now2) { send = false; later = true; r.pn = Date.now(); }
    else { delete r.pn; if (sig && !send && !byPiece(r)) r.nk = sig; }      // when a notice goes out, nk is stored after it was sent
    const row0 = send && news ? JSON.parse(JSON.stringify(r)) : null; if (row0) { r.tl = news.tl; news = { ...news, row: row0 }; }
    // stored only if no other phone wrote this day meanwhile; otherwise read again and redo (the "prev" check above
    // then tells whether the other phone changed what this phone saw)
    if (await cas(C(m, "marks"), id, r, cur.v)) break;
    if (attempt >= 3) return { error: "stale" };
  }
  if (later) await addPending(m, id);
  // the student's place follows from the marks (done again when a lost answer is asked for a second time)
  const moved = les ? await place(m, b.sid, (x, mx) => { if (!again) undoOld(x, was, r, mx); return x; }) : null;
  const rvx = await bumpRev(m);
  // a notification problem must never make the mark itself fail
  if (send && news) await tell(m, id, news.row, news);
  else if (send) { try { await notify(m, b.sid, r, sig); } catch (e) { console.error("notify", e); } }
  if (later) laterFlush(m, r.pn ? NOTE_MS : WAIT_MS);
  // the day row as it is now (with the notice result), so the phone that marked can show it without reading everything
  const fin = await get(C(m, "marks"), id);
  return { ok: true, notified: send, ...(moved ? { student: moved, mark: fin } : {}), rv: rvx, gid: st.gid, row: teacherRow(fin) };
}

// ---------- actions ----------
async function handle(b: any, ip: string) {
  const a = b.a;
  if (a === "push.key") return { key: (await keys()).pub };
  if (a.startsWith("oila.")) return await oila(a, b, ip);
  if (a === "login" || a === "addchild") {
    const role = a === "login" && ["ega", "ustoz", "hujra"].includes(b.role) ? b.role : "p";
    const mc = str(b.mcode, 10);
    if ((await hit("ip:" + ip)) > PER_IP) return { error: "wait" };
    if ((await peek("all:" + role)) > BRAKE) return { error: "wait" };
    if (role === "ustoz" && (await hit("mc:" + mc)) > PER_MC) return { error: "wait" };
    const ok = async (res: any) => { await del("fails", "ip:" + ip); if (role === "ustoz") await del("fails", "mc:" + mc); return res; };
    const k = await keys(); const code = str(b.code, 12);
    const findMad = async (c: string) => { const ms = await all("madrasa"); return Object.keys(ms).find((x) => same(String(ms[x].code), c) && ms[x].on !== false); };
    if (role === "ega") { if (k.owner && same(code, String(k.owner))) return ok({ token: await mkToken({ r: "ega", ov: k.otv || 0 }), role: "ega" }); }
    else if (role === "ustoz") {
      const m = await findMad(mc);
      if (m) { const md = await mad(m); if (same(String(md.teacher), code)) return ok({ token: await mkToken({ r: "ustoz", m, tv: md.tv || 0 }), role: "ustoz" }); }
    }
    else if (role === "hujra") {
      const m = /^\d{4,6}$/.test(code) ? await findMad(code) : undefined;
      if (m) { const md = await mad(m); return ok({ token: await mkToken({ r: "hujra", m, cv: md.cv || 0 }), role: "hujra" }); }
    }
    else if (/^\d{4,6}$/.test(code)) {
      const x = await get("pcode", code), md = x ? await mad(x.m) : null;
      const stx = x && md && md.on !== false ? await get(C(x.m, "students"), x.sid) : null;
      if (x && stx && stx.code === code) {
        const prev = a === "addchild" ? await rdToken(b.t) : null;
        if (prev && prev.r === "ota-ona" && (prev.m || "m0") !== x.m) return { error: "otherMadrasa" };
        const keep = prev && prev.r === "ota-ona" ? prev : null;
        const sids = Array.from(new Set([...(keep ? keep.s || [] : []), x.sid])).slice(0, 10);
        // each child's code fingerprint goes into the token: changing that code later signs this phone out of that child
        const cmap = { ...(keep && keep.c ? keep.c : {}), [x.sid]: await pcv(code) };
        return ok({ token: await mkToken({ r: "ota-ona", m: x.m, s: sids, c: cmap, ...(keep && keep.iat ? { iat: keep.iat } : {}) }), role: "ota-ona", sids });
      }
    }
    await hit("all:" + role); await hit(hourKey(), 2 * 86400);
    return { error: "code" };
  }
  const c = await ctx(await rdToken(b.t));
  if (a === "state") {
    if (!c || !c.m) return { error: "auth" };
    // waiting "absent" notices go out on the next check after their 2 minutes; teachers' first check of a day
    // also keeps a copy of the madrasa's data
    try { await flushPending(c.m); if (c.p.r === "ustoz") await dailyBackup(c.m); await monthJob(c.m); } catch (e) { console.error("daily", e); /* never block reading */ }
    const rv = await curRev(c.m), extra: any = { role: c.p.r, sids: c.p.s || [], appv: APPV, rev: rv };
    // keep people signed in: a token with less than 60 days left is quietly replaced
    // … but never past a year after the first sign-in: then the person signs in again with the code
    if (c.p.exp && c.p.exp - Date.now() < 60 * 864e5 && (!c.p.iat || Date.now() - c.p.iat < 365 * 864e5)) { const { exp: _e, ...rest } = c.p; extra.nt = await mkToken(rest); }
    if (b.rev && b.rev === rv) return { same: true, ...extra };
    if (c.p.r === "ustoz") { try { const ps = await all(C(c.m, "push")); const n: Record<string, number> = {}; for (const id in ps) for (const x of (ps[id].sids || [])) n[x] = (n[x] || 0) + 1; extra.pushOn = Object.keys(n); extra.pushN = n; } catch (_e) { /* optional */ } }
    const s: any = await state(c.p, c.m, c.md);
    // the first week of a month: last month's best student, for the card on top of the rating
    if (Number(todayBishkek().slice(8)) <= 7) { const x = await get(C(c.m, "oylik"), prevMonth(todayBishkek().slice(0, 7))); if (x) extra.oy = { month: x.month, win: x.win, up: x.up }; }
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
  if (a === "rating") {                       // a month's list; everyone who is signed in to the madrasa sees all of it
    if (!c || !c.m) return { error: "auth" };
    if (!isMonth(b.month) || b.month < M0 || b.month > todayBishkek().slice(0, 7)) return { error: "bad" };
    return await monthOf(c.m, b.month);
  }
  if (!c) return { error: "auth" };
  const p = c.p, m: string = c.m;

  // ---------- owner: the list of madrasas ----------
  if (p.r === "ega") {
    if (a === "madrasa.list") {
      const ms = await all("madrasa");
      const list = await Promise.all(Object.entries(ms).map(async ([id, x]: [string, any]) => ({ id, name: x.name, code: x.code, teacher: x.teacher, on: x.on !== false, created: x.created || 0, n: await count(C(id, "students")) })));
      return { list: list.sort((x, y) => x.created - y.created), fails24: await fails24() };
    }
    if (a === "owner.code") {
      // a new owner code: the old one stops working and every owner phone signs in again. Length stays the owner's rule (8+).
      const code = str(b.code, 12); if (!/^\d{8,12}$/.test(code) || /^(\d)\1+$/.test(code)) return { error: "bad" };
      const k = { ...(await get("sys", "keys")) }; k.owner = code; k.otv = (k.otv || 0) + 1;
      await put("sys", "keys", k); KEYS = k; KEYS_T = Date.now();
      return { ok: true, token: await mkToken({ r: "ega", ov: k.otv }) };
    }
    if (a === "madrasa.add") {
      const name = clean(b.name, 80); if (!name) return { error: "bad" };
      const id = rid("m");
      await putMad(id, { name, code: await freeMcode(), teacher: digits(4), on: true, tv: 0, created: Date.now() });
      return { ok: true, id };
    }
    if (a === "madrasa.put" || a === "madrasa.enter") {
      if (!isId(b.mid)) return { error: "bad" };
      const md = await get("madrasa", b.mid); if (!md) return { error: "bad" };
      if (a === "madrasa.enter") return { token: await mkToken({ r: "ustoz", m: b.mid, tv: md.tv || 0 }), role: "ustoz" };
      if ("name" in b && clean(b.name, 80)) md.name = clean(b.name, 80);
      if ("on" in b) md.on = !!b.on;
      if (b.regen === "teacher") { md.teacher = digits(4); md.tv = (md.tv || 0) + 1; }
      if (b.regen === "code") { md.code = await freeMcode(); md.cv = (md.cv || 0) + 1; }   // visitors sign in again
      await putMad(b.mid, md); await bumpRev(b.mid);
      return { ok: true };
    }
    return { error: "auth" };
  }
  const staff = p.r === "rahbar" || p.r === "ustoz";

  if (a === "seen") {
    if (p.r !== "ota-ona" || !(p.s || []).includes(b.sid) || !isDate(b.date)) return { error: "auth" };
    const id = b.sid + "_" + b.date; let ch = false;
    await upd(C(m, "marks"), id, (mk) => { if (!mk || mk.seen) return undefined; ch = true; return { ...mk, seen: true }; });
    if (ch) await bumpRev(m);
    return { ok: true };
  }
  if (a === "push.sub") {
    if (p.r !== "ota-ona" || !b.sub || typeof b.sub.endpoint !== "string") return { error: "auth" };
    const e: string = b.sub.endpoint, kk = b.sub.keys;
    if (!subOk(b.sub)) return { error: "bad" };
    const id = (await hmac("push", e)).slice(0, 40);
    const had = await get(C(m, "push"), id);
    if (!had) { const subs = await all(C(m, "push")); const mineN = Object.values(subs).filter((s: any) => (s.sids || []).some((x: string) => p.s.includes(x))).length; if (mineN >= MAX_PUSH) return { error: "pushMax" }; }
    await put(C(m, "push"), id, { sids: p.s, sub: { endpoint: e, keys: { p256dh: kk.p256dh, auth: kk.auth } } });
    if (!had) await bumpRev(m);   // teachers' screens show who has notifications on
    return { ok: true };
  }
  if (a === "push.apns") {      // the iPhone app: Apple's token for this phone (web push records are not touched)
    if (p.r !== "ota-ona") return { error: "auth" };
    if (typeof b.token !== "string" || !APNS_TOK.test(b.token)) return { error: "bad" };
    const id = "a" + (await hmac("apns", b.token)).slice(0, 39);
    const had = await get(C(m, "push"), id);
    if (!had) { const subs = await all(C(m, "push")); const mineN = Object.values(subs).filter((s: any) => (s.sids || []).some((x: string) => p.s.includes(x))).length; if (mineN >= MAX_PUSH) return { error: "pushMax" }; }
    if (!had || JSON.stringify(had.sids) !== JSON.stringify(p.s)) await put(C(m, "push"), id, { sids: p.s, apns: { t: b.token, e: (had && had.apns && had.apns.e) || "p" } });
    if (!had) await bumpRev(m);
    return { ok: true };
  }
  if (a === "push.unsub") {
    if (p.r !== "ota-ona") return { error: "auth" };
    if (typeof b.apns === "string" && APNS_TOK.test(b.apns)) { await del(C(m, "push"), "a" + (await hmac("apns", b.apns)).slice(0, 39)); await bumpRev(m); return { ok: true }; }
    if (b.endpoint) { await del(C(m, "push"), (await hmac("push", String(b.endpoint))).slice(0, 40)); await bumpRev(m); }
    return { ok: true };
  }
  if (!staff) return { error: "auth" };

  if (a === "teacher.code") {
    const code = str(b.code, 10); if (!/^\d{4,8}$/.test(code)) return { error: "bad" };
    const cur = await get("madrasa", m); if (!cur) return { error: "auth" };    // fresh, not the 15-second copy
    const md = { ...cur, teacher: code, tv: (cur.tv || 0) + 1 };
    await putMad(m, md); await bumpRev(m);
    return { ok: true, token: await mkToken({ r: "ustoz", m, tv: md.tv }) };
  }

  if (a === "push.clear") {      // a teacher removes every phone that gets this student's notifications
    if (!isId(b.sid)) return { error: "bad" };
    await dropPush(m, b.sid); await bumpRev(m);
    return { ok: true };
  }
  if (a === "mark") return await mark(m, b);
  if (a === "adv") {                          // an older page moving a book by so many lessons / lines without another change
    if (!isId(b.sid) || !isDate(b.date)) return { error: "bad" };
    const r = (await get(C(m, "marks"), b.sid + "_" + b.date)) || {}, patch: any = {}, prev: any = {};
    if (b.op && Array.isArray(r.ops) && r.ops.includes(b.op)) return await mark(m, { ...b, patch });
    const src = b.ar && typeof b.ar === "object" ? b.ar : {}, ab: Record<string, number> = { ...(r.ar === "y" ? r.ab : {}) };
    for (const k of Object.keys(src).slice(0, 4)) { const n = (ab[k] || 0) + int(src[k]); if (n > 0) ab[k] = n; else delete ab[k]; }
    if (Object.keys(src).length) { const any = Object.keys(ab).length > 0; patch.ar = any ? "y" : null; patch.ab = any ? ab : null; prev.ab = r.ab; }
    if (int(b.qu)) { const n = (r.qu === "y" ? r.qun || 1 : 0) + int(b.qu); patch.qu = n > 0 ? "y" : null; patch.qun = n > 0 ? n : null; prev.qun = r.qun; }
    return await mark(m, { ...b, patch, prev });
  }
  if (a === "mark.done") {                    // the teacher went on to the next child: the waiting notice goes out now
    if (!isId(b.sid) || !isDate(b.date)) return { error: "bad" };
    if (b.fin === 1) return await finish(m, b);      // «Тайёр» (page 18); an older page only says that it went on
    const id = b.sid + "_" + b.date; await sendWaiting(m, id);
    return { ok: true, row: teacherRow(await get(C(m, "marks"), id)) };
  }
  if (a === "total") {
    // how far the child is, corrected by hand (n lessons done; the Quran: sura s, l lines done in it), or confirmed (ok).
    // Marks put earlier stay as they are; from here on the count starts at the new number.
    const bn = int(b.bn); if (!isId(b.sid) || bn < 1 || bn > QB) return { error: "bad" };
    let err = "bad";
    const st = await place(m, b.sid, (x, maxOf, marks) => {
      err = "bad"; if (!slotOf(x, bn)) return undefined;
      if (b.ok === true) { err = ""; x.tot[bn].ok = true; return x; }
      const h = { t: afterMarks(marks, bn), by: clean(b.by, 40) || "устоз", ok: true };
      if (bn === QB) { const su = int(b.s), ln = int(b.l); if (su < 1 || su > 114 || ln < 0 || ln > QL[su - 1]) return undefined; x.tot[bn] = { s: su, l: ln, ...h }; }
      else { const n = b.n, max = maxOf(bn); if (typeof n !== "number" || !Number.isInteger(n) || n < 0 || n > (max || 998)) return undefined; x.tot[bn] = { n, ...h }; }
      err = ""; return x;
    });
    if (!st || err) return { error: "bad" };
    await bumpRev(m);
    return { ok: true, student: st };
  }
  if (a === "day.put") {
    if (!isId(b.gid) || !isDate(b.date) || !["topic", "hw"].includes(b.f)) return { error: "bad" };
    if (!(await get(C(m, "groups"), b.gid))) return { error: "bad" };
    const id = b.gid + "_" + b.date;
    const d = (await get(C(m, "days"), id)) || { gid: b.gid, date: b.date, topic: "", hw: "" };
    d[b.f] = clean(b.v, 300);
    await put(C(m, "days"), id, d);
    await bumpRev(m);
    return { ok: true };
  }
  if (a === "student.put") {
    const d = b.data && typeof b.data === "object" ? b.data : {};
    const isNew = !b.sid; const sid = isNew ? rid("s") : b.sid;
    if (!isId(sid)) return { error: "bad" };
    const sv = isNew ? { d: null, v: null } : await getV(C(m, "students"), sid), old = sv.d;
    if (!isNew && !old) return { error: "bad" };
    const st: any = { ...(old || {}) };
    if ("name" in d) st.name = clean(d.name, 80);
    if ("gid" in d && isId(d.gid) && (await get(C(m, "groups"), d.gid))) st.gid = d.gid;
    if ("parent" in d) st.parent = clean(d.parent, 120);
    // Book and lesson numbers are only taken when the teacher sets them on purpose (or for a new student);
    // older copies of the app sent the whole student back and could undo lessons handed in on another device.
    const prog = isNew || b.prog === true;
    const ob1 = st.book || 1, ob2 = st.book2;
    // book numbers are kept inside the real list of books (the app crashed on a number past its list)
    for (const f of ["book", "lesson", "book2", "lesson2"]) if (f in d && prog) { const n = Math.floor(Number(d[f])); if (n >= 1 && n <= (f.startsWith("book") ? QB : 999)) st[f] = n; else delete st[f]; }
    // a finished-book mark belongs to that book only
    if ((st.book || 1) !== ob1) delete st.fin1;
    if (st.book2 !== ob2) delete st.fin2;
    // the lesson each book was left at, so switching back continues from there
    if ("bl" in d && prog) { const o: Record<string, number> = {}; const src = d.bl; if (src && typeof src === "object") for (const k of Object.keys(src).slice(0, 20)) { const bn = Math.floor(Number(k)), n = Math.floor(Number(src[k])); if (bn >= 1 && bn <= 99 && n >= 1 && n <= 999) o[String(bn)] = n; } if (Object.keys(o).length) st.bl = o; else delete st.bl; }
    // Quran: lines done inside the current sura, and which way the next sura lies
    if ("qline" in d && prog) { const n = Math.floor(Number(d.qline)); if (n >= 1 && n <= 999) st.qline = n; else delete st.qline; }
    if ("qdir" in d && prog) { if (d.qdir === "rev") st.qdir = "rev"; else delete st.qdir; }
    // a number set by hand (or a new book) is that book's new starting point; the marks stay as they are
    if (prog) {
      const by = clean(b.by, 40), hand = !isNew && ["lesson", "lesson2", "qline"].some((f) => f in d);
      st.tot = { ...(st.tot || {}) };
      const marks = isNew ? [] : await marksOf(m, sid);
      for (const slot of [1, 2]) {
        const bn = slot === 2 ? st.book2 : st.book || 1, ls = slot === 2 ? "lesson2" : "lesson"; if (!bn) continue;
        const changed = isNew || bn !== (slot === 2 ? ob2 : ob1) || ls in d || (bn === QB && ("qline" in d || "qdir" in d)); if (!changed) continue;
        if (ls in d || isNew) { if (slot === 2) delete st.fin2; else delete st.fin1; }
        st.tot[bn] = { ...base0(st, bn, 0), t: afterMarks(marks, bn), ok: true, ...(hand && bn === (slot === 2 ? ob2 : ob1) ? { by: by || "устоз" } : {}) };
      }
      setPlace(st, marks, await maxes(m));
    }
    // exams = every book's own exam: { s step, p being prepared since, n times failed, d day of this step }.
    // exam = the last one touched, as older pages know it
    if ("exam" in d) {
      const x: Record<string, any> = st.exams ? { ...st.exams } : st.exam ? { [st.exam.b || 1]: { s: st.exam.s, ...(st.exam.s === "fail" ? { n: 1 } : st.exam.s === "refail" ? { n: 2 } : {}) } } : {};
      if (d.exam && ["prep", "pass", "fail", "repass", "refail"].includes(d.exam.s)) {
        const bn = Math.floor(Number(d.exam.b)) || 1, s = d.exam.s, day = isDate(d.exam.d) ? d.exam.d : todayBishkek(), o = s === "prep" ? null : x[bn], p = s === "prep" ? day : o && o.p, n = ((o && o.n) || 0) + (s === "fail" || s === "refail" ? 1 : 0);
        x[bn] = { s, ...(p ? { p } : {}), ...(n ? { n } : {}), d: day }; st.exam = { s, b: bn };
      } else {
        const bn = Math.floor(Number(d.examb)) || (st.exam && st.exam.b) || 0; delete x[bn];
        if (st.exam && st.exam.b === bn) { const k = Object.keys(x).sort((a, c) => String(x[c].d || "") < String(x[a].d || "") ? -1 : 1)[0]; if (k) st.exam = { s: x[k].s, b: Number(k) }; else delete st.exam; }
      }
      if (Object.keys(x).length) st.exams = x; else delete st.exams;
    }
    // «ҳозирча шу китобда қолади»: the question about the next book is not asked again; pb = the book before a new one
    if (d.stay && typeof d.stay === "object") { const o = { ...(st.stay || {}) }, k = int(d.stay.b); if (d.stay.on === true && k >= 1 && k <= QB) o[k] = true; else delete o[k]; if (Object.keys(o).length) st.stay = o; else delete st.stay; }
    if (d.pb && typeof d.pb === "object") { const n = int(d.pb.n), k = int(d.pb.b); if (n >= 1 && n <= QB && k >= 1 && k <= QB && n !== k) st.pb = { ...(st.pb || {}), [n]: k }; }
    // only a real picture (JPEG, PNG or WebP as base64), nothing else
    if ("photo" in d) { if (typeof d.photo === "string" && d.photo.length < 60000 && PHOTO.test(d.photo)) st.photo = d.photo; else delete st.photo; }
    if ("noad" in d) { if (d.noad === true) st.noad = true; else delete st.noad; }
    const oldCode = st.code;
    if ("code" in d && str(d.code)) { const pc = await freeCode(m, str(d.code, 6), sid); if (!pc) return { error: "codeTaken" }; st.code = pc; }
    if (!st.code) { const pc = await freeCode(m, undefined, sid); if (!pc) return { error: "bad" }; st.code = pc; }
    if (!st.name || !st.gid) return { error: "bad" };
    if (st.code !== oldCode) {
      // the code is taken with "insert": if another save took the same code a moment earlier, this one is refused
      const { error } = await sb.from("kv").insert({ coll: "pcode", id: st.code, data: { m, sid }, updated_at: new Date().toISOString() });
      if (error && error.code === "23505") { const x = await get("pcode", st.code); if (!x || x.m !== m || x.sid !== sid) return { error: "codeTaken" }; }
      else if (error) throw error;
    }
    // another phone (a mark, or another change of this child) wrote meanwhile: read again and do it again
    if (!(await cas(C(m, "students"), sid, st, sv.v))) { const n = (Number(b._n) || 0) + 1; if (n > 5) return { error: "stale" }; return await handle({ ...b, _n: n }, ip); }
    // the mark was changed after a month was closed: the card on top of the rating follows it
    if (!!st.noad !== !!(old && old.noad)) {
      const kids = await all(C(m, "students")), kept = await all(C(m, "oylik"));
      for (const ym of Object.keys(kept)) await upd(C(m, "oylik"), ym, (x) => x ? { ...x, ...picks(x.rows, (kept[prevMonth(ym)] || { rows: [] }).rows, kids) } : undefined);
    }
    if (st.code !== oldCode && oldCode) {
      const x = await get("pcode", oldCode); if (x && x.m === m && x.sid === sid) await del("pcode", oldCode);
      await dropPush(m, sid);    // phones signed in with the old code stop getting this child's notifications
    }
    await bumpRev(m);
    return { ok: true, sid, student: st };
  }
  // Teachers and the admin have the same rights.
  if (a === "student.del") {
    if (isId(b.sid)) {
      const st = await get(C(m, "students"), b.sid);
      if (st && st.code) { const x = await get("pcode", st.code); if (x && x.m === m && x.sid === b.sid) await del("pcode", st.code); }
      await del(C(m, "students"), b.sid);
      for (const ym of Object.keys(await all(C(m, "oylik")))) await upd(C(m, "oylik"), ym, (x) => x ? { ...x, rows: x.rows.filter((r: any) => r.s !== b.sid), win: x.win && x.win.s === b.sid ? null : x.win, up: x.up && x.up.s === b.sid ? null : x.up } : undefined);
      // the child's day marks and notification subscriptions go too (daily copies keep them 30 days)
      const { error } = await sb.from("kv").delete().eq("coll", C(m, "marks")).like("id", b.sid.replace(/_/g, "\\_") + "\\_%");
      if (error) throw error;
      await dropPush(m, b.sid);
      await bumpRev(m);
    }
    return { ok: true };
  }
  if (a === "group.put") {
    const gid = b.gid && isId(b.gid) ? b.gid : rid("g"); const d = b.data && typeof b.data === "object" ? b.data : {};
    const teachers: string[] = Array.isArray(d.teachers) ? d.teachers.map((x: unknown) => clean(x, 60)).filter(Boolean).slice(0, 20) : [];
    // К12: «Устоз: фан» typed when a group is added — the subject of each teacher of this group is kept
    const subjects: Record<string, string> = {};
    if (d.subjects && typeof d.subjects === "object" && !Array.isArray(d.subjects)) for (const t of teachers) { const v = clean((d.subjects as any)[t], 60); if (v) subjects[t] = v; }
    await put(C(m, "groups"), gid, { name: clean(d.name, 80), kind: ["b", "d"].includes(d.kind) ? d.kind : "", teachers, ...(Object.keys(subjects).length ? { subjects } : {}) });
    await bumpRev(m);
    return { ok: true, gid };
  }
  if (a === "books.put") {
    const list = (Array.isArray(b.list) ? b.list : []).slice(0, QB).map((x: any) => ({ name: clean(x && x.name, 80), lessons: Math.min(999, Math.max(0, Math.floor(Number(x && x.lessons)) || 0)) }));
    await put(C(m, "settings"), "books", { list });
    await bumpRev(m);
    return { ok: true };
  }
  return { error: "unknown" };
}

/* The caller's address, for the wrong-code limit only (never for deciding who someone is). cf-connecting-ip is set by
   the network in front of the function; without it the first x-forwarded-for value is used, which a caller can fake -
   so the limit also counts per role and per madrasa code (see hit/peek). Which header holds the real address must be
   checked once on a separate test function: set IP_LOG=1 there and read the log (see kundalik-audit-natija.md). */
function clientIp(req: Request) {
  const cf = req.headers.get("cf-connecting-ip"), xf = (req.headers.get("x-forwarded-for") || "").split(",").map((s) => s.trim()).filter(Boolean);
  if (Deno.env.get("IP_LOG") === "1") console.log("ip headers", JSON.stringify({ cf, xf, real: req.headers.get("x-real-ip") }));
  return String(cf || xf[0] || "x").replace(/[^0-9a-fA-F.:]/g, "").slice(0, 45) || "x";
}
Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  if (req.method !== "POST") return json({ error: "method" }, 405);
  try {
    // no request is bigger than one photo plus a little: refuse anything larger before reading it as data
    const raw = await req.text();
    if (raw.length > 200_000) return json({ error: "big" }, 413);
    let b: any = null; try { b = JSON.parse(raw); } catch { /* not JSON */ }
    if (!b || typeof b !== "object" || Array.isArray(b) || typeof b.a !== "string") return json({ error: "bad" }, 400);
    const ip = clientIp(req);
    await migrate();
    return json(await handle(b, ip));
  } catch (e) {
    console.error(e);
    return json({ error: "server" }, 500);
  }
});
