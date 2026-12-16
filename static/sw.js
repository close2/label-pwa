// Copyright 2026 Christian Loitsch
// SPDX-License-Identifier: Apache-2.0
//
// Network-first for the app shell: online you always get the current version from the
// gateway, offline (or after a 3 s timeout) the cached copy. /api is never cached.

const CACHE = 'label-pwa-v1';
const SHELL = [
  '/',
  '/app.js',
  '/render.js',
  '/style.css',
  '/vendor/qrcode-generator.mjs',
  '/manifest.webmanifest',
  '/icons/icon.svg',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(SHELL)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (event.request.method !== 'GET' || url.origin !== self.location.origin || url.pathname.startsWith('/api/')) return;
  // Navigations (including share-target URLs with a query) all map to the app shell.
  const key = event.request.mode === 'navigate' ? '/' : url.pathname;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const network = fetch(event.request).then((res) => {
      if (res.ok) cache.put(key, res.clone());
      return res;
    });
    const timeout = new Promise((resolve) => setTimeout(resolve, 3000));
    try {
      const res = await Promise.race([network, timeout]);
      if (res) return res;
    } catch {
      // offline
    }
    const cached = await cache.match(key);
    return cached || network;
  })());
});
