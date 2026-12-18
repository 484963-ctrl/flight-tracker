// Flight tracker - home agent. Runs on the home computer (Google blocks the GitHub servers).
// Every 20 seconds: asks the server for a waiting search, runs it with a local browser, and sends the result back.
// The program files are downloaded fresh from GitHub before every search, so updates arrive by themselves.
const fs = require('fs'), path = require('path'), { spawn, execSync } = require('child_process');
const DIR = __dirname, APP = path.join(DIR, 'app');
const KEY = fs.readFileSync(path.join(DIR, 'key.txt'), 'utf8').trim();
const FN = 'https://opepjcatbfwtpymnnnvl.supabase.co/functions/v1/ft-home';
const RAW = 'https://raw.githubusercontent.com/484963-ctrl/flight-tracker/main/';
const FILES = ['package.json', 'package-lock.json', 'scan.js', 'range.js', 'shabbat.mjs', 'airports.json', 'config.json', 'notify.js'];
const log = (...a) => console.log(new Date().toLocaleTimeString('en-GB'), ...a);
const call = (act, body) => fetch(`${FN}?act=${act}`, { method: body ? 'POST' : 'GET', headers: { 'x-home-key': KEY, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }).then((r) => r.json());

async function update() {
  fs.mkdirSync(APP, { recursive: true });
  const oldPkg = fs.existsSync(path.join(APP, 'package.json')) ? fs.readFileSync(path.join(APP, 'package.json'), 'utf8') : '';
  for (const f of FILES) {
    const r = await fetch(RAW + f + '?t=' + Date.now());
    if (r.ok) fs.writeFileSync(path.join(APP, f), Buffer.from(await r.arrayBuffer()));
  }
  if (oldPkg !== fs.readFileSync(path.join(APP, 'package.json'), 'utf8') || !fs.existsSync(path.join(APP, 'node_modules'))) {
    log('installing packages...');
    execSync('npm install --no-audit --no-fund && npx playwright install chromium', { cwd: APP, stdio: 'inherit' });
  }
}

async function run(job) {
  log('search:', job.req.title || job.id);
  await update();
  const reqF = path.join(APP, 'req.json'), outF = path.join(APP, 'out.json');
  fs.writeFileSync(reqF, JSON.stringify(job.req));
  if (fs.existsSync(outF)) fs.unlinkSync(outF);
  let last = '', tail = [];
  const p = spawn(process.execPath, ['range.js', reqF, outF], { cwd: APP });
  const onData = (d) => { for (const l of d.toString().split('\n').map((x) => x.trim()).filter(Boolean)) { console.log('   ', l); last = l; tail = [...tail, l].slice(-8); } };
  p.stdout.on('data', onData); p.stderr.on('data', onData);
  const tick = setInterval(() => { if (last) call('progress', { id: job.id, progress: last }).catch(() => {}); }, 10000);
  const code = await new Promise((res) => p.on('close', res));
  clearInterval(tick);
  if (code === 0 && fs.existsSync(outF)) { await call('done', { id: job.id, result: JSON.parse(fs.readFileSync(outF, 'utf8')) }); log('done - result sent'); }
  else { await call('fail', { id: job.id, error: tail.join(' | ') || 'exit ' + code }); log('failed'); }
}

(async () => {
  log('Flight tracker home agent is running. Leave this window open (it can be minimized).');
  for (;;) {
    try { const r = await call('next'); if (r && r.job) await run(r.job); else if (r && r.error) log('server:', r.error); }
    catch (e) { log('error:', e.message); }
    await new Promise((r) => setTimeout(r, 20000));
  }
})();
