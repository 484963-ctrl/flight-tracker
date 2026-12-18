// ניסיון: טבלת מחירים לטווח תאריכים, לכל שדה תעופה — עם ההגדרות של הטיול (חברה, שעות, שבת)
const fs = require('fs');
// הפונקציות של הסורק (scan.js) — עד החלק שמריץ את הבדיקה הרגילה
{ const src = fs.readFileSync(__dirname + '/scan.js', 'utf8'); const cut = src.indexOf('\nlet settings = {};');
  fs.writeFileSync(__dirname + '/.rlib.js', src.slice(0, cut) + '\nmodule.exports = { chromium, cfg, AIRPORTS, paxOf, norm, match, gridSearch, rtSearch, setShabbat: (f) => { shabbatOk = f; }, ok: (w, d, from, to, hours) => (x) => match(w, hours)(x) && (!w.noShabbat || shabbatOk(d, x.dep, x.arr, from, to)) };\n'); }
const L = require('./.rlib.js');
const T = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
const OUT = process.argv[3];
const shift = (d, n) => { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); };
const nights = (o, b) => Math.round((new Date(b + 'T12:00:00Z') - new Date(o + 'T12:00:00Z')) / 864e5);

(async () => {
  const sh = await import('./shabbat.mjs');
  L.setShabbat(sh.makeChecker({ ...(L.cfg.shabbat || {}), places: L.AIRPORTS }));
  const w = L.norm({ ...T, out: T.from, back: T.to });
  const px = L.paxOf(w), origin = L.cfg.origin;
  const mid = Math.round((T.nMin + T.nMax) / 2);
  // מרכזי הטבלאות: כל 7 ימים, מתחילת הטווח (+3) ועד שאי אפשר לחזור בתוך הטווח
  const centers = [];
  for (let o = shift(T.from, 3); o <= shift(T.to, -T.nMin); o = shift(o, 7)) centers.push(o);
  if (process.env.RANGE_DEBUG) return debug();
  const br = await L.chromium.launch(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : { channel: 'chromium' });
  const res = {};
  const t0 = Date.now();
  const log = (...a) => console.log(((Date.now() - t0) / 1000 | 0) + 's', ...a);
  // שלב 1: טבלאות התאריכים של גוגל
  const jobs = [];
  for (const city of T.cities) { res[city] = { grid: {}, fails: 0 }; for (const c of centers) jobs.push({ city, o: c, b: shift(c, mid) }); }
  let ji = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    const ctx = await br.newContext({ locale: 'en-US' });
    while (ji < jobs.length) {
      const j = jobs[ji++];
      const g = await L.gridSearch(ctx, j.o, j.b, origin, j.city, px);
      if (g.status === 'OK') Object.assign(res[j.city].grid, g.grid); else res[j.city].fails++;
      log('טבלה', j.city, j.o, g.status, g.status === 'OK' ? Object.keys(g.grid).length : '');
    }
    await ctx.close();
  }));
  // שלב 2: לכל שדה ולכל שבוע — הצירופים הזולים בטווח, ואימות עם ההגדרות
  const weeks = [];
  for (let s = T.from; s <= shift(T.to, -T.nMin); s = shift(s, 7)) weeks.push([s, shift(s, 6)]);
  const vjobs = [];
  for (const city of T.cities) {
    const all = Object.entries(res[city].grid).map(([k, p]) => { const [o, b] = k.split('|'); return { o, b, p }; })
      .filter((x) => x.o >= T.from && x.b <= T.to && nights(x.o, x.b) >= T.nMin && nights(x.o, x.b) <= T.nMax);
    res[city].cells = weeks.map(([a, z]) => {
      const c = all.filter((x) => x.o >= a && x.o <= z).sort((x, y) => x.p - y.p);
      const cell = { a, z, gridMin: c[0] ? c[0].p : null, gridAt: c[0] || null, cands: c.slice(0, 3), v: null, tried: [] };
      if (c.length) vjobs.push({ city, cell });
      return cell;
    });
  }
  ji = 0;
  await Promise.all(Array.from({ length: 3 }, async () => {
    const ctx = await br.newContext({ locale: 'en-US' });
    while (ji < vjobs.length) {
      const { city, cell } = vjobs[ji++];
      for (const x of cell.cands) {
        const r = await L.rtSearch(ctx, x.o, x.b, origin, city, px, L.ok(w, x.o, origin, city, w.outHours), L.ok(w, x.b, city, origin, w.backHours));
        cell.tried.push({ ...x, status: r.status, price: r.price });
        if (r.status === 'OK') { cell.v = { o: x.o, b: x.b, price: r.price, out: r.out, back: r.back }; break; }
      }
      log('אימות', city, cell.a, cell.v ? cell.v.price : '—', cell.tried.map((t) => t.status).join(','));
    }
    await ctx.close();
  }));
  await br.close();
  fs.mkdirSync(require('path').dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ trip: T, weeks, res, at: new Date().toISOString(), secs: (Date.now() - t0) / 1000 }, null, 1));
  log('נשמר', OUT);
})();

// בדיקה: חיפוש דרך הטופס בדף של גוגל (כמו אדם) — כדי לראות איזה קישור גוגל יוצר היום
async function debug() {
  const D = 'data/range/debug'; fs.mkdirSync(D, { recursive: true });
  const br = await L.chromium.launch({ channel: 'chromium' });
  const ctx = await br.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 } });
  const p = await ctx.newPage(), out = [];
  const step = async (n, fn) => { try { await fn(); out.push('ok ' + n); } catch (e) { out.push('ERR ' + n + ': ' + e.message.split('\n')[0]); } };
  await p.goto('https://www.google.com/travel/flights?hl=en&curr=ILS', { waitUntil: 'domcontentloaded', timeout: 60000 });
  await p.waitForTimeout(5000);
  const inputs = await p.evaluate(() => [...document.querySelectorAll('input')].map((e) => (e.getAttribute('aria-label') || '') + ' | ' + (e.getAttribute('placeholder') || '') + ' | ' + e.value));
  out.push('inputs:\n' + inputs.join('\n'));
  const place = async (label, code) => { const el = p.locator(`input[aria-label*="${label}"]`).first(); await el.click(); await p.waitForTimeout(800);
    await p.keyboard.press('Control+A'); await p.keyboard.type(code, { delay: 80 }); await p.waitForTimeout(2500);
    const opts = await p.evaluate(() => [...document.querySelectorAll('[role=option]')].slice(0, 5).map((e) => e.innerText.replace(/\s+/g, ' ')));
    out.push(label + ' options: ' + opts.join(' || ')); await p.keyboard.press('Enter'); await p.waitForTimeout(1200); };
  await step('from', () => place('Where from', 'TLV'));
  await step('to', () => place('Where to', 'ZRH'));
  await step('dates', async () => { const d = p.locator('input[aria-label*="Departure"]').first(); await d.click(); await p.waitForTimeout(800);
    await p.keyboard.type('Aug 22, 2027', { delay: 60 }); await p.keyboard.press('Tab'); await p.waitForTimeout(500);
    await p.keyboard.type('Sep 2, 2027', { delay: 60 }); await p.keyboard.press('Enter'); await p.waitForTimeout(1500);
    const done = p.getByRole('button', { name: /^Done/ }); if (await done.count()) await done.last().click(); await p.waitForTimeout(800); });
  await step('search', async () => { await p.getByRole('button', { name: /^Search/ }).first().click(); await p.waitForTimeout(15000); });
  const t = await p.evaluate(() => document.body.innerText);
  out.push('URL => ' + p.url(), 'prices: ' + (t.match(/^₪[\d,]+$/gm) || []).length, t.slice(0, 2500));
  console.log(out.join('\n').slice(0, 4000)); fs.writeFileSync(D + '/check.txt', out.join('\n'));
  await br.close();
}
