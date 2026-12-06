// Minimal PWA Service Worker (v18)
// 仅用于启用手机桌面独立全屏 App 模式，不拦截缓存实时战绩接口与页面更新
self.addEventListener('install', () => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  event.respondWith(fetch(event.request));
});
