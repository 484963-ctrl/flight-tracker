// בודק ב-Google Flights את המחירים של הטיולים ב-watches.json,
// שומר ב-data/ ושולח התראה כשהמחיר יורד מתחת למחיר היעד.
const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');
const notify = require('./notify');

const ROOT = __dirname;
const DATA = path.join(ROOT, 'data');
const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')); } catch { return d; } };
const wr = (f, v) => fs.writeFileSync(path.join(ROOT, f), JSON.stringify(v));
fs.mkdirSync(DATA, { recursive: true });

const cfg = rd('config.json', {});
let watches = rd('.cache-watches.json', rd('watches.json', [])); // נטען מחדש מהמסד בתחילת הריצה (ומנורמל אחרי שהפונקציות מוגדרות)
const AIRPORTS = rd('airports.json', {}); // שם, קו רוחב, קו אורך, אזור זמן — לבחירה לפי נקודת יעד
const CITY = (c) => cfg.cities[c] || (AIRPORTS[c] && AIRPORTS[c][0]) || c;
const AIR = { elal: 'El Al' };

// --- נוסעים: מבוגרים (1), ילדים 2–11 (2), תינוקות על הברכיים (4) ---
const paxOf = (w) => { const p = w.pax || {}; return { adults: Math.max(1, Math.min(9, +p.adults || 1)), children: Math.max(0, Math.min(8, +p.children || 0)), infants: Math.max(0, Math.min(4, +p.infants || 0)) }; };
const paxBytes = (p) => [...Array(p.adults).fill(1), ...Array(p.children).fill(2), ...Array(p.infants).fill(4)];
const paxKey = (p) => (p.adults === 1 && !p.children && !p.infants) ? '' : `|a${p.adults}c${p.children}i${p.infants}`;
const paxText = (p) => [`${p.adults} ${p.adults === 1 ? 'מבוגר' : 'מבוגרים'}`, p.children ? `${p.children} ${p.children === 1 ? 'ילד' : 'ילדים'}` : '', p.infants ? `${p.infants} ${p.infants === 1 ? 'תינוק' : 'תינוקות'}` : ''].filter(Boolean).join(', ');
const paxCount = (p) => p.adults + p.children + p.infants;

// --- כתובת חיפוש של Google Flights (כיוון אחד, תיירים, ישיר) ---
function tfs(date, from, to, pax = { adults: 1, children: 0, infants: 0 }) {
  const s = (t) => Buffer.from(t, 'utf8');
  const field = (tag, buf) => Buffer.concat([Buffer.from([tag, buf.length]), buf]);
  // 0x28 0x00 = רק טיסות ישירות; 08 01 לפני הקוד = "שדה תעופה" (בלי זה גוגל לא מזהה את השדה — מאז דצמבר 2026)
  const inner = Buffer.concat([field(0x12, s(date)), Buffer.from([0x28, 0]), field(0x6a, Buffer.concat([Buffer.from([8, 1]), field(0x12, s(from))])), field(0x72, Buffer.concat([Buffer.from([8, 1]), field(0x12, s(to))]))]);
  return Buffer.concat([field(0x1a, inner), field(0x42, Buffer.from(paxBytes(pax))), Buffer.from([0x48, 1, 0x98, 1, 2])]).toString('base64');
}
// קישור לאנשים: הלוך-חזור, ישיר, בעברית
function gfRound(o, b, from, to, pax = { adults: 1, children: 0, infants: 0 }) {
  const s = (t) => Buffer.from(t, 'utf8');
  const f = (tag, buf) => Buffer.concat([Buffer.from([tag, buf.length]), buf]);
  const leg = (d, a, c) => f(0x1a, Buffer.concat([f(0x12, s(d)), Buffer.from([0x28, 0]), f(0x6a, Buffer.concat([Buffer.from([8, 1]), f(0x12, s(a))])), f(0x72, Buffer.concat([Buffer.from([8, 1]), f(0x12, s(c))]))]));
  const tfs = Buffer.concat([leg(o, from, to), leg(b, to, from), f(0x42, Buffer.from(paxBytes(pax))), Buffer.from([0x48, 1, 0x98, 1, 1])]).toString('base64');
  return `https://www.google.com/travel/flights/search?tfs=${encodeURIComponent(tfs)}&hl=iw&gl=IL&curr=ILS`;
}
const gfUrl = (date, from, to, pax) => `https://www.google.com/travel/flights/search?tfs=${encodeURIComponent(tfs(date, from, to, pax))}&hl=en&curr=ILS`;

function days(a, b) {
  const out = [];
  for (let d = new Date(a + 'T12:00:00Z'); d <= new Date(b + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() + 1)) out.push(d.toISOString().slice(0, 10));
  return out;
}

function parse(text) {
  const L = text.split('\n').map((x) => x.trim());
  const res = [];
  for (let i = 0; i < L.length; i++) {
    if (!/^₪[\d,]+$/.test(L[i])) continue;
    const blk = L.slice(Math.max(0, i - 14), i);
    const ti = blk.findIndex((x) => /^\d{1,2}:\d\d\s[AP]M/.test(x));
    if (ti < 0) continue;
    const b = blk.slice(ti);
    const clean = (x) => (x || '').replace(/ /g, ' ');
    res.push({
      dep: clean(b[0]), arr: clean(b[2]),
      air: (b[3] || '').replace(/Operated by.*/, '').trim(),
      stops: b.find((x) => /Nonstop|\d stops?/.test(x)) || '',
      route: (b.find((x) => /^[A-Z]{3}–[A-Z]{3}$/.test(x)) || ''),
      price: +L[i].replace(/[₪,]/g, ''),
    });
  }
  return res.sort((a, b) => a.price - b.price);
}

async function scanOne(ctx, url) {
  let none = 0; // "אין תוצאות" — מאמינים רק אם זה חזר פעמיים
  for (let k = 0; k < 3; k++) {
    const p = await ctx.newPage();
    try {
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      for (let i = 0; i < 30; i++) {
        await p.waitForTimeout(1000);
        const t = await p.evaluate(() => document.body.innerText);
        if (/No results returned|No options matching/i.test(t)) { if (++none >= 2) { await p.close(); return { status: 'NONE', res: [] }; } break; }
        if (/^₪[\d,]+$/m.test(t) && /\d{1,2}:\d\d\s[AP]M/.test(t)) { // יש כבר טיסות עם מחיר בדף
          // מחכים שהדף יסיים לטעון: בלי "Fetching results" ומספר המחירים לא משתנה
          const settle = async (max) => {
            let last = -1;
            for (let j = 0; j < max; j++) {
              await p.waitForTimeout(1500);
              const tx = await p.evaluate(() => document.body.innerText);
              const n = (tx.match(/₪[\d,]+/g) || []).length;
              if (n > 0 && n === last) return true; // מספר המחירים לא השתנה — הדף סיים להיטען
              last = n;
            }
            return false;
          };
          // גוגל עוד טוען — לא שומרים תוצאה חלקית, מנסים שוב
          if (!(await settle(20))) break;
          try { const more = p.getByText('View more flights'); if (await more.count()) { await more.first().click(); if (!(await settle(14))) break; } } catch {}
          const res = parse(await p.evaluate(() => document.body.innerText));
          await p.close();
          if (res.length) return { status: 'OK', res: res.filter((x, i) => i < 4 || x.stops === 'Nonstop' || x.air.startsWith('El Al')) };
          break;
        }
      }
    } catch {}
    await p.close().catch(() => {});
  }
  return { status: 'FAIL', res: [] };
}

// הטיסה הכי זולה שמתאימה לטיול: ישירה, ואם נבחרה חברה — רק שלה
// --- אפשרויות של טיול: חברות, גמישות בתאריכים, שעות המראה ---
const AIR_HE = { 'El Al': 'אל על', Israir: 'ישראייר', Arkia: 'ארקיע', Lufthansa: 'לופטהנזה', SWISS: 'סוויס', ITA: 'ITA', Austrian: 'אוסטריאן', 'Wizz Air': 'ויז אייר', easyJet: 'איזיג׳ט', Ryanair: 'ריינאייר', Aegean: 'אג׳יאן' };
const cap = (v) => Math.min(3, Math.max(-1, +v || 0));
const ba = (val, flex, dir, side) => val != null ? cap(val) : (!dir || dir === 'both' || dir === side) ? cap(flex) : 0;
// חלון זמנים ("החל מ... עד...") ← תאריך מרכזי + כמה ימים לפני ואחרי (גם חלקי יום)
function fromWindow(from, to) {
  const f = Date.parse(from + ':00Z'), t = Date.parse(to + ':00Z');
  if (!(f < t)) return null;
  const mid = new Date((f + t) / 2).toISOString().slice(0, 10);
  const b0 = Date.parse(mid + 'T00:00:00Z');
  return { base: mid, before: Math.min(3, Math.max(0, (b0 - f) / 864e5)), after: Math.min(3, Math.max(-1, (t - (b0 + 864e5)) / 864e5)) };
}
function norm(w) {
  const o = w.outFrom && w.outTo && fromWindow(w.outFrom, w.outTo), k = w.backFrom && w.backTo && fromWindow(w.backFrom, w.backTo);
  if (o) w = { ...w, out: o.base, flexOutBefore: o.before, flexOutAfter: o.after, flexOutDir: undefined };
  if (k) w = { ...w, back: k.base, flexBackBefore: k.before, flexBackAfter: k.after, flexBackDir: undefined };
  const airlines = Array.isArray(w.airlines) ? w.airlines : w.airline === 'elal' ? ['El Al'] : [];
  return { ...w, airlines, flexOut: Math.min(3, Math.max(0, +w.flexOut || 0)), flexBack: Math.min(3, Math.max(0, +w.flexBack || 0)), outHours: w.outHours || null, backHours: w.backHours || null,
    // כמה גמישות לפני התאריך ואחריו (בימים; 0.25 = 6 שעות). תיקים ישנים: flex + כיוון
    outBefore: ba(w.flexOutBefore, w.flexOut, w.flexOutDir, 'before'), outAfter: ba(w.flexOutAfter, w.flexOut, w.flexOutDir, 'after'),
    backBefore: ba(w.flexBackBefore, w.flexBack, w.flexBackDir, 'before'), backAfter: ba(w.flexBackAfter, w.flexBack, w.flexBackDir, 'after'),
    noShabbat: w.noShabbat !== false };
}
const depHour = (dep) => { const m = /(\d{1,2}):(\d\d)\s*([AP])M/.exec(dep || ''); if (!m) return null; return (+m[1] % 12) + (m[3] === 'P' ? 12 : 0) + +m[2] / 60; };
const inHours = (dep, r) => { if (!r) return true; const h = depHour(dep); return h != null && h >= r[0] && h < r[1]; };
const match = (w, hours) => (x) => x.stops === 'Nonstop'
  && (!w.airlines.length || w.airlines.some((a) => x.air.toLowerCase().includes(a.toLowerCase())))
  && inHours(x.dep, hours);
const shift = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const around = (d, before, after) => { const today = new Date().toISOString().slice(0, 10); const o = []; for (let i = -Math.ceil(before); i <= Math.ceil(after); i++) { const x = shift(d, i); if (x >= today) o.push(x); } return o; };
// גמישות בשעות/ימים: flex בימים (0.25 = 6 שעות, 0.5 = 12 שעות). הטיסה צריכה להמריא
// מ-flex לפני תחילת היום שנבחר ועד flex אחרי סופו
// הטיסה צריכה להמריא מ-before לפני תחילת היום שנבחר ועד after אחרי סופו (בימים)
const inFlex = (d, base, before, after, dep) => {
  if (!before && !after) return d === base;
  const h = depHour(dep); if (h == null) return false;
  const t = (new Date(d + 'T12:00:00Z') - new Date(base + 'T12:00:00Z')) / 36e5 + h;
  return t >= -before * 24 && t < 24 + after * 24;
};
// שבת וחג (shabbat.mjs) — נטען בתחילת הריצה
let shabbatOk = () => true;
const airLabel = (w) => !w.airlines.length ? 'כל החברות' : w.airlines.map((a) => AIR_HE[a] || a).join(', ');
const pick = (res, fn) => (res || []).find(fn) || null; // res ממוין לפי מחיר

// --- הלוך-חזור בכרטיס אחד: בדרך כלל זול בהרבה משני כרטיסים לכיוון אחד (למשל באל על) ---
function tfsRT(o, b, from, to, pax) {
  const s = (t) => Buffer.from(t, 'utf8');
  const f = (tag, buf) => Buffer.concat([Buffer.from([tag, buf.length]), buf]);
  const leg = (d, a, c) => f(0x1a, Buffer.concat([f(0x12, s(d)), Buffer.from([0x28, 0]), f(0x6a, Buffer.concat([Buffer.from([8, 1]), f(0x12, s(a))])), f(0x72, Buffer.concat([Buffer.from([8, 1]), f(0x12, s(c))]))]));
  return Buffer.concat([leg(o, from, to), leg(b, to, from), f(0x42, Buffer.from(paxBytes(pax))), Buffer.from([0x48, 1, 0x98, 1, 1])]).toString('base64');
}
// מחכים שיהיו מחירים בדף ושמספרם יפסיק להשתנות
async function waitList(p, max) {
  let last = -1;
  for (let i = 0; i < max; i++) {
    await p.waitForTimeout(1500);
    const t = await p.evaluate(() => document.body.innerText);
    if (/No results returned|No options matching/i.test(t)) return 'NONE';
    const n = (t.match(/^₪[\d,]+$/gm) || []).length;
    if (n > 0 && n === last) return t;
    last = n;
  }
  return null;
}
// "טבלת תאריכים" של גוגל: מחיר הלוך-חזור לכל צירוף של 3 ימים לפני ואחרי כל תאריך (7×7)
const MON = { Jan: 0, Feb: 1, Mar: 2, Apr: 3, May: 4, Jun: 5, Jul: 6, Aug: 7, Sep: 8, Oct: 9, Nov: 10, Dec: 11 };
function gridDate(txt, near) { // "Aug 19" → YYYY-MM-DD, השנה הקרובה לתאריך near
  const m = /([A-Z][a-z]{2}) (\d{1,2})/.exec(txt); if (!m) return null;
  const y = +near.slice(0, 4); let best = null;
  for (const yy of [y - 1, y, y + 1]) { const d = new Date(Date.UTC(yy, MON[m[1]], +m[2], 12)); if (!best || Math.abs(d - new Date(near + 'T12:00:00Z')) < Math.abs(best - new Date(near + 'T12:00:00Z'))) best = d; }
  return best.toISOString().slice(0, 10);
}
const gridMemo = {};
async function gridSearch(ctx, o, b, from, to, pax) {
  const key = [o, b, from, to, JSON.stringify(pax)].join('|');
  if (!gridMemo[key]) gridMemo[key] = gridSearch1(ctx, o, b, from, to, pax);
  return gridMemo[key];
}
async function gridSearch1(ctx, o, b, from, to, pax) {
  const url = `https://www.google.com/travel/flights/search?tfs=${encodeURIComponent(tfsRT(o, b, from, to, pax))}&hl=en&curr=ILS`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const p = await ctx.newPage();
    try {
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      await waitList(p, 30);
      const btn = p.getByRole('button', { name: /Date grid/i });
      if (!(await btn.count())) throw new Error('אין טבלת תאריכים');
      await btn.first().click();
      let cells = [];
      for (let i = 0; i < 30; i++) {
        await p.waitForTimeout(1500);
        cells = await p.evaluate(() => [...document.querySelectorAll('[role=dialog] [role=button][aria-label]')].map((e) => e.getAttribute('aria-label')).filter((a) => /^₪[\d,]+, [A-Z][a-z]{2} \d{1,2} to [A-Z][a-z]{2} \d{1,2}$/.test(a)));
        if (cells.length >= 10 && cells.length === (p._lastCells || 0)) break; // הטבלה סיימה להיטען (מספר המשבצות לא השתנה)
        p._lastCells = cells.length;
      }
      if (!cells.length) throw new Error('הטבלה לא נטענה');
      const grid = {};
      for (const a of cells) {
        const [, pr, d1, d2] = /^₪([\d,]+), (.+) to (.+)$/.exec(a);
        grid[`${gridDate(d1, o)}|${gridDate(d2, b)}`] = +pr.replace(/,/g, '');
      }
      return { status: 'OK', grid };
    } catch { } finally { await p.close().catch(() => {}); }
  }
  return { status: 'FAIL' };
}

// okOut/okBack: אילו טיסות מתאימות (חברה, שעות, גמישות, שבת). מחזיר את הצירוף הזול: מחיר כולל לכל הנוסעים
async function rtSearch(ctx, o, b, from, to, pax, okOut, okBack) {
  const log = [];
  const url = `https://www.google.com/travel/flights/search?tfs=${encodeURIComponent(tfsRT(o, b, from, to, pax))}&hl=en&curr=ILS`;
  for (let attempt = 0; attempt < 2; attempt++) {
    const p = await ctx.newPage();
    try {
      await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
      const t = await waitList(p, 30);
      if (t === 'NONE') { if (attempt === 0) { log.push(`${o}/${b}: "אין תוצאות" — מנסים שוב`); continue; } return { status: 'NONE', log }; }
      if (!t) throw new Error('לא נטען');
      const outs = parse(t).filter((x) => (!x.route || x.route === `${from}–${to}`) && okOut(x)).slice(0, 3);
      log.push(`${o}/${b} הלוך: ${outs.map((x) => x.air + ' ' + x.dep + ' ₪' + x.price).join(', ') || 'אין'}`);
      if (!outs.length) return { status: 'NONE', log };
      for (const c of outs) {
        const before = p.url();
        const item = p.locator('li').filter({ hasText: c.air.split(/[ ,]/)[0] }).filter({ hasText: c.dep.split(' ')[0] });
        if (!(await item.count())) continue;
        await item.first().click();
        await p.waitForURL((u) => u.toString() !== before, { timeout: 20000 }).catch(() => {});
        // מחכים שתופיע רשימת טיסות החזור (המסלול ההפוך)
        let rows = [];
        for (let i = 0; i < 20 && !rows.length; i++) {
          await p.waitForTimeout(1500);
          rows = parse(await p.evaluate(() => document.body.innerText)).filter((x) => x.route === `${to}–${from}`);
        }
        await waitList(p, 6);
        rows = parse(await p.evaluate(() => document.body.innerText)).filter((x) => x.route === `${to}–${from}`);
        const back = rows.filter(okBack)[0];
        log.push(`  נבחר ${c.air} ${c.dep} → חזור: ${rows.map((x) => x.air + ' ' + x.dep + ' ₪' + x.price).join(', ') || 'לא נטען'}`);
        if (back) return { status: 'OK', price: back.price, out: { ...c, price: undefined }, back: { ...back, price: undefined }, log };
        await p.goBack({ waitUntil: 'domcontentloaded' }).catch(() => {});
        await waitList(p, 20);
      }
      return { status: 'NONE', log };
    } catch (e) { log.push('שגיאה: ' + (e.message || e)); } finally { await p.close().catch(() => {}); }
  }
  return { status: 'FAIL', log };
}

let settings = {};
// הטיולים נשמרים במסד (Supabase) — מה שהוגדר באתר
// משתמשים (כמה חשבונות): uid ← { name, whatsapp, tg_chat, settings, admin }. null = מצב ישן, משתמש אחד
let USERS = null, PENDING = [];
const SCAN_KEY = process.env.TEXTMEBOT_APIKEY ? 'flights-scan:' + process.env.TEXTMEBOT_APIKEY : '';
const ownerName = (owner) => (owner && USERS && USERS[owner] && USERS[owner].name) || '';
const adminId = () => (USERS && Object.keys(USERS).find((id) => USERS[id].admin)) || null;
// שליחה למשתמש: המנהל (או מצב ישן) — לערוצים שב-GitHub; משתמש אחר — לטלגרם ולוואטסאפ שלו
// שבת וחג: לא שולחים. רושמים למי היו הודעות, ובמוצאי שבת שולחים לו הודעה אחת עם המצב העדכני
let quietNow = () => false, QUIET = false;
const QUIET_PENDING = new Set();
async function sendTo(owner, text) {
  if (QUIET) { QUIET_PENDING.add(owner || '-'); console.log('🕯️ נדחה למוצאי שבת:', owner || 'מנהל'); return; }
  const u = owner && USERS && USERS[owner];
  const channels = u ? (u.settings || {}).channels : undefined;
  if (!u || u.admin) return notify.send(text, { channels });
  return notify.send(text, { user: true, telegram: u.tg_chat || null, whatsapp: u.whatsapp || null, channels });
}
// הודעת פתיחה (עם כרטיס איש הקשר של המערכת) למשתמש שאושר ושמר מספר שעוד לא אומת — פעם אחת לכל מספר
const SYSNUM = '053-828-3601', VCF = 'https://484963-ctrl.github.io/flight-tracker/contact.vcf';
async function sendIntros() {
  if (!USERS || QUIET || !process.env.TEXTMEBOT_APIKEY) return;
  const sb = cfg.supabase;
  for (const [id, u] of Object.entries(USERS)) {
    if (!u.wa_intro_due) continue;
    const x = await fetch(`${sb.url}/rest/v1/rpc/ft_scan_intro`, { method: 'POST', headers: { apikey: sb.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: SCAN_KEY, p_uid: id }) }).then((r) => r.json()).catch(() => null);
    if (!x || !x.whatsapp) continue;
    const to = '+' + String(x.whatsapp).replace(/\D/g, ''), key = process.env.TEXTMEBOT_APIKEY;
    const post = (params) => fetch('https://api.textmebot.com/send.php', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: Object.entries({ apikey: key, recipient: to, ...params }).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&') }).catch(() => {});
    await post({ text: `שלום${x.name ? ' ' + x.name : ''}! 👋\nכאן מעקב הטיסות ✈️ — החשבון שלך אושר.\n\nכדי שההתראות יגיעו אליך:\n1. שומרים באנשי הקשר את המספר של המערכת: ${SYSNUM} (אפשר ללחוץ על כרטיס איש הקשר שמתחת)\n2. שולחים כאן "שלום"\n\nאם לא נרשמת — אפשר להתעלם מההודעה.` });
    await new Promise((r) => setTimeout(r, 6000));
    await post({ document: VCF, filename: 'מעקב טיסות.vcf', text: '📇 לוחצים כאן כדי לשמור את מעקב הטיסות באנשי הקשר' });
    console.log('הודעת פתיחה נשלחה למשתמש שאושר');
    await new Promise((r) => setTimeout(r, 6000));
  }
}
async function sendNotes(notes) {
  for (const owner of [...new Set(notes.map((n) => n.owner))]) {
    const target = owner == null ? adminId() : owner;
    await sendTo(target, notes.filter((n) => n.owner === owner).map((n) => n.text).join('\n\n'));
  }
}
async function loadWatches() {
  const sb = cfg.supabase;
  if (!sb) return;
  if (SCAN_KEY) try {
    const r = await fetch(`${sb.url}/rest/v1/rpc/ft_scan_get`, { method: 'POST', headers: { apikey: sb.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: SCAN_KEY }) });
    const us = r.ok ? await r.json() : null;
    if (Array.isArray(us) && us.length) {
      USERS = {}; const all = [];
      for (const u of us) { USERS[u.id] = u; for (const w of u.watches || []) if (w && w.id) all.push({ ...w, owner: u.id }); }
      watches = all; wr('.cache-watches.json', all);
      try { const p = await fetch(`${sb.url}/rest/v1/rpc/ft_scan_pending`, { method: 'POST', headers: { apikey: sb.key, 'Content-Type': 'application/json' }, body: JSON.stringify({ key: SCAN_KEY }) }); PENDING = p.ok ? (await p.json()) || [] : []; } catch {}
      console.log(`${us.length} משתמשים, ${all.length} טיולים`);
      return;
    }
  } catch (e) { console.log('חשבונות: לא נטען —', e.message); }
  try {
    const r = await fetch(`${sb.url}/rest/v1/rpc/flight_get_watches`, { method: 'POST', headers: { apikey: sb.key, 'Content-Type': 'application/json' }, body: '{}' });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    const w = await r.json();
    if (Array.isArray(w)) { watches = w.map(norm); wr('.cache-watches.json', w); }
    // לאן לשלוח התראות — נבחר באתר
    const r2 = await fetch(`${sb.url}/rest/v1/rpc/flight_get_settings`, { method: 'POST', headers: { apikey: sb.key, 'Content-Type': 'application/json' }, body: '{}' });
    if (r2.ok) { const st = await r2.json(); if (st && st.channels) notify.setChannels(st.channels); settings = st || {}; }
  } catch (e) { console.log('לא הצלחתי לטעון את הטיולים מהמסד, משתמש בקובץ:', e.message); }
}

// שער הדולר להצגת מחיר בדולרים באתר: קודם שער השוק העדכני (מתעדכן כל דקה בשעות המסחר),
// ואם הוא לא זמין — השער היציג של בנק ישראל, ואחריו הבנק המרכזי האירופי
let FX = null; // שער הדולר — לפני שבונים הודעות
async function getFx(prevFx) {
  const tries = [
    async () => {
      const d = await (await fetch('https://query1.finance.yahoo.com/v8/finance/chart/ILS=X?interval=1m&range=1d', { headers: { 'User-Agent': 'Mozilla/5.0' } })).json();
      const m = d.chart.result[0].meta;
      return { rate: m.regularMarketPrice, t: new Date(m.regularMarketTime * 1000).toISOString(), src: 'שער השוק' };
    },
    async () => { const d = await (await fetch('https://boi.org.il/PublicApi/GetExchangeRate?key=USD')).json(); return { rate: d.currentExchangeRate, t: d.lastUpdate, src: 'שער יציג, בנק ישראל' }; },
    async () => { const d = await (await fetch('https://api.frankfurter.app/latest?from=USD&to=ILS', { redirect: 'follow' })).json(); return { rate: d.rates.ILS, t: d.date + 'T14:00:00Z', src: 'הבנק המרכזי האירופי' }; },
  ];
  for (const t of tries) { try { const r = await t(); if (r.rate > 1 && r.rate < 10) return r; } catch {} }
  return prevFx || null;
}

// מצב הערוצים לאתר: מחובר? מתי נשלח לאחרונה? הצליח?
function saveChannelStatus() {
  const prev = rd('data/channels.json', {});
  const conf = notify.configured();
  const out = {};
  for (const k of ['telegram', 'whatsapp', 'email']) out[k] = { configured: conf[k], last: notify.status[k] || (prev[k] && prev[k].last) || null };
  wr('data/channels.json', out);
}

(async () => {
  try { const sh = await import('./shabbat.mjs'); shabbatOk = sh.makeChecker({ ...(cfg.shabbat || {}), places: AIRPORTS }); quietNow = sh.makeQuiet(); } catch (e) { console.log('שבת: לא נטען —', e.message); }
  QUIET = quietNow();
  if (QUIET) console.log('🕯️ שבת/חג — לא שולחים הודעות עד צאת השבת');
  await loadWatches();
  watches = watches.map(norm);
  // כמה יעדים בטיול אחד (למשל לטירול: מינכן, אינסברוק, מילאנו, ונציה) — כל יעד נבדק בנפרד, והזול נבחר
  const citiesOf = (w) => [...new Set((Array.isArray(w.cities) && w.cities.length ? w.cities : [w.city]).filter(Boolean))];
  const mkSubs = (list) => list.flatMap((w) => citiesOf(w).map((c) => ({ ...w, city: c, id: citiesOf(w).length > 1 ? `${w.id}@${c}` : w.id, parent: w.id })));
  let subs = mkSubs(watches);
  const allWatches = watches;
  const now = new Date();
  const prev = rd('data/latest.json', {});
  const legsPrev = prev.legs || {};
  const wHist = rd('data/watch-history.json', {});
  const state = rd('data/state.json', {});
  const sys = (state._sys = state._sys || {});
  // הבדיקה המהירה רצה ב-job נפרד (quick.yml) וכותבת רק ל-data/quick.json ול-data/state-quick.json
  const QUICK = !!process.env.QUICK;
  const quickF = rd('data/quick.json', { watches: {} });
  const sq = rd('data/state-quick.json', {});
  for (const [id, q] of Object.entries(sq)) {
    if (id.startsWith('_') || !q) continue;
    const st = (state[id] = state[id] || {});
    if (!st.firstDone && q.firstDone) st.firstDone = q.firstDone;
    if (st.last == null && q.last != null) st.last = q.last;
    if (st.under == null && q.under != null) st.under = q.under;
    if (st.alertP == null && q.alertP != null) st.alertP = q.alertP;
  }
  const notes = []; // { owner, text } — owner null = מערכת (למנהל)
  const note = (owner, text) => notes.push({ owner: owner || null, text });
  // בדיקה מהירה (ONLY_NEW): רק טיולים חדשים או ששונו — כדי שהתוצאה שלהם תגיע תוך כמה דקות
  const ONLY_NEW = QUICK || !!process.env.ONLY_NEW;
  if (ONLY_NEW) {
    watches = watches.filter((w) => (!(prev.watches || {})[w.id] && !quickF.watches[w.id]) || !(state[w.id] && state[w.id].firstDone));
    if (QUICK && !process.env.OWNER) {
      // 1) "שלח הודעת בדיקה" מהאתר — מיד (מצב כל הטיולים של המשתמש, לפי הבדיקה האחרונה)
      FX = prev.fx || null;
      const td = (sq._test = sq._test || { ...(sys.testDoneU || {}) }); // בפעם הראשונה — מה שהבדיקה הרגילה כבר שלחה
      const merged0 = { ...(prev.watches || {}) };
      for (const [id, r] of Object.entries(quickF.watches || {})) if (!merged0[id] || (r.t && r.t > (prev.updated || ''))) merged0[id] = r;
      let dirty = false;
      if (USERS) for (const [id, u] of Object.entries(USERS)) { const t = (u.settings || {}).testAt; if (t && t !== td[id]) { td[id] = t; dirty = true;
        await sendTo(id, statusMessage(allWatches.filter((w) => w.owner === id), merged0, '✅ בדיקה: מעקב הטיסות מחובר ועובד. ככה נראים הטיולים שלך עכשיו:', ownerName(id))); } }
      if (dirty) wr('data/state-quick.json', sq);
      await sendIntros(); // משתמש שאושר עכשיו — הודעת פתיחה תוך דקה
      // 2) טיולים חדשים — בדיקה נפרדת לכל משתמש (כל אחד מקבל את התוצאה שלו בלי לחכות לאחרים)
      const owners = [...new Set(watches.map((w) => w.owner || '-'))];
      console.log(`בדיקה מהירה: ${watches.length} טיולים חדשים, ${owners.length} משתמשים`);
      for (const o of owners) {
        try { require('child_process').execFileSync(process.execPath, [__filename], { env: { ...process.env, OWNER: o }, stdio: 'inherit', timeout: 20 * 60e3 }); }
        catch (e) { console.log('בדיקה מהירה נכשלה למשתמש', o, e.message); }
      }
      return;
    }
    if (QUICK) watches = watches.filter((w) => (w.owner || '-') === process.env.OWNER);
    subs = mkSubs(watches);
    console.log(`בדיקה מהירה: ${watches.length} טיולים חדשים/ששונו`);
    if (QUICK && !watches.length) return;
  }
  // כמה פעמים לבדוק כל טיול (הטיולים של המנהל — תמיד כל חצי שעה) — לפי כמה הטיסה קרובה: עד חודש — כל ריצה (חצי שעה), עד חצי שנה — כל שעתיים, רחוק יותר — כל 12 שעות
  const dueEvery = (w) => { const days = (new Date((w.outFrom || w.out || '').slice(0, 10) + 'T12:00:00Z') - now) / 864e5; return days <= 31 ? 0 : days <= 183 ? 2 * 3600e3 - 5 * 60e3 : 12 * 3600e3 - 5 * 60e3; };
  const skipped = [];
  if (!ONLY_NEW && !process.env.FULL) {
    const keep = [];
    for (const w of watches) {
      const st = state[w.id] || {}, ev = USERS && USERS[w.owner] && USERS[w.owner].admin ? 0 : dueEvery(w), have = (prev.watches || {})[w.id] || quickF.watches[w.id];
      if (ev && have && st.lastChk && now - new Date(st.lastChk) < ev) skipped.push(w); else keep.push(w);
    }
    if (skipped.length) { console.log(`לא נבדקים הפעם (טיסה רחוקה, נבדקו לאחרונה): ${skipped.length}`); watches = keep; subs = mkSubs(watches); }
  }
  // הבדיקות נעצרו לזמן ארוך? מודיעים שחזרו לעבוד
  if (!ONLY_NEW && prev.updated && now - new Date(prev.updated) > 90 * 60e3 && sys.gapFor !== prev.updated) {
    const h = Math.round((now - new Date(prev.updated)) / 36e5 * 10) / 10;
    note(null, `⚠️ הבדיקות של המחירים לא רצו ${h} שעות (תקלה אצל GitHub). עכשיו הן חזרו לעבוד.`);
    sys.gapFor = prev.updated;
  }

  // אילו חיפושים צריך: שני כיוונים לכל טיול, ופעם ביום גם סקירת כל התאריכים
  const legs = {};
  // המחיר בגוגל הוא לכל הנוסעים יחד — חיפוש נפרד לכל הרכב נוסעים
  const add = (from, to, date, pax) => { legs[`${from}|${to}|${date}${pax ? paxKey(pax) : ''}`] = { from, to, date, pax: pax || null, url: gfUrl(date, from, to, pax) }; };
  for (const w of subs) {
    const p = paxOf(w);
    for (const d of around(w.out, w.outBefore, w.outAfter)) add(cfg.origin, w.city, d, p);
    for (const d of around(w.back, w.backBefore, w.backAfter)) add(w.city, cfg.origin, d, p);
  }
  const ov = cfg.overview;
  const overviewDue = !ONLY_NEW && ov && ov.on && (process.env.FULL || !prev.overviewAt || now - new Date(prev.overviewAt) > 20 * 3600e3);
  if (overviewDue) for (const c of (ov.cities || Object.keys(cfg.cities))) {
    for (const d of days(ov.outFrom, ov.outTo)) add(cfg.origin, c, d);
    for (const d of days(ov.backFrom, ov.backTo)) add(c, cfg.origin, d);
  }

  const keys = Object.keys(legs);
  console.log(`${watches.length} טיולים, ${keys.length} חיפושים${overviewDue ? ' (כולל סקירה יומית)' : ''}`);
  const browser = await chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {});
  const ctx = await browser.newContext({ locale: 'en-US' });
  let idx = 0;
  await Promise.all(Array.from({ length: +(process.env.PARALLEL || 5) }, async () => {
    while (idx < keys.length) {
      const k = keys[idx++];
      const r = await scanOne(ctx, legs[k].url);
      process.stdout.write(r.status === 'OK' ? '.' : r.status === 'NONE' ? 'o' : 'x');
      legs[k] = { ...legs[k], ...r, t: now.toISOString() };
    }
  }));
  // סבב שני לחיפושים שלא נטענו — בדפדפן חדש, אחד אחד
  const failed = keys.filter((k) => legs[k].status === 'FAIL');
  if (failed.length) {
    process.stdout.write(' | סבב שני: ');
    const ctx2 = await browser.newContext({ locale: 'en-US' });
    for (const k of failed) {
      const r = await scanOne(ctx2, legs[k].url);
      process.stdout.write(r.status === 'OK' ? '.' : r.status === 'NONE' ? 'o' : 'x');
      if (r.status !== 'FAIL') legs[k] = { ...legs[k], ...r, t: now.toISOString() };
    }
  }
  await browser.close();
  console.log();

  // שומרים גם חיפושים ישנים שלא נבדקו הפעם (הסקירה היומית); דף שלא נטען — המחיר הקודם, מסומן כישן
  const merged = { ...legsPrev };
  for (const [k, r] of Object.entries(legs)) merged[k] = r.status === 'FAIL' && legsPrev[k] && legsPrev[k].res.length ? { ...legsPrev[k], stale: true } : r;
  // סימון לכל טיסה אם היא בסדר מבחינת שבת וחג (לטבלת "כל התאריכים" באתר)
  for (const r of Object.values(merged)) for (const x of r.res || []) x.sh = shabbatOk(r.date, x.dep, x.arr, r.from, r.to);
  // נטען = יש תוצאות (OK) או שגוגל ענה שאין טיסות (NONE). רק FAIL = הדף לא נטען
  const okCount = Object.values(legs).filter((r) => r.status === 'OK' || r.status === 'NONE').length;
  if (keys.length && okCount < keys.length * 0.3) {
    console.log(`רק ${okCount}/${keys.length} נטענו — לא שומרים`);
    sys.fails = (sys.fails || 0) + 1;
    if (sys.fails === 3) note(null, '⚠️ שלוש בדיקות ברצף לא הצליחו לקרוא מחירים מגוגל. ממשיכים לנסות כל חצי שעה — אודיע כשזה יסתדר.');
    if (QUICK) return; // הבדיקה המהירה לא נוגעת במצב של הבדיקה הרגילה
    wr('data/state.json', state);
    await sendNotes(notes);
    return;
  }
  if (sys.fails >= 3) note(null, '✅ קריאת המחירים מגוגל חזרה לעבוד.');
  sys.fails = 0;

  const alerts = [];
  // בבדיקה מהירה — שאר הטיולים נשארים עם התוצאות הקודמות
  const wOut = ONLY_NEW ? Object.fromEntries(Object.entries(prev.watches || {}).filter(([id]) => allWatches.some((w) => w.id === id))) : {};
  for (const w of skipped) { const x = (prev.watches || {})[w.id] || quickF.watches[w.id]; if (x) wOut[w.id] = x; }
  // שלב 1: לפי המחירים לכיוון אחד — אילו צירופי תאריכים כדאי לבדוק כהלוך-חזור
  const plan = {};
  for (const w of subs) {
    let allLoaded = true;
    const okO = (d) => { const m = match(w, w.outHours); return (x) => m(x) && inFlex(d, w.out, w.outBefore, w.outAfter, x.dep) && (!w.noShabbat || shabbatOk(d, x.dep, x.arr, cfg.origin, w.city)); };
    const okB = (d) => { const m = match(w, w.backHours); return (x) => m(x) && inFlex(d, w.back, w.backBefore, w.backAfter, x.dep) && (!w.noShabbat || shabbatOk(d, x.dep, x.arr, w.city, cfg.origin)); };
    const outs = around(w.out, w.outBefore, w.outAfter).map((d) => { const A = merged[`${cfg.origin}|${w.city}|${d}${paxKey(paxOf(w))}`]; if (!A || A.status === 'FAIL') allLoaded = false; return { d, A, ok: okO(d), f: A && pick(A.res, okO(d)) }; });
    const backs = around(w.back, w.backBefore, w.backAfter).map((d) => { const B = merged[`${w.city}|${cfg.origin}|${d}${paxKey(paxOf(w))}`]; if (!B || B.status === 'FAIL') allLoaded = false; return { d, B, ok: okB(d), f: B && pick(B.res, okB(d)) }; });
    // אורך הטיול (לילות): רק צירופים בטווח שנבחר
    const nMin = +w.nightsMin || 1, nMax = +w.nightsMax || 999;
    const lenOk = (o, k) => { const n = Math.round((new Date(k.d + 'T12:00:00Z') - new Date(o.d + 'T12:00:00Z')) / 864e5); return n >= nMin && n <= nMax; };
    const pairs = [];
    for (const o of outs) for (const k of backs) if (k.d > o.d && lenOk(o, k) && o.f && k.f) pairs.push({ o, k, ow: o.f.price + k.f.price });
    pairs.sort((x, y) => x.ow - y.ow);
    const allDates = [];
    for (const o of outs) for (const k of backs) if (k.d > o.d && lenOk(o, k)) allDates.push({ o, k });
    // יש בכלל טיסה ישירה לשדה הזה בטווח? (בלי קשר להגדרות)
    const anyDirect = [...outs.map((x) => x.A), ...backs.map((x) => x.B)].some((L) => L && L.status === 'OK' && (L.res || []).length);
    const noDirect = allLoaded && ![...outs.map((x) => x.A)].some((L) => L && L.status === 'OK' && (L.res || []).length) || allLoaded && ![...backs.map((x) => x.B)].some((L) => L && L.status === 'OK' && (L.res || []).length);
    plan[w.id] = { pairs, allDates, allLoaded, anyDirect, noDirect, rt: [] };
  }
  // שלב 2: הלוך-חזור (כרטיס אחד).
  //   א. "טבלת תאריכים" — מחיר לכל צירוף תאריכים בטווח (בלי ההגבלות של שבת/חברה/שעות)
  //   ב. בודקים את הצירופים לפי הסדר מהזול, עם ההגבלות, עד שאי אפשר כבר למצוא זול יותר
  // יעד שאין אליו אף טיסה ישירה מתאימה בכל הטווח (לפי החיפוש לכיוון אחד) — לא מחפשים הלוך-חזור, חוסך זמן
  // וגם יעד שהחיפוש לכיוון אחד לא החזיר בו כלום הפעם, אבל יש לו צירוף הלוך-חזור מבדיקה קודמת (24 שעות) — בודקים את הצירוף הזה
  //   (בקבוצה גדולה גוגל מחזיר לפעמים "אין תוצאות" לכרטיס לכיוון אחד, גם כשהלוך-חזור יש)
  const prevRt = (w) => { const r = (state._rt || {})[w.id], b = (state._bp || {})[w.id];
    return [r && [r.od, r.bd, r.t], b && [b.o, b.k, b.t]].some((x) => x && now - new Date(x[2]) < 24 * 3600e3 && plan[w.id].allDates.some((y) => y.o.d === x[0] && y.k.d === x[1])); };
  const needRt = subs.filter((w) => plan[w.id].allDates.length && (plan[w.id].pairs.length || prevRt(w)));
  if (needRt.length) {
    process.stdout.write(`הלוך-חזור (${needRt.length} טיולים): `);
    const rtBrowser = await chromium.launch(process.env.CHROME_FULL ? { executablePath: process.env.CHROME_FULL, args: ['--headless=new'] } : { channel: 'chromium' });
    const rctx = await rtBrowser.newContext({ locale: 'en-US' });
    // בדיקה של יעד אחד: טבלת תאריכים, ואז אימות הצירופים מהזול ליקר עם ההגבלות
    async function doSub(w, ctx, fullIfNoGrid) {
      const P = plan[w.id], px = paxOf(w);
      P.rt = []; P.capped = false;
      let order = P.allDates.slice(); // [{o,k}] כל הצירופים בטווח
      let cap = +(cfg.rtTries || 4);
      if (order.length > 1) {
        const g = await gridSearch(ctx, w.out, w.back, cfg.origin, w.city, px);
        P.grid = g.status;
        if (g.status === 'OK') {
          P.gridMin = Math.min(...Object.values(g.grid));
          // רק צירופים שיש בהם טיסה שמתאימה להגדרות בשני הכיוונים (לפי החיפוש לכיוון אחד) — השאר כבר "נבדקו" ונפסלו
          const okPair = new Set(P.pairs.map((x) => `${x.o.d}|${x.k.d}`));
          P.covered = order.length;
          order = order.map((x) => ({ ...x, g: g.grid[`${x.o.d}|${x.k.d}`] })).filter((x) => x.g != null && okPair.has(`${x.o.d}|${x.k.d}`)).sort((x, y) => x.g - y.g);
        } else if (fullIfNoGrid && order.length <= 12) {
          // הטבלה לא נטענה גם בניסיון השני — בודקים את כל הצירופים אחד אחד (איטי יותר, אבל מלא)
          const ow = Object.fromEntries(P.pairs.map((x) => [`${x.o.d}|${x.k.d}`, x.ow]));
          order = order.filter((x) => ow[`${x.o.d}|${x.k.d}`] != null).sort((x, y) => ow[`${x.o.d}|${x.k.d}`] - ow[`${y.o.d}|${y.k.d}`]);
          cap = order.length; P.grid = 'ALL'; P.covered = P.allDates.length;
        } else order = P.pairs.map((x) => ({ o: x.o, k: x.k })); // בלי טבלה: לפי המחירים לכיוון אחד
      } else P.covered = order.length;
      // קודם — הצירוף שהיה הכי זול בבדיקה הקודמת (אחרת המחיר "קופץ" כשהחיפוש לא מגיע אליו)
      const pw = (prev.watches || {})[w.parent] || {};
      const pc = (pw.cities || []).find((c) => c.city === w.city) || (pw.city === w.city ? pw : null);
      // וגם הצירוף הכי זול שנמצא ב-24 השעות האחרונות (state._bp)
      const bp = ((state._bp = state._bp || {})[w.id]);
      const cands = [pc && pc.rt && pc.outDate && pc.backDate ? [pc.outDate, pc.backDate] : null, bp && now - new Date(bp.t) < 24 * 3600e3 ? [bp.o, bp.k] : null,
        ((r) => r && now - new Date(r.t) < 24 * 3600e3 ? [r.od, r.bd] : null)((state._rt || {})[w.id])].filter(Boolean)
        .filter((c, i, a) => a.findIndex((d) => d[0] === c[0] && d[1] === c[1]) === i);
      for (const [od, kd] of cands.reverse()) {
        const i = order.findIndex((x) => x.o.d === od && x.k.d === kd);
        const x = i >= 0 ? order[i] : P.allDates.find((x) => x.o.d === od && x.k.d === kd);
        if (x && !(order[0] && order[0].prevBest && order[0].o.d === od && order[0].k.d === kd)) { if (i >= 0) order.splice(i, 1); order = [{ ...x, g: undefined, prevBest: true }, ...order]; cap++; }
      }
      let best = null, tries = 0;
      for (const x of order) {
        if (best && x.g != null && x.g >= best.r.price) break;  // גם המחיר בלי הגבלות לא זול יותר — סיימנו
        if (++tries > cap) { P.capped = true; break; }
        const r = await rtSearch(ctx, x.o.d, x.k.d, cfg.origin, w.city, px, x.o.ok, x.k.ok);
        process.stdout.write(r.status === 'OK' ? '.' : r.status === 'NONE' ? 'o' : 'x');
        P.rt.push({ pr: x, r });
        if (r.status === 'OK' && (!best || r.price < best.r.price)) best = { pr: x, r };
      }
      if (best) { const o = state._bp[w.id]; if (!o || best.r.price <= o.price || now - new Date(o.t) > 24 * 3600e3 || (o.o === best.pr.o.d && o.k === best.pr.k.d)) state._bp[w.id] = { o: best.pr.o.d, k: best.pr.k.d, price: best.r.price, t: now.toISOString() }; }
    }
    let wi = 0;
    await Promise.all(Array.from({ length: +(process.env.RT_PARALLEL || 3) }, async () => {
      while (wi < needRt.length) await doSub(needRt[wi++], rctx, false);
    }));
    // סבב שני: יעדים שטבלת התאריכים שלהם לא נטענה — אחד אחד, בדפדפן חדש; ואם שוב לא — בודקים את כל הצירופים
    const again = needRt.filter((w) => plan[w.id].grid === 'FAIL');
    if (again.length) {
      process.stdout.write(` | שוב (${again.length}): `);
      for (const k of Object.keys(gridMemo)) delete gridMemo[k];
      const rctx2 = await rtBrowser.newContext({ locale: 'en-US' });
      for (const w of again) await doSub(w, rctx2, true);
    }
    await rtBrowser.close();
    console.log();
  }
  // שלב 3: לכל טיול — הצירוף הזול. קודם הלוך-חזור; אם לא נטען — לפי שני כרטיסים לכיוון אחד
  const subOut = {};
  for (const w of subs) {
    const { pairs, allLoaded, rt } = plan[w.id];
    const okRt = rt.filter((x) => x.r.status === 'OK').sort((x, y) => x.r.price - y.r.price)[0];
    let best = null, isRt = false;
    const lastRt = ((state._rt = state._rt || {})[w.id]);
    let fromLast = false;
    if (okRt) { best = { price: okRt.r.price, o: { ...okRt.pr.o, f: okRt.r.out }, k: { ...okRt.pr.k, f: okRt.r.back } }; isRt = true;
      state._rt[w.id] = { price: okRt.r.price, od: okRt.pr.o.d, bd: okRt.pr.k.d, out: okRt.r.out, back: okRt.r.back, t: now.toISOString() }; }
    else if (lastRt && now - new Date(lastRt.t) < 24 * 3600e3 && plan[w.id].allDates.some((x) => x.o.d === lastRt.od && x.k.d === lastRt.bd)) {
      // הלוך-חזור לא נטען הפעם — המחיר האחרון של כרטיס הלוך-חזור (ולא סכום של שני כרטיסים, שהוא בדרך כלל הרבה יותר יקר)
      const x = plan[w.id].allDates.find((x) => x.o.d === lastRt.od && x.k.d === lastRt.bd);
      best = { price: lastRt.price, o: { ...x.o, f: lastRt.out }, k: { ...x.k, f: lastRt.back } }; isRt = true; fromLast = true;
    }
    else if (pairs.length) best = { price: pairs[0].ow, o: pairs[0].o, k: pairs[0].k };
    const options = pairs.length;
    const price = best ? best.price : null;
    const a = best && best.o.f, b = best && best.k.f;
    wOut[w.id] = { price, out: a, back: b, outDate: best && best.o.d, backDate: best && best.k.d, options, rt: isRt,
                   combos: plan[w.id].allDates.length, covered: plan[w.id].covered || 0, grid: plan[w.id].grid || null, capped: !!plan[w.id].capped,
                   gridMin: plan[w.id].gridMin != null && price != null && plan[w.id].gridMin < price ? plan[w.id].gridMin : null,
                   outUrl: best && best.o.A && best.o.A.url, backUrl: best && best.k.B && best.k.B.url,
                   stale: fromLast || !!(best && !isRt && ((best.o.A && best.o.A.stale) || (best.k.B && best.k.B.stale))), none: allLoaded && price == null && !plan[w.id].rt.some((x) => x.r.status === 'FAIL') };
    // 'אין טיסות ישירות' — רק אם זה נמצא כבר בבדיקה קודמת (גוגל לפעמים מחזיר 'אין תוצאות' בטעות)
    if (wOut[w.id].price == null && wOut[w.id].none) { const nd = (prev.noDirect || {})[w.city]; wOut[w.id].why = plan[w.id].noDirect ? (nd && typeof nd === 'object' && nd.n >= 1 ? 'nodirect' : 'retry') : 'filters'; }
    // שדה שלא נטען הפעם (בלי מחיר, ולא "אין טיסות ישירות") — התוצאה הטובה האחרונה שלו, עד 12 שעות, באותם תאריכים בטווח
    const LS = (state._last = state._last || {});
    const cur = wOut[w.id];
    if (cur.price != null && !cur.stale) LS[w.id] = { r: cur, t: now.toISOString() }; // רק תוצאה חדשה (לא מבדיקה קודמת) — כדי שהזמן לא יתחדש
    else if (cur.why !== 'nodirect' && LS[w.id] && now - new Date(LS[w.id].t) < 12 * 3600e3
      && plan[w.id].allDates.some((x) => x.o.d === LS[w.id].r.outDate && x.k.d === LS[w.id].r.backDate)) {
      wOut[w.id] = { ...LS[w.id].r, stale: true };
    }
    subOut[w.id] = wOut[w.id];
    if (w.id !== w.parent) delete wOut[w.id];
  }
  FX = await getFx(prev.fx);
  // לכל טיול: היעד הזול מבין היעדים שבחרת
  for (const w of watches) {
    const mine = subs.filter((x) => x.parent === w.id);
    const res = mine.map((x) => ({ city: x.city, r: subOut[x.id] })).filter((x) => x.r);
    const got = res.filter((x) => x.r.price != null).sort((a, b) => a.r.price - b.r.price);
    const top = got[0] || res[0];
    if (!top) continue;
    wOut[w.id] = { ...top.r, city: top.city, cities: mine.length > 1 ? res.map((x) => ({ city: x.city, price: x.r.price, none: x.r.none, why: x.r.why, outDate: x.r.outDate, backDate: x.r.backDate, rt: x.r.rt, combos: x.r.combos, grid: x.r.grid,
                   outAir: x.r.out && x.r.out.air, backAir: x.r.back && x.r.back.air, outDep: x.r.out && x.r.out.dep, backDep: x.r.back && x.r.back.dep })) : undefined,
                   none: res.every((x) => x.r.none) };
    w.city = top.city;
    const price = wOut[w.id].price, a = wOut[w.id].out, b = wOut[w.id].back, isRt = wOut[w.id].rt;
    // בדיקה ראשונה של טיול חדש (או ששונה) הסתיימה — הודעה עם התוצאה
    const st0 = (state[w.id] = state[w.id] || {});
    if (!st0.firstDone && st0.last != null) st0.firstDone = 'before'; // טיול שכבר נבדק בעבר — בלי הודעה
    if (!st0.firstDone && (price != null || wOut[w.id].none)) {
      st0.firstDone = now.toISOString();
      const L = [hello([w], ownerName(w.owner)), '✅ הבדיקה הראשונה הסתיימה:'];
      if (price == null) L.push(...(w.title ? [`🧳 ${w.title}`] : []), '', searchSummary(w), '', `✈️ ${placeOf(w)}: לא נמצאה טיסה ישירה שמתאימה להגדרות שלך בתאריכים האלה.`);
      else L.push(tripBlock(w, wOut[w.id]).replace(/^(🧳 [^\n]*\n)?/, (t) => (t || '') + '\n' + searchSummary(w) + '\n\n'));
      L.push('', 'מעכשיו: בדיקה כל חצי שעה, והודעה על כל ירידה.' + footer());
      note(w.owner, L.join('\n'));
    }
    (state[w.id] = state[w.id] || {}).lastChk = now.toISOString(); // מתי נבדק לאחרונה (לתדירות לפי מרחק הטיסה)
    if (price == null) continue;
    const h = (wHist[w.id] = wHist[w.id] || []);
    if (!h.length || h[h.length - 1].price !== price) h.push({ t: now.toISOString(), price });

    // התראה: מתחת ליעד (פעם ראשונה, או ירידה נוספת), או — בלי יעד — כל ירידה משמעותית
    const s = (state[w.id] = state[w.id] || {});
    if (isRt && !s.rt) s.last = null; // עברנו למחיר הלוך-חזור — לא שולחים 'ירידה' בגלל שינוי השיטה
    s.rt = isRt;
    const minDrop = cfg.alertMinDrop || 30;
    // התראה על כל ירידה (₪30 ומעלה) מאז הבדיקה הקודמת; ובנוסף — כשהמחיר עובר אל מתחת ליעד
    const under = w.target && price <= w.target;
    const firstUnder = under && !s.under;
    const day = h.filter((x) => x.t !== now.toISOString() && now - new Date(x.t) < 24 * 3600e3).map((x) => x.price);
    const ref = day.length ? Math.min(...day) : s.last; // ירידה = מתחת למחיר הכי נמוך ב-24 השעות האחרונות
    // המנהל (ובעתיד מנויים): כל ירידה. משתמש חינמי: רק כשהמחיר מגיע למחיר היעד שלו — ושוב אם ממשיך לרדת מתחתיו
    const full = !USERS || !w.owner || (USERS[w.owner] && USERS[w.owner].admin);
    const lowest = h.length > 1 && price <= Math.min(...h.map((x) => x.price));
    if (full) {
      if (firstUnder || (ref != null && ref - price >= minDrop))
        alerts.push({ w, r: wOut[w.id], price, why: under ? 'target' : 'drop', from: ref, lowest });
    } else if (under && (firstUnder || (s.alertP != null && s.alertP - price >= minDrop))) {
      alerts.push({ w, r: wOut[w.id], price, why: 'target', from: s.alertP ?? ref, lowest });
      s.alertP = price;
    }
    if (w.target) { s.under = under ? true : price > w.target + minDrop ? false : s.under; if (!s.under) s.alertP = null; }
    s.last = price;
  }
  for (const id of Object.keys(state)) if (id !== '_sys' && id !== '_bp' && id !== '_rt' && id !== '_last' && !allWatches.find((w) => w.id === id)) delete state[id];

  // סיכום בוקר (מ-8:00 שעון ישראל, פעם ביום) — גם סימן שהמערכת חיה
  const il = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false }).formatToParts(now);
  const ilDate = `${il.find((x) => x.type === 'year').value}-${il.find((x) => x.type === 'month').value}-${il.find((x) => x.type === 'day').value}`;
  const ilHour = +il.find((x) => x.type === 'hour').value % 24;
  if (!ONLY_NEW && ilHour >= 8 && sys.daily !== ilDate && allWatches.length) {
    // סיכום בוקר — רק למנהל (בעתיד: למנויים)
    for (const owner of [...new Set(allWatches.map((w) => w.owner || null))].filter((o) => !USERS || !o || (USERS[o] && USERS[o].admin))) {
      const ws = allWatches.filter((w) => (w.owner || null) === owner);
      const nm = [...new Set(ws.map((w) => w.who).filter(Boolean))], who = nm.length === 1 && ws.every((w) => w.who === nm[0]) ? nm[0] : ownerName(owner);
      const L = [`☀️ בוקר טוב${who ? ', ' + who : ''}! המחירים של הבוקר:`];
      for (const w of ws) {
        const r = wOut[w.id], pp = paxOf(w), pn = paxCount(pp);
        L.push('');
        if (w.title) L.push(`*${w.title}*`);
        if (!r || r.price == null) { L.push(`✈️ ${placeOf(w, r)} · אין מחיר כרגע`); continue; }
        const per = (n) => Math.round(n / pn);
        L.push(`✈️ ${placeOf(w, r)} · דרך ${CITY(r.city || w.city)} · ${airHe(r.out) || 'טיסה'} ישיר`);
        L.push(`${heFull(r.outDate)} ← ${heFull(r.backDate)} · ${nights(r.outDate, r.backDate)} לילות`);
        L.push(`💰 *${both(per(r.price))}${pn > 1 ? ' לנוסע' : ''}*${pn > 1 ? ` · ביחד ${ils(r.price)}` : ''}`);
        if (w.target) L.push(r.price <= w.target ? `✅ מתחת ליעד (${ils(per(w.target))}${pn > 1 ? ' לנוסע' : ''})` : `יעד ${ils(per(w.target))}${pn > 1 ? ' לנוסע' : ''} · חסר עוד ${ils(per(r.price - w.target))}`);
        const h = wHist[w.id] || [], y = h.filter((x) => now - new Date(x.t) > 20 * 3600e3).pop();
        if (y && y.price !== r.price) L.push(y.price > r.price ? `📉 ירד ב-${ils(per(y.price - r.price))}${pn > 1 ? ' לנוסע' : ''} מאתמול` : `📈 עלה ב-${ils(per(r.price - y.price))}${pn > 1 ? ' לנוסע' : ''} מאתמול`);
      }
      L.push('', 'המערכת בודקת כל חצי שעה ותשלח הודעה על כל ירידה.' + footer());
      note(owner, L.join('\n'));
    }
    sys.daily = ilDate;
  }

  const fx = FX;
  if (QUICK) {
    // רק הקבצים של הבדיקה המהירה (הבדיקה הרגילה ממזגת אותם בריצה הבאה)
    const q = rd('data/quick.json', { watches: {} }), s2 = rd('data/state-quick.json', {}), old = now - 3 * 864e5;
    for (const w of watches) if (wOut[w.id]) q.watches[w.id] = { ...wOut[w.id], t: now.toISOString() };
    for (const [id, r] of Object.entries(q.watches)) if (!r.t || new Date(r.t) < old) delete q.watches[id];
    q.at = now.toISOString(); q.fx = fx;
    for (const w of watches) { const st = state[w.id]; if (st && st.firstDone) s2[w.id] = { firstDone: st.firstDone, last: st.last ?? null, under: st.under ?? null, alertP: st.alertP ?? null, t: now.toISOString() }; }
    for (const [id, r] of Object.entries(s2)) if (!id.startsWith('_') && r && r.t && new Date(r.t) < old) delete s2[id];
    wr('data/quick.json', q); wr('data/state-quick.json', s2);
    for (const owner of [...new Set(alerts.map((x) => x.w.owner || null))])
      await sendTo(owner, message(alerts.filter((x) => (x.w.owner || null) === owner), ownerName(owner)));
    await sendNotes(notes.filter((n) => n.owner)); // רק "הבדיקה הראשונה הסתיימה" — למשתמש
    console.log(`בדיקה מהירה: נשמר ${watches.length} טיולים`);
    return;
  }
  for (const w of allWatches) if (!wOut[w.id] && quickF.watches[w.id]) wOut[w.id] = quickF.watches[w.id];
  const noDirect = { ...(prev.noDirect || {}) };
  for (const w of subs) { const P = plan[w.id]; if (!P || !P.allLoaded) continue;
    if (P.noDirect) { const o = typeof noDirect[w.city] === 'object' ? noDirect[w.city] : { n: 0 }; noDirect[w.city] = { n: (o.n || 0) + 1, t: now.toISOString() }; } else if (P.anyDirect) delete noDirect[w.city]; }
  const rtLog = Object.fromEntries(subs.map((w) => [w.id, (plan[w.id] ? plan[w.id].rt : []).flatMap((x) => [`[${x.r.status}${x.r.price ? ' ₪' + x.r.price : ''}]`, ...(x.r.log || [])])]));
  wr('data/latest.json', { updated: ONLY_NEW ? (prev.updated || now.toISOString()) : now.toISOString(), quickAt: ONLY_NEW ? now.toISOString() : prev.quickAt, fx, rtLog, noDirect, ok: okCount, total: keys.length, overviewAt: overviewDue ? now.toISOString() : prev.overviewAt, legs: merged, watches: wOut });
  wr('data/watch-history.json', wHist);
  wr('data/state.json', state);
  console.log(`נבדקו ${okCount}/${keys.length}. התראות: ${alerts.length}`);

  // התראות — כל משתמש מקבל רק על הטיולים שלו
  for (const owner of [...new Set(alerts.map((x) => x.w.owner || null))])
    await sendTo(owner, message(alerts.filter((x) => (x.w.owner || null) === owner), ownerName(owner)));
  // משתמש חדש: הודעה למנהל, וברכה למשתמש (פעם אחת, כשיש לו ערוץ)
  if (USERS) {
    const known = (sys.users = sys.users || {});
    const first = !Object.keys(known).length; // בהפעלה הראשונה — רק זוכרים את מי שכבר קיים
    for (const [id, u] of Object.entries(USERS)) {
      const k = (known[id] = known[id] || {});
      if (!k.seen) { k.seen = now.toISOString(); if (first || u.admin) k.welcomed = true; }
      if (u.admin) k.wa = true;
      // אישור הוואטסאפ ("✅ הוואטסאפ חובר") נשלח מיד מהפונקציה ft-wa-in, אחרי שהמשתמש עונה "כן"
      if (!k.wa && u.whatsapp) { k.wa = now.toISOString(); k.welcomed = k.welcomed || now.toISOString(); }
      if (!k.welcomed && u.tg_chat && !QUIET) { k.welcomed = now.toISOString(); // ברכה בטלגרם (בוואטסאפ — מ-ft-wa-in)
        await notify.send(`${hello([], u.name)}\nברוך הבא למעקב הטיסות! ✈️\nכאן תקבל התראה על כל ירידה במחיר של הטיולים שלך, וסיכום כל בוקר ב-8:00.${footer()}`, { user: true, telegram: u.tg_chat, channels: { telegram: true, whatsapp: false } }); }
    }
  }
  // נרשם עם קוד הזמנה וממתין לאישור — הודעה למנהל (פעם אחת)
  if (USERS) for (const p of PENDING) {
    const k = ((sys.pend = sys.pend || {})[p.id]);
    if (!k) { sys.pend[p.id] = now.toISOString(); note(null, `👤 נרשם משתמש חדש וממתין לאישור שלך:\n${p.email}${p.name ? ` (${p.name})` : ''}\nלאישור: באתר ← "🛠️ משתמשים" ← ✅ אישור.${process.env.PAGE_URL ? '\n' + process.env.PAGE_URL : ''}`); }
  }
  await sendNotes(notes);
  if (!QUICK) await sendIntros();
  // "שלח הודעת בדיקה" מהאתר — לכל משתמש לפי הבקשה שלו
  const tested = new Set(alerts.map((x) => x.w.owner || null));
  const statusTo = async (owner) => { if (tested.has(owner)) return; tested.add(owner);
    await sendTo(owner, statusMessage(allWatches.filter((w) => (w.owner || null) === owner), wOut, '✅ בדיקה: מעקב הטיסות מחובר ועובד. ככה נראים הטיולים שלך עכשיו:', ownerName(owner))); };
  const td = (sys.testDoneU = sys.testDoneU || {});
  if (USERS) { /* בקשות בדיקה מהאתר — בבדיקה המהירה (quick.yml), מיד */ }
  else { const testReq = settings.testAt && settings.testAt !== sys.testDone; if (testReq) { sys.testDone = settings.testAt; await statusTo(null); } }
  // שבת/חג: שומרים למי היו הודעות. אחרי צאת השבת — הודעה אחת לכל אחד עם המצב העדכני
  if (!QUICK) {
    const qp = (sys.quietPending = sys.quietPending || []);
    if (QUIET) { for (const o of QUIET_PENDING) if (!qp.includes(o)) qp.push(o); }
    else if (qp.length) {
      sys.quietPending = [];
      for (const o of qp) { const owner = o === '-' ? null : o;
        if (owner && USERS && !USERS[owner]) continue;
        const ws = allWatches.filter((w) => (w.owner || null) === owner);
        if (ws.length) await sendTo(owner, statusMessage(ws, wOut, '🌙 שבוע טוב! המחירים של הטיולים שלך אחרי השבת:', ownerName(owner))); }
    }
  }
  // בקשת בדיקה מקובץ במאגר (test-request.json: {"at": "..."}) — למנהל
  const fileTest = rd('test-request.json', {}).at;
  if ((fileTest && fileTest !== sys.testFile) || process.env.TEST_NOTIFY) { sys.testFile = fileTest; await statusTo(adminId()); }
  wr('data/state.json', state);
  saveChannelStatus();
})();

const DAY = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'שבת'];
const he = (d) => { const [, m, day] = d.split('-'); const w = new Date(d + 'T12:00:00Z').getUTCDay(); return `${w === 6 ? 'שבת' : 'יום ' + DAY[w]} ${+day}.${+m}`; };
const ils = (n) => '₪' + n.toLocaleString('en-US');
const usd = (n) => FX && FX.rate ? '$' + Math.round(n / FX.rate).toLocaleString('en-US') : '';
const both = (n) => usd(n) ? `${ils(n)} (${usd(n)})` : ils(n); // ₪1,883 ($508)
// גימטריה ליום בחודש (1–30)
const gem = (n) => { const o = ['', 'א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ז', 'ח', 'ט'], t = ['', 'י', 'כ', 'ל'];
  let x = n === 15 ? 'טו' : n === 16 ? 'טז' : t[Math.floor(n / 10)] + o[n % 10];
  return x.length > 1 ? x.slice(0, -1) + '״' + x.slice(-1) : x + '׳'; };
const heMonth = (d) => new Intl.DateTimeFormat('he-IL-u-ca-hebrew', { month: 'long', timeZone: 'UTC' }).format(new Date(d + 'T12:00:00Z'));
const heDay = (d) => +new Intl.DateTimeFormat('en-u-ca-hebrew', { day: 'numeric', timeZone: 'UTC' }).format(new Date(d + 'T12:00:00Z'));
// "יום ה׳ ט״ו באב (19.8)"
const heFull = (d) => { const [, m, day] = d.split('-'); const w = new Date(d + 'T12:00:00Z').getUTCDay();
  return `${w === 6 ? 'שבת' : 'יום ' + DAY[w]} ${gem(heDay(d))} ב${heMonth(d)} (${+day}.${+m})`; };
const MONTHS = ['ינואר', 'פברואר', 'מרץ', 'אפריל', 'מאי', 'יוני', 'יולי', 'אוגוסט', 'ספטמבר', 'אוקטובר', 'נובמבר', 'דצמבר'];
const monthOf = (d) => `${MONTHS[+d.slice(5, 7) - 1]} ${d.slice(0, 4)}`;
// "4:35 PM" ← "16:35"; "+1" ← "(למחרת)"
const t24 = (s) => { const m = /(\d{1,2}):(\d\d)\s*([AP])M(\+\d)?/.exec(s || ''); if (!m) return s || '';
  return `${String((+m[1] % 12) + (m[3] === 'P' ? 12 : 0)).padStart(2, '0')}:${m[2]}${m[4] ? ' (למחרת)' : ''}`; };
const airHe = (a) => (a && a.air && AIR_HE[a.air.split(/[,·]/)[0].trim()]) || (a && a.air) || '';
const nights = (a, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(a + 'T12:00:00Z')) / 864e5);
const placeOf = (w, r) => w.dest ? (w.dest.he || w.dest.name) : CITY((r && r.city) || w.city);
const hello = (ws, fallback) => { const n = [...new Set(ws.map((w) => w.who).filter(Boolean))]; const x = n.length === 1 && ws.every((w) => w.who === n[0]) ? n[0] : fallback; return `☀️ שלום וברכה${x ? ', ' + x : ''}`; };

// "🔎 מה חיפשנו" — תאריכים, גמישות, לילות, נוסעים, חברה, שבת, שדות (בהודעה "הבדיקה הראשונה הסתיימה")
function searchSummary(w) {
  const dwd = (d) => { const x = new Date(d + 'T12:00:00Z').getUTCDay(); return x === 6 ? 'שבת' : 'יום ' + DAY[x]; };
  const dm = (d) => `${+d.slice(8, 10)}.${+d.slice(5, 7)}`;
  const hh = (h) => `${String(Math.floor(h)).padStart(2, '0')}:${String(Math.round((h % 1) * 60)).padStart(2, '0')}`;
  const win = (F, T, hours) => {
    if (!F) return '';
    const f = F.slice(0, 10); let t = (T || F).slice(0, 10), tt = (T || '').slice(11, 16); const ft = F.slice(11, 16);
    if (tt === '00:00' && t > f) { const d = new Date(t + 'T12:00:00Z'); d.setUTCDate(d.getUTCDate() - 1); t = d.toISOString().slice(0, 10); tt = ''; } // "עד 00:00" = עד סוף היום הקודם
    let x = f === t ? `${dwd(f)} ${dm(f)}${ft && ft !== '00:00' ? ` (מ-${ft})` : ''}${tt && tt < '23:59' ? ` (עד ${tt})` : ''}`
      : `${dwd(f)} ${dm(f)}${ft && ft !== '00:00' ? ` (מ-${ft})` : ''} עד ${dwd(t)} ${dm(t)}${tt && tt < '23:59' ? ` (עד ${tt})` : ''}`;
    if (Array.isArray(hours)) x += ` · המראה ${hh(hours[0])}–${hh(hours[1])}`;
    return x;
  };
  const pp = paxOf(w), pn = paxCount(pp), L = ['🔎 מה חיפשנו:'];
  L.push(`יציאה: ${win(w.outFrom || w.out, w.outTo, w.outHours)}`);
  L.push(`חזרה: ${win(w.backFrom || w.back, w.backTo, w.backHours)}`);
  const n1 = +w.nightsMin || 0, n2 = +w.nightsMax || 0;
  const nightsTxt = n1 && n2 ? (n1 === n2 ? `${n1} לילות` : `${n1}–${n2} לילות`) : n1 ? `לפחות ${n1} לילות` : n2 ? `עד ${n2} לילות` : '';
  L.push([nightsTxt, paxText(pp), `${airLabel(w)} ישיר`, w.noShabbat !== false ? 'בלי שבת וחג' : ''].filter(Boolean).join(' · '));
  const cs = [...new Set((Array.isArray(w.cities) && w.cities.length ? w.cities : [w.city]).filter(Boolean))];
  L.push(w.dest && w.dest.hours ? `${cs.length} שדות, עד ${w.dest.hours} שעות נסיעה מ${w.dest.he || w.dest.name}` : `יעדים: ${cs.map(CITY).join(', ')}`);
  if (w.target) L.push(`יעד: ${ils(Math.round(w.target / pn))}${pn > 1 ? ' לנוסע' : ''}`);
  return L.join('\n');
}

// גוף ההודעה של טיול אחד. *מודגש* ו-[טקסט](קישור) — notify.js מתאים לכל ערוץ
function tripBlock(w, r, o = {}) {
  const L = [], pp = paxOf(w), pn = paxCount(pp), a = r.out, b = r.back, od = r.outDate, bd = r.backDate;
  const per = (n) => Math.round(n / pn), pl = pn > 1 ? ' לנוסע' : '';
  const dm = (d) => `${+d.slice(8)}.${+d.slice(5, 7)}`;
  // "ב׳ י״ג באב (16.8) 18:00–20:50" — קצר, כדי שכל דבר ייכנס בשורה בטלפון
  const leg = (d, f) => { const w0 = new Date(d + 'T12:00:00Z').getUTCDay();
    return `${w0 === 6 ? 'שבת' : 'יום ' + DAY[w0]} - ${gem(heDay(d))} ב${heMonth(d)} (${dm(d)}) ${t24(f.dep).replace(' (למחרת)', '')}${f.arr ? '–' + t24(f.arr).replace(' (למחרת)', '+1') : ''}`; };
  const dwd = (d) => { const x = new Date(d + 'T12:00:00Z').getUTCDay(); return x === 6 ? 'שבת' : 'יום ' + DAY[x]; };
  if (w.title && !o.noTitle) L.push(`🧳 ${w.title}`);
  L.push(`✈️ ${placeOf(w, r)}, ${monthOf(od)}`);
  if (o.from != null) L.push(`🔔 ירד מ-${ils(per(o.from))} ל-${ils(per(r.price))}${pl} (${Math.round((o.from - r.price) / o.from * 100)}%-)`);
  if (o.why === 'target') L.push(`✅ מתחת ליעד שלך (${ils(per(w.target))}${pl})`);
  if (o.lowest) L.push('🏆 הכי זול שראינו');
  const many = (r.cities || []).length > 1;
  L.push(`${many ? 'הטיסה הזולה ביותר היא דרך' : 'דרך'} ${CITY(r.city || w.city)} (${r.city || w.city}) · ${airHe(a) || 'טיסה'} ישיר${r.rt ? '' : ' · 2 כרטיסים'}`);
  L.push(`💰 *${both(per(r.price))}${pl}*`);
  if (pn > 1) L.push(`ביחד ${both(r.price)} · ${pn} נוסעים`);
  L.push(`הלוך: ${leg(od, a)}`);
  L.push(`חזור: ${leg(bd, b)}`);
  L.push(`${nights(od, bd)} לילות · [גוגל טיסות](${gfRound(od, bd, cfg.origin, r.city || w.city, pp)})`);
  const cs = (r.cities || []).filter((c) => c.city !== (r.city || w.city)).sort((x, y) => (x.price ?? 1e9) - (y.price ?? 1e9));
  if (cs.length) {
    L.push('', `שאר השדות${pl}:`);
    // קודם השדות עם מחיר (עם יום בשבוע), ואחרי שורה ריקה — אלה שאין בהם טיסה
    for (const c of cs.filter((c) => c.price != null))
      L.push(`${CITY(c.city)} ${both(per(c.price))} ${dwd(c.outDate)} ${dm(c.outDate)} – ${dwd(c.backDate)} ${dm(c.backDate)} [·](${gfRound(c.outDate, c.backDate, cfg.origin, c.city, pp)})`);
    const miss = cs.filter((c) => c.price == null);
    if (miss.length && miss.length < cs.length) L.push('');
    for (const c of miss) L.push(`${CITY(c.city)} — ${c.none ? (c.why === 'nodirect' ? 'אין טיסה ישירה' : c.why === 'retry' ? 'לא נמצא הפעם' : 'אין לפי ההגדרות') : 'עוד נבדק'}`);
  }
  return L.join('\n');
}
const footer = () => ['', ...(process.env.PAGE_URL ? [`[כל הטיולים](${process.env.PAGE_URL})`] : []), 'מחיר מ-Google Flights, לבדוק לפני הזמנה.'].join('\n');

// מצב כל הטיולים עכשיו, בנוסח של ההתראות (להודעת בדיקה)
function statusMessage(ws, wOut, head, name) {
  const parts = [hello(ws, name) + '\n' + head];
  for (const w of ws) { const r = wOut[w.id]; if (r && r.price != null && r.out && r.back) parts.push(tripBlock(w, r)); else parts.push(`${w.title ? `🧳 ${w.title}\n` : ''}✈️ ${placeOf(w)} · אין מחיר כרגע`); }
  return parts.join('\n\n') + '\n' + footer();
}
function message(alerts, name) {
  const parts = [hello(alerts.map((x) => x.w), name)];
  for (const x of alerts) parts.push(tripBlock(x.w, x.r, { from: x.from, why: x.why, lowest: x.lowest, alert: true }));
  return parts.join('\n\n').replace(/^(☀️[^\n]*)\n\n/, '$1\n') + '\n' + footer();
}
