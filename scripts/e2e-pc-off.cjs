// PC-off simulation in a real browser. Needs: npm run build && npx vite preview --port 4173, Playwright,
// a backend venv (PYTHON=path/to/python) and a WAV at $E2E_DIR/test_song.wav. Run: node scripts/e2e-pc-off.cjs
const { chromium } = require('playwright');
const { spawn, execSync } = require('child_process');
const path = require('path');
const BACKEND = path.resolve(__dirname, '../backend');
const PY = process.env.PYTHON || 'python';
const WORK = process.env.E2E_DIR || require('os').tmpdir() + '/audiolab-e2e';
process.chdir(require('fs').mkdirSync(WORK, { recursive: true }) && WORK || WORK);
const sleep = (ms) => new Promise(r => setTimeout(r, ms));
(async () => {
  const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
  const logs = [];
  page.on('console', m => { if (m.type() === 'error' || m.type()==='warning') logs.push(m.type()+': '+m.text()); });
  page.on('pageerror', e => logs.push('pageerror: ' + e.message));
  await page.goto('http://127.0.0.1:4173/');
  await page.getByRole('button', { name: 'Library' }).click();
  await page.setInputFiles('input[type=file]', 'test_song.wav');
  await page.waitForSelector('.track-main');
  await page.click('.track-main');
  await sleep(1500);
  // PC is OFF: configure the address anyway.
  await page.getByRole('button', { name: /^Lab/ }).click();
  await page.getByPlaceholder('https://your-pc.your-tailnet.ts.net').fill('http://127.0.0.1:8765');
  await page.locator('input[type=password]').fill('e2e-key');
  await page.getByRole('button', { name: 'Save and connect' }).click();
  await sleep(1500);
  const offline = await page.locator('h4', { hasText: 'PC ' }).first().innerText();
  await page.screenshot({ path: 'lab_offline.png' });
  await page.getByRole('button', { name: 'Close' }).click().catch(() => page.keyboard.press('Escape'));
  await sleep(300);
  const t0 = await page.evaluate(() => document.querySelector('#seek').value);
  for (let i = 0; i < 3; i++) { await page.getByRole('button', { name: /This hits/ }).click(); await sleep(400); }
  await page.locator('#speed').fill('0.8');
  await sleep(2000);
  const t1 = await page.evaluate(() => document.querySelector('#seek').value);
  await page.screenshot({ path: 'player_offline.png' });
  const pendingText = await page.getByRole('button', { name: /^Lab/ }).innerText();
  console.log(JSON.stringify({ offline, t0, t1, playingAdvanced: Number(t1) > Number(t0), pendingText }));
  // Turn the PC ON.
  execSync('rm -rf ' + WORK + '/data');
  const backend = spawn(PY, ['-m', 'audiolab_backend', '--fake'], { cwd: BACKEND, env: { ...process.env, AUDIOLAB_DATA: '' + WORK + '/data', AUDIOLAB_KEY: 'e2e-key', AUDIOLAB_PORT: '8765' }, stdio: 'inherit' });
  await sleep(3000);
  await page.getByRole('button', { name: /^Lab/ }).click();
  await page.getByRole('button', { name: 'Sync now' }).click();
  let state = '';
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    state = await page.locator('.lab-song-list').innerText().catch(() => '');
    if (/stems ready/.test(state)) break;
    if (i % 5 === 4) await page.getByRole('button', { name: 'Sync now' }).click();
  }
  const kv = await page.locator('.lab-kv').innerText();
  const online = await page.locator('h4', { hasText: 'PC ' }).first().innerText();
  await page.screenshot({ path: 'lab_online.png', fullPage: false });
  const count = execSync(`${PY} -c "import sqlite3;c=sqlite3.connect('${WORK}/data/db/audiolab.sqlite');print(c.execute('select type,count(*) from events group by type').fetchall())"`).toString();
  console.log(JSON.stringify({ online, state, kv }));
  console.log('server events:', count);
  // Stem mode with downloaded stems
  await page.keyboard.press('Escape');
  await sleep(300);
  await page.getByRole('button', { name: 'Stems' }).click();
  await sleep(2500);
  const stemPanel = await page.locator('.lab-stem-row').count();
  await page.screenshot({ path: 'stems.png' });
  console.log(JSON.stringify({ stemRows: stemPanel }));
  // Add-on off
  const p2 = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await p2.goto('http://127.0.0.1:4173/?addon=off');
  await sleep(800);
  console.log(JSON.stringify({ addonOffCards: await p2.locator('.lab-card').count() }));
  console.log('LOGS', logs.slice(0, 20).join('\n'));
  backend.kill();
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
