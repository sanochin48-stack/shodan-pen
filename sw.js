// アプリを更新したら VERSION の数字を上げる
const VERSION = 'shodan-pen-v1.2';
const FILES = ['./','index.html','app.js','assets.js','pdf.min.js','pdf.worker.min.js','pdf-lib.min.js','manifest.webmanifest','icon-192.png','icon-512.png'];
self.addEventListener('install', e => e.waitUntil(
  caches.open(VERSION).then(c => c.addAll(FILES.map(f => new Request(f, {cache:'reload'})))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(
  caches.keys().then(ks => Promise.all(ks.filter(k => k.startsWith('shodan-pen-') && k !== VERSION).map(k => caches.delete(k)))).then(() => clients.claim())));
self.addEventListener('fetch', e => e.respondWith(
  caches.match(e.request, {ignoreSearch:true}).then(r => r || fetch(e.request))));
