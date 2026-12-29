/**
 * Service Worker：核心壳预缓存 + 离线秒开 + 后台更新
 *
 * 策略：
 * - install 时仅预缓存轻量核心壳（CORE_ASSETS，相对路径，适配任意部署子路径）；
 * - activate 时清理旧版本缓存并接管所有页面；
 * - 导航请求与应用资源（js/css/icons/manifest）走 Stale-While-Revalidate：
 *   优先秒开缓存，同时后台拉新版更新缓存；
 * - vendor/ 资源走 Cache-First：重型按需库（Mermaid / KaTeX / AnyDoc 等）
 *   首次访问后才进入运行时缓存，不塞进首屏预缓存；
 * - 绝不缓存 sw.js 本身；只拦截同源 GET 请求。
 */

const CACHE_VERSION = '1.1.0';
const CACHE_PREFIX = 'markpane-v';
const CACHE_NAME = CACHE_PREFIX + CACHE_VERSION;

// 仅预缓存轻量核心壳（约 350 KB），全部相对路径，适配任意部署子路径。
const CORE_ASSETS = [
  './',
  './index.html',
  './manifest.json',
  './css/app.css',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './js/anydoc-loader.js',
  './js/app.js',
  './js/blocks.js',
  './js/config.js',
  './js/deps.js',
  './js/edit-session.js',
  './js/export.js',
  './js/file-system.js',
  './js/inline-edit.js',
  './js/mapping.js',
  './js/mermaid.js',
  './js/pwa.js',
  './js/save.js',
  './js/sync-scroll.js',
  './js/toc.js',
  './js/utils.js',
  './js/virtual-source.js',
  // 首屏核心 vendor（渲染 Markdown / 净化 / 高亮必需）
  './vendor/marked.min.js',
  './vendor/purify.min.js',
  './vendor/highlight.min.js',
  './vendor/github.min.css',
  './vendor/github-dark.min.css',
  // 重型按需库（mermaid / katex* / auto-render / fonts / anydoc）不预缓存，
  // 由 fetch 中的 Cache-First 运行时按需缓存。
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(CORE_ASSETS))
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
            .map((key) => caches.delete(key)),
        ),
      )
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  let url;
  try {
    url = new URL(request.url);
  } catch {
    return;
  }
  if (url.origin !== self.location.origin) return;
  // 绝不缓存 sw.js 本身，避免更新被旧 Service Worker 拦截。
  if (/\/sw\.js$/.test(url.pathname)) return;

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      if (request.mode === 'navigate') {
        // 导航：Stale-While-Revalidate，优先秒开缓存，后台更新 index.html。
        const cached =
          (await cache.match(request, { ignoreSearch: true })) ||
          (await cache.match('./index.html'));
        if (cached) {
          event.waitUntil(
            (async () => {
              try {
                const res = await fetch(request, { cache: 'no-cache' });
                if (res.ok && res.status === 200) {
                  await cache.put('./index.html', res.clone());
                  await cache.put('./', res);
                }
              } catch {
                // 离线时静默吞掉，后台更新失败不影响已秒开的页面。
              }
            })(),
          );
          return cached;
        }
        try {
          const res = await fetch(request);
          if (res.ok) await cache.put(request, res.clone());
          return res;
        } catch {
          const fallback = await cache.match('./index.html');
          if (fallback) return fallback;
          throw new Error('导航请求离线且无缓存兜底');
        }
      }

      if (url.pathname.includes('/vendor/')) {
        // vendor/：Cache-First。命中直接返回；未命中拉取后（仅 200）写入缓存。
        const cached = await cache.match(request, { ignoreSearch: true });
        if (cached) return cached;
        const res = await fetch(request);
        if (res.ok && res.status === 200) {
          await cache.put(request, res.clone());
        }
        return res;
      }

      // 其他同源应用资源（js/*、css/*、icons/*、manifest.json 等）：
      // Stale-While-Revalidate，命中秒开并后台更新，未命中走网络并写入缓存。
      const cached = await cache.match(request, { ignoreSearch: true });
      if (cached) {
        event.waitUntil(
          (async () => {
            try {
              const res = await fetch(request, { cache: 'no-cache' });
              if (res.ok) await cache.put(request, res);
            } catch {
              // 离线时静默吞掉。
            }
          })(),
        );
        return cached;
      }
      const res = await fetch(request);
      if (res.ok) await cache.put(request, res.clone());
      return res;
    }),
  );
});
