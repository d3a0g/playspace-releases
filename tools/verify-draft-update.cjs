const assert = require('node:assert/strict');
const { spawn, execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');

const area = path.resolve(process.argv[2]);
const { chromium } = require(path.join(area, 'node_modules/playwright-core'));
const profile = path.join(area, 'profile');
const exe = path.join(area, 'installed/LauncherPlaySpace.exe');
const repo = '/d3a0g/playspace-releases/releases';
const feedPath = repo + '/latest/download/latest-v2.json';
const setupName = 'LauncherPlaySpace-2.4.0-Setup.exe';
const setupPath = repo + '/download/v2.4.0/' + setupName;
const candidateVersion = '2.4.0';
const gameId = '24000000000000000000000000000001';

async function write(relative, data) {
  const file = path.join(area, relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof data === 'string' ? data : JSON.stringify(data));
  return file;
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function listen(server, port = 0) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function connect(port, version, child) {
  let browser;
  let state = 'WebView2 endpoint not contacted';
  for (let attempt = 0; attempt < 75; attempt++) {
    if (child?.exitCode !== null && child?.exitCode !== undefined) {
      state = 'Application exited with code ' + child.exitCode;
      break;
    }
    try {
      browser ??= await chromium.connectOverCDP('http://127.0.0.1:' + port, { timeout: 1250 });
      const page = browser.contexts()[0]?.pages()[0];
      state = page ? 'WebView2 page present, waiting for native request bridge' : 'CDP connected without a page';
      if (page) {
        const status = await update(page, 'status').catch(() => undefined);
        if (status?.version === version) return { browser, page };
        if (status) state = 'Native request bridge reported ' + status.version;
      }
    } catch (error) {
      state = String(error).split('\n')[0];
      browser = undefined;
    }
    await sleep(600);
  }
  await browser?.close();
  throw new Error('Client did not start as ' + version + '. ' + state);
}

function call(page, operation, payload = {}) {
  return page.evaluate(({ operation, payload }) =>
    window.__TAURI_INTERNALS__.invoke('request', { operation, payload }), { operation, payload });
}
function update(page, action, fields = {}) {
  return call(page, 'app_update', { action, ...fields });
}

async function main() {
  const [manifest, installer, pfx, oldBinary] = await Promise.all([
    fs.readFile(path.join(area, 'latest-v2.json')),
    fs.readFile(path.join(area, setupName)),
    fs.readFile(path.join(area, 'test-fixture.pfx')),
    fs.readFile(exe),
  ]);
  const metadata = JSON.parse(manifest);
  assert.equal(metadata.version, candidateVersion);
  assert.equal(metadata.platforms['windows-x86_64'].url, 'https://github.com' + setupPath);
  assert.match(metadata.platforms['windows-x86_64'].signature, /^[\w+/=]+$/);
  const corrupted = Buffer.from(installer);
  corrupted[corrupted.length - 1] ^= 1;
  const gameExe = await write('fixture-game/game.exe', 'Fixture game. Never run.');
  const configuration = await write('fixture-game/GameUserSettings.ini',
    '[/Script/Engine.GameUserSettings]\r\nFrameRateLimit=60\r\n');
  const fixtures = new Map([
    ['profile/games.json', [{ Name: 'Valheim', LibraryId: gameId, SteamAppId: '892970',
      ExePath: gameExe, InstallDirectory: path.dirname(gameExe), PlayedSeconds: 240,
      Performance: { ConfigFile: configuration, TargetFps: 60 } }]],
    ['profile/collections.json', { Names: ['Migration library'], Members: { [gameId]: ['Migration library'] } }],
    ['fixture-game/.playspace-mods/installed.json', { Packages: {}, Files: {}, Transaction: '' }],
    ['fixture-game/.playspace-mods/strategy-named-profiles.json', [{ Name: 'Migration mods', Mods: [] }]],
    [`profile/game-backups/${gameId}/24000000000000000000000000000002/snapshot.json`,
      { Files: [], Name: 'Migration saves' }],
  ]);
  for (const [file, value] of fixtures) await write(file, value);
  await write('profile/preferences.json', { Language: 'en', OfflineMode: false, CloseBehavior: 2,
    SeasonalTheme: 'winter', HomeBanner: true, LiveDesignAuto: false });

  let rejectDownload = true;
  const hits = { feed: 0, corrupted: 0, good: 0 };
  const tls = https.createServer({ pfx, passphrase: process.env.PLAYSPACE_FIXTURE_PFX_PASSWORD }, (req, res) => {
    const reply = (type, body) => res.writeHead(200, {
      'Content-Type': type, 'Content-Length': body.length, 'Cache-Control': 'no-store',
    }).end(body);
    if (req.method !== 'GET' || req.headers.host !== 'github.com') return res.writeHead(404).end();
    if (req.url === feedPath) {
      hits.feed++;
      return reply('application/json', manifest);
    }
    if (req.url === setupPath) {
      hits[rejectDownload ? 'corrupted' : 'good']++;
      return reply('application/octet-stream', rejectDownload ? corrupted : installer);
    }
    res.writeHead(404).end();
  });
  const tlsPort = await listen(tls);
  const proxy = http.createServer((_, res) => res.writeHead(405).end());
  const sockets = new Set();
  proxy.on('connect', (request, incoming, head) => {
    sockets.add(incoming);
    incoming.once('close', () => sockets.delete(incoming));
    incoming.on('error', () => incoming.destroy());
    if (request.url !== 'github.com:443') return incoming.end('HTTP/1.1 403 Forbidden\r\n\r\n');
    const server = net.connect(tlsPort, '127.0.0.1', () => {
      incoming.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      server.write(head);
      incoming.pipe(server).pipe(incoming);
    });
    server.on('error', () => incoming.destroy());
    incoming.once('close', () => server.destroy());
  });
  const proxyPort = await listen(proxy);
  const debug = net.createServer();
  const port = await listen(debug, 9541);
  await new Promise((resolve) => debug.close(resolve));
  const proxyUrl = 'http://127.0.0.1:' + proxyPort;
  const env = {
    ...process.env, HTTPS_PROXY: proxyUrl, HTTP_PROXY: proxyUrl, NO_PROXY: '127.0.0.1,localhost',
    PLAYSPACE_NEXT_PROFILE: profile, WEBVIEW2_USER_DATA_FOLDER: path.join(area, 'webview'),
    RUST_BACKTRACE: '1',
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: '--remote-debugging-port=' + port + ' --remote-debugging-address=127.0.0.1',
  };
  delete env.PLAYSPACE_FIXTURE_PFX_PASSWORD;
  const child = spawn(exe, [], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let launchError = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (data) => { launchError = (launchError + data).slice(-1800); });
  child.on('error', (error) => { launchError = error.message; });
  let browser;
  try {
    let old;
    try {
      old = await connect(port, '2.3.0', child);
    } catch (error) {
      const local = launchError.replace(/[A-Za-z]:[\\/][^\r\n:]+/g, '[Windows path]');
      if (local) console.error(local);
      if (child.pid) {
        const command = path.join(__dirname, 'Get-PlaySpaceStartupState.ps1');
        const state = execFileSync('powershell.exe', ['-NoProfile', '-File', command,
          '-LauncherProcessId', String(child.pid), '-DebugPort', String(port)],
        { windowsHide: true, encoding: 'utf8', timeout: 10000 });
        console.error(state.trim());
      }
      throw error;
    }
    browser = old.browser;
    const check = () => update(old.page, 'check');
    const install = () => update(old.page, 'install', { confirmed: true, version: candidateVersion });
    assert.equal((await check()).release.version, candidateVersion);
    await assert.rejects(install, /signature|verif/i);
    assert(hits.corrupted > 0);
    assert.equal(hash(await fs.readFile(exe)), hash(oldBinary));
    rejectDownload = false;
    assert.equal((await check()).release.version, candidateVersion);
    await install().catch((error) => {
      if (!/closed|destroyed|disconnected/i.test(String(error))) throw error;
    });
    const current = await connect(port, candidateVersion);
    browser = current.browser;
    assert(hits.feed >= 2 && hits.good > 0);
    assert.equal(hash(await fs.readFile(exe)), process.env.EXPECTED_APP_SHA256.toLowerCase());
    for (const [file, value] of fixtures) {
      assert.deepEqual(JSON.parse(await fs.readFile(path.join(area, file), 'utf8')), value, file);
    }
    const prefs = await call(current.page, 'workspace', { area: 'settings', action: 'get' });
    assert.equal(prefs.Language, 'en');
    assert.equal(prefs.Atmosphere?.theme ?? prefs.SeasonalTheme, 'winter');
    assert.equal(prefs.HomeBanner, true);
    const status = await call(current.page, 'live_design', { action: 'get' });
    assert.equal(status.available, true);
    await current.page.getByRole('heading', { name: 'Library', exact: true }).waitFor();
    console.log(JSON.stringify({ previous: '2.3.0', installed: candidateVersion,
      corruptCandidateRejected: true, originalUpdaterUsed: true, restarted: true, preserved: fixtures.size, hits }));
  } finally {
    await browser?.close().catch(() => {});
    child.kill();
    for (const socket of sockets) socket.destroy();
    proxy.close();
    tls.closeAllConnections();
    tls.close();
  }
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
