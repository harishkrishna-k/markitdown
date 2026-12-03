/* MarkItDown service worker.
 *
 * - Network-first for the HTML shell and version.json (spot new upstream builds).
 * - Cache-first for immutable Pyodide / PyPI / wheel assets (instant offline loads).
 */

const CACHE_NAME = "markitdown-app-v13";
const CACHE_PREFIX = "markitdown-";

const SCOPE = new URL("./", self.location.href);
const scoped = (path) => new URL(path, SCOPE).href;
const pathOf = (path) => new URL(path, SCOPE).pathname;

const ROOT_URL = SCOPE.href;
const INDEX_URL = scoped("index.html");
const VERSION_URL = scoped("version.json");
const VERSION_KEY = scoped("__synced_version__");

const ROOT_PATH = pathOf("./");
const INDEX_PATH = pathOf("index.html");
const VERSION_PATH = pathOf("version.json");

const PYODIDE_BASE = "https://cdn.jsdelivr.net/pyodide/v0.27.7/full/";

/* Core runtime plus the full dependency closure for the packages the worker
 * may load on demand. Cached silently in the background so toggling a format
 * never hits the network. */
const PYODIDE_WASM_FILES = [
  "pyodide.asm.js",
  "pyodide.asm.wasm",
  "python_stdlib.zip",
  "beautifulsoup4-4.12.3-py3-none-any.whl",
  "certifi-2024.12.14-py3-none-any.whl",
  "cffi-1.17.1-cp312-cp312-pyodide_2024_0_wasm32.whl",
  "charset_normalizer-3.3.2-py3-none-any.whl",
  "cryptography-42.0.5-cp312-cp312-pyodide_2024_0_wasm32.whl",
  "idna-3.7-py3-none-any.whl",
  "lxml-5.2.1-cp312-cp312-pyodide_2024_0_wasm32.whl",
  "numpy-2.0.2-cp312-cp312-pyodide_2024_0_wasm32.whl",
  "openssl-1.1.1w.zip",
  "pandas-2.2.3-cp312-cp312-pyodide_2024_0_wasm32.whl",
  "pillow-10.2.0-cp312-cp312-pyodide_2024_0_wasm32.whl",
  "pycparser-2.22-py3-none-any.whl",
  "python_dateutil-2.9.0.post0-py2.py3-none-any.whl",
  "pytz-2024.1-py2.py3-none-any.whl",
  "requests-2.31.0-py3-none-any.whl",
  "six-1.16.0-py2.py3-none-any.whl",
  "soupsieve-2.5-py3-none-any.whl",
  "typing_extensions-4.11.0-py3-none-any.whl",
  "urllib3-2.2.3-py3-none-any.whl",
  "xlrd-2.0.1-py2.py3-none-any.whl",
];

/* Stable names written by scripts/build_wasm_wheel.py. */
const LOCAL_WHEELS = [
  "markdownify.whl",
  "defusedxml.whl",
  "pdfminer_six.whl",
  "pdfplumber.whl",
  "mammoth.whl",
  "cobble.whl",
  "python_pptx.whl",
  "openpyxl.whl",
  "et_xmlfile.whl",
];

const PRECACHE_URLS = [
  ROOT_URL,
  INDEX_URL,
  VERSION_URL,
  scoped("styles.css"),
  scoped("app.js"),
  scoped("worker.js"),
  scoped("manifest.json"),
  scoped("icons/md-icon.png"),
  `${PYODIDE_BASE}pyodide.js`,
  `${PYODIDE_BASE}pyodide-lock.json`,
  ...PYODIDE_WASM_FILES.map((file) => `${PYODIDE_BASE}${file}`),
  ...LOCAL_WHEELS.map((file) => scoped(`wheels/${file}`)),
  "https://cdn.jsdelivr.net/npm/marked@15/+esm",
  "https://cdn.jsdelivr.net/npm/dompurify@3/+esm",
  "https://cdn.jsdelivr.net/npm/jszip@3.10.1/+esm",
];

function wheelUrl(filename) {
  return scoped(filename);
}

async function pruneWheels(currentFilename) {
  const cache = await caches.open(CACHE_NAME);
  let current = currentFilename;

  if (!current) {
    const marker = await cache.match(VERSION_KEY);
    if (marker) {
      try {
        current = (await marker.json()).wheel || null;
      } catch (_) {
        current = null;
      }
    }
  }

  /* Without a known current build there is nothing safe to prune: the
   * activation step already deletes the entire previous cache version. */
  if (!current) return;

  const currentHref = wheelUrl(current);
  for (const request of await cache.keys()) {
    const url = new URL(request.url);
    if (url.origin !== self.location.origin || !/(?:^|\/)wheels\/markitdown-[^/]+\.whl$/.test(url.pathname)) {
      continue;
    }
    const isCurrent = currentHref
      ? url.href === currentHref || url.pathname.endsWith(`/${String(current).split("/").pop()}`)
      : false;
    if (!isCurrent) await cache.delete(request);
  }
}

async function rememberVersion(response) {
  try {
    const data = await response.clone().json();
    if (!data || !data.wheel) return;
    const cache = await caches.open(CACHE_NAME);
    await cache.put(
      VERSION_KEY,
      new Response(JSON.stringify({ wheel: data.wheel, sha: data.sha || null }), {
        headers: { "content-type": "application/json" },
      }),
    );
    await pruneWheels(data.wheel);
  } catch (_) {
    /* A malformed version.json must never break navigation. */
  }
}

async function networkFirst(request, isNavigation) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (response && response.ok) {
      await cache.put(request, response.clone());
      if (isNavigation) await cache.put(INDEX_URL, response.clone());
      if (new URL(request.url).pathname === VERSION_PATH) await rememberVersion(response.clone());
    }
    return response;
  } catch (error) {
    const cached =
      (await cache.match(request)) ||
      (isNavigation ? await cache.match(INDEX_URL) : null) ||
      (await cache.match(ROOT_URL));
    if (cached) return cached;
    if (isNavigation) {
      return new Response(
        "<!doctype html><meta charset=utf-8><title>Offline</title><h1>You are offline</h1><p>Reconnect once to cache the app.</p>",
        { status: 503, headers: { "content-type": "text/html; charset=utf-8" } },
      );
    }
    throw error;
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response && (response.ok || response.type === "opaque")) {
    await cache.put(request, response.clone());
  }
  return response;
}

async function staleWhileRevalidate(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request);
  const network = fetch(request)
    .then(async (response) => {
      if (response && (response.ok || response.type === "opaque")) {
        await cache.put(request, response.clone());
      }
      return response;
    })
    .catch(() => null);

  if (cached) return cached;
  const response = await network;
  return response || (await cache.match(request)) || Response.error();
}

function isExternalCacheable(url) {
  return (
    url.hostname === "cdn.jsdelivr.net" ||
    url.hostname === "files.pythonhosted.org" ||
    url.hostname === "pypi.org"
  );
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await Promise.allSettled(
        PRECACHE_URLS.map((url) => cache.add(new Request(url, { cache: "reload" })).catch(() => undefined)),
      );

      /* version.json names the SHA-stamped converter wheel. Cache it too so a
       * fresh install is fully offline-capable once this worker activates. */
      try {
        const response = await cache.match(VERSION_URL);
        if (response) {
          const version = await response.clone().json();
          if (version && version.wheel) {
            await cache.add(new Request(scoped(version.wheel), { cache: "reload" })).catch(() => undefined);
            await cache.put(
              VERSION_KEY,
              new Response(JSON.stringify({ wheel: version.wheel, sha: version.sha || null }), {
                headers: { "content-type": "application/json" },
              }),
            );
          }
        }
      } catch (_) {
        /* Missing or malformed metadata must not block activation. */
      }
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(
        names
          .filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME)
          .map((name) => caches.delete(name)),
      );
      await self.clients.claim();
      await pruneWheels();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);

  if (url.origin === self.location.origin) {
    if (request.mode === "navigate" || url.pathname === ROOT_PATH || url.pathname === INDEX_PATH) {
      event.respondWith(networkFirst(request, true));
    } else if (url.pathname === VERSION_PATH) {
      event.respondWith(networkFirst(request, false));
    } else if (url.pathname.includes("/wheels/")) {
      event.respondWith(cacheFirst(request));
    } else {
      event.respondWith(staleWhileRevalidate(request));
    }
    return;
  }

  if (isExternalCacheable(url)) {
    event.respondWith(cacheFirst(request));
  }
});

self.addEventListener("message", (event) => {
  if (event.data === "SKIP_WAITING" || (event.data && event.data.type === "SKIP_WAITING")) {
    self.skipWaiting();
  }
});
