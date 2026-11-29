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
  // iPhone user agent: the app then decodes whole songs into memory, like on a real iPhone.
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, deviceScaleFactor: 1, hasTouch: true,
    userAgent: process.env.E2E_DESKTOP ? undefined : 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });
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
  // Stem toggles on the main screen: no reload, playback keeps going, smooth return.
  await page.keyboard.press('Escape');
  await sleep(300);
  await page.evaluate(() => { window.__noReload = 1; });
  // The short test song has ended by now: seek near the start and play.
  await page.evaluate(() => { const el = document.querySelector('#seek'); el.value = '2'; el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true })); });
  const play = page.getByRole('button', { name: /^Play/ });
  if (await play.count()) await play.first().click();
  await sleep(800);
  const seekAt = () => page.evaluate(() => Number(document.querySelector('#seek').value));
  const drums = page.locator('.lab-stem-chip', { hasText: 'Drums' });
  const before = { disabled: await drums.isDisabled(), note: await page.locator('.lab-stem-note').innerText() };
  const s0 = await seekAt();
  await drums.click();
  await sleep(1500);
  const inStems = { pressed: await drums.getAttribute('aria-pressed'), note: await page.locator('.lab-stem-note').innerText(), advanced: (await seekAt()) > s0 };
  await page.screenshot({ path: 'stems_main.png' });
  await page.getByRole('button', { name: /^Loop/ }).click();
  await sleep(600);
  await page.getByRole('button', { name: /^Loop/ }).click();
  await sleep(600);
  const s1 = await seekAt();
  await drums.click();
  await sleep(1200);
  const back = { pressed: await drums.getAttribute('aria-pressed'), note: await page.locator('.lab-stem-note').innerText(), advanced: (await seekAt()) > s1 };
  const loading = await page.evaluate(() => document.body.innerText.includes('Loading'));
  console.log(JSON.stringify({ before, inStems, back, stillSamePage: await page.evaluate(() => window.__noReload === 1), loadingShown: loading }));
  // Add-on off
  const p2 = await browser.newPage({ viewport: { width: 390, height: 844 } });
  await p2.goto('http://127.0.0.1:4173/?addon=off');
  await sleep(800);
  console.log(JSON.stringify({ addonOffCards: await p2.locator('.lab-card').count() }));
  console.log('LOGS', logs.slice(0, 20).join('\n'));
  backend.kill();
  await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
