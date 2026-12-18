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

// בדיקה: מה גוגל מראה בדף (צילום מסך, הכפתורים והטקסט) — ל-2 מבוגרים ול-6 נוסעים
async function debug() {
  const D = 'data/range/debug'; fs.mkdirSync(D, { recursive: true });
  const br = await L.chromium.launch({ channel: 'chromium' });
  const ctx = await br.newContext({ locale: 'en-US', viewport: { width: 1280, height: 900 } });
  const tfsRT = (o, b, from, to, pax) => { const s = (t) => Buffer.from(t, 'utf8'); const f = (tag, buf) => Buffer.concat([Buffer.from([tag, buf.length]), buf]);
    const leg = (d, a, c) => f(0x1a, Buffer.concat([f(0x12, s(d)), Buffer.from([0x28, 0]), f(0x6a, f(0x12, s(a))), f(0x72, f(0x12, s(c)))]));
    const pb = [...Array(pax.adults).fill(1), ...Array(pax.children).fill(2), ...Array(pax.infants).fill(4)];
    return Buffer.concat([leg(o, from, to), leg(b, to, from), f(0x42, Buffer.from(pb)), Buffer.from([0x48, 1, 0x98, 1, 1])]).toString('base64'); };
  for (const [n, pax] of [['a2', { adults: 2, children: 0, infants: 0 }], ['a2c4', { adults: 2, children: 4, infants: 0 }]]) {
    const p = await ctx.newPage();
    const url = `https://www.google.com/travel/flights/search?tfs=${encodeURIComponent(tfsRT('2027-08-20', '2027-09-01', 'TLV', 'ZRH', pax))}&hl=en&curr=ILS`;
    await p.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 }); await p.waitForTimeout(15000);
    await p.screenshot({ path: `${D}/${n}-1.png` });
    const btns = await p.evaluate(() => [...document.querySelectorAll('button,[role=button]')].map((e) => (e.getAttribute('aria-label') || e.innerText || '').trim()).filter(Boolean).slice(0, 120));
    fs.writeFileSync(`${D}/${n}.txt`, p.url() + '\n\n' + btns.join('\n') + '\n\n----\n' + (await p.evaluate(() => document.body.innerText)).slice(0, 6000));
    const b = p.getByRole('button', { name: /Date grid/i });
    console.log(n, 'Date grid buttons:', await b.count());
    if (await b.count()) { await b.first().click(); await p.waitForTimeout(12000); await p.screenshot({ path: `${D}/${n}-2.png` });
      const cells = await p.evaluate(() => [...document.querySelectorAll('[role=dialog] [role=button][aria-label]')].map((e) => e.getAttribute('aria-label')).slice(0, 60));
      fs.appendFileSync(`${D}/${n}.txt`, '\n\n==== GRID CELLS\n' + cells.join('\n')); }
    await p.close();
  }
  await br.close();
}
