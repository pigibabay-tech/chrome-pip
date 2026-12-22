// Простейший локальный сервер для живой проверки: отдаёт тестовые страницы и видео.
// Запуск: node tests/live/server.mjs <путь-к-видео> [порт] [ключ.pem cert.pem]
// Chrome разрешает авто-PiP только для https:// или file://, поэтому для живой
// проверки нужен HTTPS (самоподписанный сертификат подойдёт).
import http from 'node:http';
import https from 'node:https';
import { createReadStream, statSync, existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function serveVideo(req, res, filePath) {
  const stat = statSync(filePath);
  const mime = /\.webm$/i.test(filePath) ? 'video/webm' : 'video/mp4';
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    const start = m && m[1] ? Number(m[1]) : 0;
    const end = m && m[2] ? Math.min(Number(m[2]), stat.size - 1) : stat.size - 1;
    res.writeHead(206, {
      'content-type': mime,
      'content-range': `bytes ${start}-${end}/${stat.size}`,
      'accept-ranges': 'bytes',
      'content-length': end - start + 1,
    });
    createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, {
      'content-type': mime,
      'accept-ranges': 'bytes',
      'content-length': stat.size,
    });
    createReadStream(filePath).pipe(res);
  }
}

function testPageHtml({ videoSrc, loop, title }) {
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>${title}</title>
<style>body{margin:20px;font-family:system-ui}video{display:block;width:640px;height:360px;background:#000}</style></head>
<body>
<button id="play">Play</button>
<div id="wrap">
  <span id="before">before</span>
  <video id="v" src="${videoSrc}" playsinline${loop ? ' loop' : ''} controls style="width:640px;height:360px;background:#000"></video>
  <span id="after">after</span>
</div>
<pre id="log"></pre>
<script>
const video = document.getElementById('v');
window.events = [];
window.siteVisibility = [];
window.siteClicks = 0;
window.siteAuto = 0;
['play','pause','ended','enterpictureinpicture','leavepictureinpicture'].forEach((name) => {
  video.addEventListener(name, () => window.events.push(name + '@' + Math.round(performance.now())));
});
try {
  navigator.mediaSession.setActionHandler('enterpictureinpicture', () => { window.siteAuto++; });
} catch (_) {}
document.addEventListener('visibilitychange', () => window.siteVisibility.push(document.visibilityState));
document.addEventListener('click', () => { window.siteClicks++; });
document.getElementById('play').addEventListener('click', () => video.play().catch((e) => { window.playError = String(e); }));
window.testState = () => ({
  paused: video.paused,
  ended: video.ended,
  currentTime: video.currentTime,
  duration: video.duration,
  readyState: video.readyState,
  muted: video.muted,
  volume: video.volume,
  visibility: document.visibilityState,
  inDom: document.body.contains(video),
  parentId: video.parentNode && video.parentNode.id,
  nextId: video.nextElementSibling && video.nextElementSibling.id,
  prevId: video.previousElementSibling && video.previousElementSibling.id,
  controls: video.controls,
  styleAttr: video.getAttribute('style'),
  disablePip: video.disablePictureInPicture,
  pipElement: !!document.pictureInPictureElement,
  docPipWindow: !!(window.documentPictureInPicture && documentPictureInPicture.window),
  extension: !!(window.__autoPip && window.__autoPip.getState),
  pipState: window.__autoPip ? window.__autoPip.getState() : null,
  audioBytes: video.webkitAudioDecodedByteCount || 0,
  siteAuto: window.siteAuto || 0,
  siteVisibility: window.siteVisibility.slice(),
  siteClicks: window.siteClicks || 0,
  events: window.events.slice(),
});
</script></body></html>`;
}

function shadowPageHtml() {
  return `<!doctype html>
<html lang="ru"><head><meta charset="utf-8"><title>PiP live shadow test</title>
<style>body{margin:20px;font-family:system-ui}</style></head>
<body>
<button id="play">Play</button>
<div id="host"></div>
<script>
const host = document.getElementById('host');
const root = host.attachShadow({ mode: 'open' });
root.innerHTML = '<span id="before">before</span><video id="sv" src="/sample.mp4" playsinline loop controls style="width:640px;height:360px;background:#000"></video><span id="after">after</span>';
const video = root.getElementById('sv');
window.events = [];
['play','pause'].forEach((name) => video.addEventListener(name, () => window.events.push(name)));
document.getElementById('play').addEventListener('click', () => video.play().catch((e) => { window.playError = String(e); }));
window.shadowTestState = () => {
  const w = window.documentPictureInPicture && documentPictureInPicture.window;
  const pv = w && w.document.querySelector('video');
  return {
    paused: video.paused,
    readyState: video.readyState,
    currentTime: video.currentTime,
    duration: video.duration,
    audioBytes: video.webkitAudioDecodedByteCount || 0,
    inShadow: root.contains(video),
    nextId: video.nextElementSibling && video.nextElementSibling.id,
    controls: video.controls,
    styleAttr: video.getAttribute('style'),
    docPipWindow: !!w,
    pipVideoId: pv ? pv.id : null,
    pipPlaying: !!(pv && !pv.paused),
    visibility: document.visibilityState,
    extension: !!(window.__autoPip && window.__autoPip.getState),
    pipState: window.__autoPip ? window.__autoPip.getState() : null,
    audioBytesPage: video.webkitAudioDecodedByteCount || 0,
  };
};
</script></body></html>`;
}

export function startServer(videoPath, port = 0, tls = null, opts = {}) {
  const longVideoPath = opts.longVideo || null;
  const mainHtml = testPageHtml({ videoSrc: '/sample.mp4', loop: true, title: 'PiP live test' });
  const longHtml = testPageHtml({ videoSrc: '/long.mp4', loop: false, title: 'PiP live test (long)' });
  const shadowHtml = shadowPageHtml();
  const handler = (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/' || url.pathname === '/test.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(mainHtml);
      return;
    }
    if (url.pathname === '/long.html') {
      if (!longVideoPath) {
        res.writeHead(404);
        res.end('long video not configured');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(longHtml);
      return;
    }
    if (url.pathname === '/shadow.html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(shadowHtml);
      return;
    }
    if (url.pathname === '/sample.mp4') {
      serveVideo(req, res, videoPath);
      return;
    }
    if (url.pathname === '/long.mp4') {
      if (longVideoPath && existsSync(longVideoPath)) {
        serveVideo(req, res, longVideoPath);
        return;
      }
      res.writeHead(404);
      res.end('long video not found');
      return;
    }
    res.writeHead(404);
    res.end('not found');
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  const scheme = tls ? 'https' : 'http';
  return new Promise((resolve) => {
    server.listen(port, '127.0.0.1', () => {
      const actual = server.address().port;
      resolve({ server, port: actual, origin: `${scheme}://127.0.0.1:${actual}`, url: `${scheme}://127.0.0.1:${actual}/test.html` });
    });
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  const videoPath = process.argv[2];
  if (!videoPath || !existsSync(videoPath)) {
    console.error('Укажи путь к видео: node tests/live/server.mjs <video> [port] [key.pem cert.pem]');
    process.exit(1);
  }
  const port = Number(process.argv[3] || 8765);
  let tls = null;
  if (process.argv[4] && process.argv[5]) {
    tls = { key: readFileSync(process.argv[4]), cert: readFileSync(process.argv[5]) };
  }
  startServer(videoPath, port, tls).then(({ url }) => console.log(url));
}
