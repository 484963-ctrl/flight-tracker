// טבלת מחירים לטווח תאריכים — רק בלחיצה של המנהל באתר. אין שום הפעלה אוטומטית.
// החיפוש דרך SerpApi (גוגל טיסות), המפתח בסוד SERPAPI_KEY.
// 1. לוח מחירים לכל שדה × כל אורך טיול (חיפוש אחד לכל צירוף; כבר מסנן חברה, ישיר ושעות).
// 2. בדיקה של ההצעות הזולות: השעות המדויקות של הלוך ושל חזור, ושבת וחג בכל שדה.
// הגבלות: רק מנהל; עד 5 טבלאות ביום; טבלה אחת בכל פעם; לא מתחילים כשאין מספיק חיפושים בחודש.
import { HebrewCalendar, flags, Zmanim, GeoLocation } from 'npm:@hebcal/core@5';

const URL_ = Deno.env.get('SUPABASE_URL')!;
const SRV = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const SERP = Deno.env.get('SERPAPI_KEY') || '';
const H = { apikey: SRV, Authorization: `Bearer ${SRV}`, 'Content-Type': 'application/json' };
const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'authorization, content-type, apikey, x-client-info, x-home-key', 'Access-Control-Allow-Methods': 'GET, POST, OPTIONS' };
const json = (v: unknown, st = 200) => new Response(JSON.stringify(v), { status: st, headers: { ...cors, 'Content-Type': 'application/json' } });
const db = (path: string, init: RequestInit = {}) => fetch(`${URL_}/rest/v1/${path}`, { ...init, headers: { ...H, ...(init.headers || {}) } });
const conf = async (k: string) => { const r = await db(`ft_conf?k=eq.${k}&select=v`); const a = await r.json(); return a[0]?.v ?? null; };
const PAGE = 'https://484963-ctrl.github.io/flight-tracker/range.html';
const PER_DAY = 5, MAX_CALS = 40, MAX_VERIFY = 8;

const IATA: Record<string, string> = { 'el al': 'LY', israir: '6H', arkia: 'IZ', lufthansa: 'LH', swiss: 'LX', ita: 'AZ', austrian: 'OS', 'wizz air': 'W6', easyjet: 'U2', ryanair: 'FR', 'air france': 'AF', klm: 'KL', 'turkish airlines': 'TK', aegean: 'A3', 'british airways': 'BA', eurowings: 'EW', brussels: 'SN', lot: 'LO' };

const iso = (d: Date) => d.toISOString().slice(0, 10);
const shift = (s: string, n: number) => { const t = new Date(s + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return iso(t); };
const days = (a: string, b: string) => Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(a + 'T12:00:00Z')) / 864e5);
const fmt = (n: number) => '₪' + Math.round(n).toLocaleString('en-US');
const dd = (s: string) => { const d = new Date(s + 'T12:00:00Z'); return `${d.getUTCDate()}.${d.getUTCMonth() + 1}`; };

// --- שבת וחג (כמו shabbat.mjs בסורק) ---
let PLACES: Record<string, [number, number, string]> = { TLV: [32.0, 34.88, 'Asia/Jerusalem'] };
function tzOffset(tz: string, ms: number) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour % 24, +p.minute, +p.second) - ms;
}
function localToMs(dateStr: string, hours: number, tz: string) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const guess = Date.UTC(y, m - 1, d, 0, 0, 0) + hours * 36e5;
  let ms = guess - tzOffset(tz, guess);
  ms = guess - tzOffset(tz, ms);
  return ms;
}
function makeChecker(beforeH = 3, endMin = 50, prepH = 3) {
  const holy = new Set<string>();
  const now = new Date();
  for (const e of HebrewCalendar.calendar({ start: new Date(now.getFullYear(), 0, 1), end: new Date(now.getFullYear() + 3, 0, 1), il: true }))
    if (e.getFlags() & flags.CHAG) holy.add(iso(e.getDate().greg()));
  const isHoly = (s: string) => new Date(s + 'T12:00:00Z').getUTCDay() === 6 || holy.has(s);
  const sunCache: Record<string, number> = {};
  const sunset = (code: string, s: string) => {
    const k = code + s;
    if (!(k in sunCache)) {
      const [lat, lon, tz] = PLACES[code] || PLACES.TLV;
      const [y, m, d] = s.split('-').map(Number);
      sunCache[k] = +(new Zmanim(new GeoLocation(code, lat, lon, 0, tz), new Date(y, m - 1, d, 12), false).sunset() as Date);
    }
    return sunCache[k];
  };
  const windows = (code: string, s: string) => {
    const out: number[][] = [];
    for (let i = -3; i <= 3; i++) {
      const d = shift(s, i);
      if (!isHoly(d) || isHoly(shift(d, -1))) continue;
      let last = d;
      while (isHoly(shift(last, 1))) last = shift(last, 1);
      const start = sunset(code, shift(d, -1)) - beforeH * 36e5;
      const endLand = sunset(code, last) + endMin * 6e4;
      out.push([start, endLand, endLand + prepH * 36e5]);
    }
    return out;
  };
  // זמנים בפורמט של SerpApi: "2027-08-22 16:30" (שעה מקומית בכל שדה)
  return (dep: string, arr: string, from: string, to: string) => {
    const [dD, dT] = dep.split(' '), [aD, aT] = arr.split(' ');
    const hh = (t: string) => { const [h, m] = t.split(':').map(Number); return h + m / 60; };
    const depMs = localToMs(dD, hh(dT), (PLACES[from] || PLACES.TLV)[2]);
    const arrMs = localToMs(aD, hh(aT), (PLACES[to] || PLACES.TLV)[2]);
    for (const [s, eLand, eTake] of windows(from, dD)) {
      if (depMs >= s && depMs < eTake) return false;
      if (depMs < s && arrMs > eLand) return false;
    }
    for (const [s, eLand] of windows(to, aD)) {
      if (arrMs >= s && arrMs < eLand) return false;
      if (depMs < s && arrMs > eLand) return false;
    }
    return true;
  };
}

// --- SerpApi ---
let used = 0;
async function serp(params: Record<string, string | number | undefined>) {
  const q = new URLSearchParams({ api_key: SERP, hl: 'en', gl: 'il', currency: 'ILS' });
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') q.set(k, String(v));
  used++;
  const r = await fetch('https://serpapi.com/search.json?' + q);
  const j = await r.json().catch(() => ({}));
  if (j.error && !/hasn't returned any results/i.test(j.error)) throw new Error(String(j.error).slice(0, 150));
  return j;
}
async function quota() {
  const j = await fetch(`https://serpapi.com/account.json?api_key=${SERP}`).then((r) => r.json()).catch(() => null);
  return j ? { left: j.total_searches_left ?? j.plan_searches_left ?? null, month: j.searches_per_month ?? null } : { left: null, month: null };
}

const sha = async (s: string) => [...new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))].map((b) => b.toString(16).padStart(2, '0')).join('');
async function userOf(req: Request) {
  const hk = req.headers.get('x-home-key'); // בדיקה זמנית
  if (hk && (await sha(hk)) === (await conf('home_key_sha'))) return (await (await db('ft_users?is_admin=eq.true&select=user_id,is_admin,watches')).json())[0];
  const t = (req.headers.get('authorization') || '').replace(/^Bearer /, '');
  if (!t) return null;
  const u = await fetch(`${URL_}/auth/v1/user`, { headers: { apikey: SRV, Authorization: 'Bearer ' + t } }).then((r) => r.ok ? r.json() : null).catch(() => null);
  if (!u?.id) return null;
  const row = (await (await db(`ft_users?user_id=eq.${u.id}&select=user_id,is_admin,watches`)).json())[0];
  return row?.is_admin ? row : null;
}

async function wa(owner: string, text: string) {
  const key = await conf('textmebot_key'); if (!key) return;
  const u = (await (await db(`ft_users?select=whatsapp,wa_ok&user_id=eq.${owner}`)).json())[0];
  if (!u || !u.whatsapp || !u.wa_ok) return;
  const body = Object.entries({ apikey: key, recipient: '+' + String(u.whatsapp).replace(/\D/g, ''), text }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&');
  await fetch('https://api.textmebot.com/send.php', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }).catch(() => {});
}
function summary(id: string, T: any, res: any) {
  const P = (T.pax.adults || 0) + (T.pax.children || 0) + (T.pax.infants || 0) || 1;
  const all: any[] = [];
  for (const c of T.cities) for (const cell of res?.[c]?.cells || []) if (cell.v) all.push({ c, v: cell.v });
  all.sort((a, b) => a.v.price - b.v.price);
  const L = [`✈️ טבלת המחירים מוכנה: ${T.title || T.dest || ''}`, `📅 ${dd(T.from)}–${dd(T.to)} · ${T.nights.join('/')} לילות · ${P} נוסעים`, ''];
  if (!all.length) L.push('לא נמצאה טיסה שנבדקה ומתאימה להגדרות. בטבלה יש את המחירים מהלוח של גוגל.');
  else { L.push('⭐ הכי זול (נבדק עם השעות והשבת):'); all.slice(0, 3).forEach((x, i) => L.push(`${i + 1}. ${x.c} · ${dd(x.v.o)}–${dd(x.v.b)} · ${fmt(x.v.price)} (${fmt(x.v.price / P)} לאדם)`)); }
  L.push('', 'הטבלה המלאה:', `${PAGE}?id=${id}`);
  return L.join('\n');
}

const progress = (id: string, p: string) => db(`ft_range?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ progress: p }) });

async function run(id: string, owner: string, T: any) {
  const t0 = Date.now();
  try {
    try { const ap = await fetch('https://484963-ctrl.github.io/flight-tracker/airports.json').then((r) => r.json()); for (const [k, v] of Object.entries<any>(ap)) PLACES[k] = [v[1], v[2], v[3]]; } catch { /* בלי מיקומים — לפי ישראל */ }
    PLACES.TLV = [32.0, 34.88, 'Asia/Jerusalem'];
    const shOk = makeChecker();
    const air = (T.airlines || []).map((a: string) => IATA[a.toLowerCase()]).filter(Boolean);
    const base = { departure_id: 'TLV', type: 1, adults: T.pax.adults, children: T.pax.children || undefined, infants_on_lap: T.pax.infants || undefined, stops: 1, include_airlines: air.join(',') || undefined };
    const hrs = (h: number[] | null) => (h ? `${h[0]},${Math.max(h[0], h[1] - 1)}` : undefined);
    // 1. לוח מחירים
    await progress(id, 'בודק את לוח המחירים בכל שדה…');
    const jobs: any[] = [];
    for (const c of T.cities) for (const n of T.nights) { const end = shift(T.to, -n); if (end >= T.from) jobs.push({ c, n, end }); }
    const grid: Record<string, { o: string; b: string; price: number }[]> = {};
    const fails: Record<string, number> = {};
    for (let i = 0; i < jobs.length; i += 6) {
      await Promise.all(jobs.slice(i, i + 6).map(async ({ c, n, end }) => {
        try {
          const j = await serp({ engine: 'google_flights_calendar', ...base, arrival_id: c, date_range_start: T.from, date_range_end: end, round_trip_days: n, outbound_times: hrs(T.outHours), return_times: hrs(T.backHours) });
          for (const p of j.prices || []) if (p.price && p.outbound_date >= T.from && p.return_date <= T.to) (grid[c] ||= []).push({ o: p.outbound_date, b: p.return_date, price: p.price });
        } catch { fails[c] = (fails[c] || 0) + 1; }
      }));
      await progress(id, `לוח המחירים: ${Math.min(i + 6, jobs.length)} מתוך ${jobs.length}`);
    }
    // שבועות יציאה
    const nMin = Math.min(...T.nights), weeks: string[][] = [];
    for (let a = T.from; a <= shift(T.to, -nMin); a = shift(a, 7)) weeks.push([a, shift(a, 6) > shift(T.to, -nMin) ? shift(T.to, -nMin) : shift(a, 6)]);
    const res: any = {};
    for (const c of T.cities) {
      const L = (grid[c] || []).sort((x, y) => x.price - y.price);
      res[c] = { fails: fails[c] || 0, cells: weeks.map(([a, z]) => { const cs = L.filter((x) => x.o >= a && x.o <= z); return { a, z, gridMin: cs[0]?.price ?? null, est: cs[0] || null, cands: cs.slice(0, 3), tried: [] as string[] }; }) };
    }
    // 2. בדיקה של הזולים: שעות מדויקות ושבת
    const okFlight = (f: any, from: string, to: string, hours: number[] | null) => {
      if (!f.flights || f.flights.length !== 1) return false;
      const s = f.flights[0];
      if (T.airlines?.length && !T.airlines.some((a: string) => String(s.airline || '').toLowerCase().includes(a.toLowerCase()))) return false;
      const h = +s.departure_airport.time.slice(11, 13) + +s.departure_airport.time.slice(14, 16) / 60;
      if (hours && !(h >= hours[0] && h < hours[1])) return false;
      return !T.noShabbat || shOk(s.departure_airport.time, s.arrival_airport.time, from, to);
    };
    const leg = (f: any) => { const s = f.flights[0], dep = s.departure_airport.time, arr = s.arrival_airport.time;
      return { dep: dep.slice(11), arr: arr.slice(11) + (arr.slice(0, 10) !== dep.slice(0, 10) ? ' (+1)' : ''), air: `${s.airline} ${s.flight_number || ''}`.trim() }; };
    async function verify(c: string, x: { o: string; b: string }) {
      const j = await serp({ engine: 'google_flights', ...base, arrival_id: c, outbound_date: x.o, return_date: x.b });
      const outs = [...(j.best_flights || []), ...(j.other_flights || [])].filter((f) => okFlight(f, 'TLV', c, T.outHours)).sort((a, b) => a.price - b.price);
      for (const o of outs.slice(0, 2)) {
        if (!o.departure_token) continue;
        const k = await serp({ engine: 'google_flights', ...base, arrival_id: c, outbound_date: x.o, return_date: x.b, departure_token: o.departure_token });
        const backs = [...(k.best_flights || []), ...(k.other_flights || [])].filter((f) => okFlight(f, c, 'TLV', T.backHours)).sort((a, b) => a.price - b.price);
        if (backs[0]) return { o: x.o, b: x.b, price: backs[0].price, out: leg(o), back: leg(backs[0]) };
      }
      return null;
    }
    // תור: התאים הזולים קודם; בכל תא עד שני תאריכים
    const queue: { c: string; i: number; x: any }[] = [];
    for (const c of T.cities) res[c].cells.forEach((cell: any, i: number) => cell.cands.slice(0, 2).forEach((x: any) => queue.push({ c, i, x })));
    queue.sort((a, b) => a.x.price - b.x.price);
    let tries = 0;
    const done = new Set<string>();
    while (queue.length && tries < MAX_VERIFY) {
      const batch: typeof queue = [];
      while (queue.length && batch.length < 4 && tries + batch.length < MAX_VERIFY) { const q = queue.shift()!; if (!done.has(q.c + q.i) && !batch.some((b) => b.c + b.i === q.c + q.i)) batch.push(q); }
      if (!batch.length) break;
      tries += batch.length;
      await progress(id, `בודק שעות ושבת בהצעות הזולות (${tries} מתוך ${MAX_VERIFY})…`);
      await Promise.all(batch.map(async ({ c, i, x }) => {
        const cell = res[c].cells[i];
        cell.tried.push(x.o + '/' + x.b);
        try { const v = await verify(c, x); if (v) { cell.v = v; done.add(c + i); } } catch { /* נשאר מהלוח */ }
      }));
    }
    for (const c of T.cities) for (const cell of res[c].cells) { cell.checked = cell.tried.length > 0; delete cell.cands; }
    const result = { trip: { ...T, nMin, nMax: Math.max(...T.nights) }, weeks, res, at: new Date().toISOString(), secs: Math.round((Date.now() - t0) / 1000), searches: used };
    await db(`ft_range?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'done', result, progress: null, done_at: new Date().toISOString() }) });
    await wa(owner, summary(id, T, res));
  } catch (e) {
    await db(`ft_range?id=eq.${id}`, { method: 'PATCH', body: JSON.stringify({ status: 'failed', progress: String((e as Error).message || e).slice(0, 300), done_at: new Date().toISOString() }) });
  }
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  const u = new URL(req.url);
  const act = u.searchParams.get('act') || '';
  if (act === 'get') {
    const id = u.searchParams.get('id') || '';
    if (!/^[0-9a-f-]{36}$/.test(id)) return json({ error: 'id' }, 400);
    const r = (await (await db(`ft_range?id=eq.${id}&select=id,req,status,result,progress,created_at,started_at,done_at`)).json())[0];
    if (r && r.status === 'running' && Date.now() - Date.parse(r.started_at || r.created_at) > 10 * 60e3) { r.status = 'failed'; r.progress = 'החיפוש נעצר באמצע'; }
    return r ? json(r) : json({ error: 'not found' }, 404);
  }
  const me = await userOf(req);
  if (!me) return json({ error: 'רק למנהל' }, 403);
  if (act === 'quota') return json(await quota());
  if (act !== 'start' || req.method !== 'POST') return json({ error: 'act' }, 400);
  const b = await req.json().catch(() => ({}));
  const w = (me.watches || []).find((x: any) => x.id === b.wid);
  if (!w) return json({ error: 'הטיול לא נמצא' }, 404);
  const from = String(b.from || ''), to = String(b.to || '');
  const nights = [...new Set<number>((b.nights || []).map(Number).filter((n: number) => n >= 1 && n <= 30))].sort((x, y) => x - y).slice(0, 4);
  const today = iso(new Date());
  if (!/^\d{4}-\d\d-\d\d$/.test(from) || !/^\d{4}-\d\d-\d\d$/.test(to) || from < today || to <= from) return json({ error: 'תאריכים לא תקינים' }, 400);
  if (days(from, to) > 75) return json({ error: 'הטווח ארוך מדי — עד 75 ימים' }, 400);
  if (!nights.length || nights[0] >= days(from, to)) return json({ error: 'אורך הטיול לא מתאים לטווח' }, 400);
  const cities = (Array.isArray(w.cities) && w.cities.length ? w.cities : w.city ? [w.city] : []).slice(0, 10);
  const cals = cities.length * nights.length;
  if (cals > MAX_CALS) return json({ error: `יותר מדי צירופים (${cals}) — פחות שדות או פחות אורכי טיול` }, 400);
  // הגבלות בטיחות
  const recent = await (await db(`ft_range?owner=eq.${me.user_id}&created_at=gte.${new Date(Date.now() - 864e5).toISOString()}&select=status,started_at,created_at`)).json();
  if (recent.some((r: any) => r.status === 'running' && Date.now() - Date.parse(r.started_at || r.created_at) < 10 * 60e3)) return json({ error: 'כבר רץ חיפוש — מחכים שיסתיים' }, 429);
  if (recent.length >= PER_DAY) return json({ error: `הגעת ל-${PER_DAY} טבלאות ב-24 שעות — אפשר שוב מחר` }, 429);
  const need = cals + MAX_VERIFY * 3;
  const q = await quota();
  if (q.left != null && q.left < need) return json({ error: `נשארו ${q.left} חיפושים החודש, והטבלה צריכה עד ${need}` }, 429);
  const p = w.pax || {};
  const T = { title: w.title || '', dest: w.dest?.he || w.dest?.name || '', cities, pax: { adults: Math.max(1, +p.adults || 1), children: +p.children || 0, infants: +p.infants || 0 },
    airlines: Array.isArray(w.airlines) ? w.airlines : w.airline === 'elal' ? ['El Al'] : [], noShabbat: w.noShabbat !== false, outHours: w.outHours || null, backHours: w.backHours || null,
    from, to, nights, drive: w.drive || {} };
  const row = (await (await db('ft_range', { method: 'POST', headers: { Prefer: 'return=representation' }, body: JSON.stringify({ owner: me.user_id, req: T, status: 'running', started_at: new Date().toISOString(), progress: 'מתחיל…', tries: 1 }) })).json())[0];
  // @ts-ignore EdgeRuntime
  EdgeRuntime.waitUntil(run(row.id, me.user_id, T));
  return json({ id: row.id, need, left: q.left });
});
