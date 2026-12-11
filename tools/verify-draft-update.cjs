const assert = require('node:assert/strict');
const { spawn, execFile } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { promisify } = require('node:util');

const area = path.resolve(process.argv[2]);
const exec = promisify(execFile);
const profile = path.join(process.env.LOCALAPPDATA, 'io.playspace.next.local');
const exe = path.join(area, 'installed/LauncherPlaySpace.exe');
const repo = '/d3a0g/playspace-releases/releases';
const feedPath = repo + '/latest/download/latest-v2.json';
const setupName = 'LauncherPlaySpace-2.4.0-Setup.exe';
const setupPath = repo + '/download/v2.4.0/' + setupName;
const candidateVersion = '2.4.0';
const gameId = '24000000000000000000000000000001';

async function write(relative, data) {
  const file = fixturePath(relative);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, typeof data === 'string' ? data : JSON.stringify(data));
  return file;
}

function fixturePath(relative) {
  return relative.startsWith('profile/') ? path.join(profile, relative.slice(8)) : path.join(area, relative);
}

function hash(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

async function listen(server) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  return server.address().port;
}

async function control(action, label, pid, seconds = 22) {
  const script = path.join(__dirname, 'Invoke-PlaySpaceUpdateControl.ps1');
  const args = ['-NoProfile', '-NonInteractive', '-File', script, '-LauncherPath', exe,
    '-Action', action, '-TimeoutSeconds', String(seconds)];
  if (label) args.push('-Label', label);
  if (pid) args.push('-LauncherProcessId', String(pid));
  const { stdout } = await exec('powershell.exe', args, { windowsHide: true, timeout: (seconds + 8) * 1000 });
  return stdout.trim();
}

async function main() {
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  await assert.rejects(() => fs.access(profile), { code: 'ENOENT' });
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
  const proxyUrl = 'http://127.0.0.1:' + proxyPort;
  const env = {
    ...process.env, HTTPS_PROXY: proxyUrl, NO_PROXY: '127.0.0.1,localhost,.localhost',
    PLAYSPACE_NEXT_PROFILE: profile, WEBVIEW2_USER_DATA_FOLDER: path.join(area, 'webview'),
    RUST_BACKTRACE: '1',
  };
  delete env.PLAYSPACE_FIXTURE_PFX_PASSWORD;
  const child = spawn(exe, [], { env, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let launchError = '';
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (data) => { launchError = (launchError + data).slice(-1800); });
  child.on('error', (error) => { launchError = error.message; });
  try {
    const old = child.pid;
    await control('find', '^Your library$', old, 32);
    await control('invoke', '^(Settings|Open settings)$', old);
    const check = () => control('invoke', '^Check for updates$', old);
    const install = () => control('invoke', '^Download and install$', old);
    await check();
    await control('find', '^2[.]4[.]0$', old);
    await install();
    await control('find', 'signature.*(invalid|verif|fail)|invalid signature|verif.*signature', old);
    assert(hits.corrupted > 0);
    assert.equal(hash(await fs.readFile(exe)), hash(oldBinary));
    rejectDownload = false;
    await check();
    await control('find', '^2[.]4[.]0$', old);
    await install();
    let replaced = false;
    for (let attempt = 0; attempt < 90; attempt++) {
      const observed = await fs.readFile(exe).then(hash, () => null);
      if (observed === process.env.EXPECTED_APP_SHA256.toLowerCase() && child.exitCode !== null) {
        replaced = true;
        break;
      }
      await sleep(500);
    }
    assert(replaced, 'The signed installer did not replace and restart the 2.3.0 application');
    const newPid = Number(await control('locate', undefined, undefined, 32));
    assert(newPid > 0 && newPid !== old, 'Expected a restarted application process');
    assert(hits.feed >= 2 && hits.good > 0);
    assert.equal(hash(await fs.readFile(exe)), process.env.EXPECTED_APP_SHA256.toLowerCase());
    for (const [file, value] of fixtures) {
      assert.deepEqual(JSON.parse(await fs.readFile(fixturePath(file), 'utf8')), value, file);
    }
    const prefs = JSON.parse(await fs.readFile(path.join(profile, 'preferences.json'), 'utf8'));
    assert.equal(prefs.Language, 'en');
    assert.equal(prefs.Atmosphere?.theme ?? prefs.SeasonalTheme, 'winter');
    assert.equal(prefs.HomeBanner, true);
    await control('find', '^(Library|All games)$', newPid);
    await control('invoke', '^Performance$', newPid);
    await control('find', '^(Performance|PlaySpace Performance)$', newPid);
    await control('invoke', '^(Settings|Open settings)$', newPid);
    await control('invoke', '^Live Design$', newPid);
    await control('find', '^PlaySpace Live Design$', newPid);
    console.log(JSON.stringify({ previous: '2.3.0', installed: candidateVersion,
      corruptCandidateRejected: true, originalUpdaterUsed: true, restarted: true, preserved: fixtures.size, hits }));
  } catch (error) {
    const local = launchError.replace(/[A-Za-z]:[\\/][^\r\n:]+/g, '[Windows path]');
    if (local) console.error(local);
    throw error;
  } finally {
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
