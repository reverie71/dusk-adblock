// Starts the installed Google Chrome for the tests: without a window, with an empty temporary profile, with the extension loaded,
// and with every website answered by a small server on this computer. Nothing goes to the internet.
// Talks to Chrome over its DevTools protocol, so the tests need no packages.
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXTENSION = fileURLToPath(new URL('../extension', import.meta.url));

const CHROME = process.env.CHROME ?? {
  darwin: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  win32: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
}[process.platform] ?? 'google-chrome';

export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

export async function waitFor(check, what, ms = 10000) {
  const stopAt = Date.now() + ms;
  for (;;) {
    const result = await check();
    if (result) return result;
    if (Date.now() > stopAt) throw new Error(`Waited too long for: ${what}`);
    await sleep(100);
  }
}

// A web server that plays every website. `pages` maps 'host/path' to HTML, or to a list of pieces that come one after the other, like
// over a slow connection. Everything else gets an empty answer.
// `requests` collects what arrived: a blocked request never gets here.
async function startServer(folder, pages) {
  const key = path.join(folder, 'key.pem');
  const cert = path.join(folder, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2', '-subj', '/CN=test', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const requests = [];
  const server = https.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (request, response) => {
    const url = `https://${request.headers.host}${request.url}`;
    const chunks = [];
    request.on('data', (chunk) => chunks.push(chunk));
    request.on('end', () => {
      requests.push({ url, headers: request.headers, body: Buffer.concat(chunks) });
      const { host, pathname } = new URL(url);
      const page = pages[host + pathname];
      const type = page !== undefined ? (pathname.startsWith('/youtubei/') ? 'application/json' : 'text/html')
        : { script: 'text/javascript', style: 'text/css' }[request.headers['sec-fetch-dest']] ?? 'text/plain';
      response.writeHead(200, { 'content-type': type, 'access-control-allow-origin': '*' });
      const pieces = [page ?? ''].flat();
      pieces.forEach((piece, i) => setTimeout(() => (i === pieces.length - 1 ? response.end(piece) : response.write(piece)), 150 * i));
    });
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  return { server, requests, port: server.address().port };
}

// Opens Chrome. `edit(folder)` can change a copy of the extension before it is loaded. `local: false` uses the real internet.
export async function openChrome({ extension = EXTENSION, pages = {}, edit = () => {}, local = true, flags = [] } = {}) {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'adblock-test-'));
  // A copy, because Chrome writes files of its own into an extension folder.
  const copy = path.join(folder, 'extension');
  fs.cpSync(extension, copy, { recursive: true, filter: (file) => path.basename(file) !== '_metadata' });
  edit(copy);

  const { server, requests, port } = await startServer(folder, pages);
  const chrome = spawn(CHROME, [
    '--headless=new', '--remote-debugging-port=0', `--user-data-dir=${path.join(folder, 'profile')}`, '--enable-unsafe-extension-debugging',
    '--no-first-run', '--no-default-browser-check', '--mute-audio', '--window-size=1280,900', ...flags,
    ...(local ? [`--host-resolver-rules=MAP * 127.0.0.1:${port}`, '--ignore-certificate-errors', '--disable-background-networking'] : []),
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'pipe'] });
  process.once('exit', () => chrome.kill()); // also when a test fails halfway
  const address = await new Promise((done, fail) => {
    let text = '';
    chrome.stderr.on('data', (data) => {
      text += data;
      const match = /DevTools listening on (ws:\S+)/.exec(text);
      if (match) done(match[1]);
    });
    chrome.on('error', fail);
    chrome.on('exit', () => fail(new Error(`Chrome stopped: ${text.slice(-500)}`)));
  });

  const socket = new WebSocket(address);
  await new Promise((done, fail) => { socket.onopen = done; socket.onerror = fail; });
  const waiting = new Map();
  const listeners = new Set();
  let lastId = 0;
  socket.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (!message.id) { for (const listener of listeners) listener(message); return; }
    const { done, fail, method } = waiting.get(message.id);
    waiting.delete(message.id);
    if (message.error) fail(new Error(`${method}: ${message.error.message}`));
    else done(message.result);
  };
  const send = (method, params = {}, sessionId = undefined) => new Promise((done, fail) => {
    const id = ++lastId;
    waiting.set(id, { done, fail, method });
    socket.send(JSON.stringify({ id, method, params, sessionId }));
  });

  // A tab, frame or worker to run code in.
  async function attach(targetId) {
    const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
    return {
      send: (method, params) => send(method, params, sessionId),
      onEvent: (listener) => listeners.add((message) => message.sessionId === sessionId && listener(message)),
      // Runs a function there and returns what it returns.
      async run(code, ...args) {
        const expression = `(${code})(...${JSON.stringify(args)})`;
        const { result, exceptionDetails } = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, sessionId);
        if (exceptionDetails) throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
        return result.value;
      },
      close: () => send('Target.closeTarget', { targetId }),
    };
  }

  const { id } = await send('Extensions.loadUnpacked', { path: copy });
  const target = await waitFor(async () => {
    const { targetInfos } = await send('Target.getTargets');
    return targetInfos.find(({ type, url }) => type === 'service_worker' && url.startsWith(`chrome-extension://${id}/`));
  }, 'the extension to start', 30000);
  const worker = await attach(target.targetId);
  await waitFor(() => worker.run('async () => (await globalThis.chrome?.scripting?.getRegisteredContentScripts())?.length > 2'), 'the settings to be applied', 30000);

  async function openTab(url, { beforeLoad } = {}) {
    const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
    const tab = await attach(targetId);
    await tab.send('Page.enable');
    if (beforeLoad) await beforeLoad(tab);
    const loaded = new Promise((done) => tab.onEvent(({ method }) => { if (method === 'Page.loadEventFired') done(); }));
    await tab.send('Page.navigate', { url });
    await Promise.race([loaded, sleep(20000)]);
    return tab;
  }

  return {
    id, worker, openTab, requests, send,
    arrived: (url) => requests.some((request) => request.url.startsWith(url)),
    async close() {
      socket.close();
      if (chrome.exitCode === null && chrome.signalCode === null) { // it may have stopped by itself
        const stopped = new Promise((done) => chrome.once('exit', done));
        chrome.kill();
        await Promise.race([stopped, sleep(5000)]);
        chrome.kill('SIGKILL');
      }
      server.closeAllConnections();
      server.close();
      fs.rmSync(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    },
  };
}
