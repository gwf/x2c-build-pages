const revision = "g46GEmEMio4KvYgUSmxHG3xmcvgckjjdh6MGWGbAYok=";
const files = [["app-icon-generation.mjs","sha256-eJtbXmjqBZb1xO6/lLS41ICITruzRZM0Y2AIzFORdXk="],["app-icon.png","sha256-LkbrDQoosL7/V1iQUxNsjtPm1R0K3YLZwaFnSNgR96Y="],["bindings.json","sha256-WRzahv7J3RiopPvCcRvFO1pBQmDlw0vfOOU8VwLsxvs="],["camera.mjs","sha256-Pk9xq0k54Tc9o2nYM9tfbrSpoKoFdILbcxqixjr3uw8="],["host.mjs","sha256-u4oHWh2RelWK4Y0LaQdq1KwZwt28YnJpxrCZY+Y4uz0="],["index.html","sha256-9t12R+hV9OoGL9Rc3rb/2JEUp/7Ng70cPkXjVMLS8Qg="],["links.css","sha256-Iyx8DJbObRp9amTEXzc7FsySh3jI3CmdZOOWYlZ2oFU="],["notices.txt","sha256-GzrC73Wk1WDEEXDid/mB9LH5EuBZYZIADHmzGoU+WcQ="],["offline.mjs","sha256-QAfG54W+nZta7ntKfCN/U2q+bEm3Y2MKjCZFxB0ysG0="],["payload.mjs","sha256-orFzE3CApGXfexgJSOjHl/UyC5Xm0fbDEvts8iGJle4="],["player-550f81f76634416d.js","sha256-VQ+B92Y0QW2VVp2nRD4i0X5q+RQ1DJtTBd1yhnKDev8="],["qrcode.mjs","sha256-6pHXEYpTlSiRcNqEi3xnWLmWFjv7zPMSWRq2WkkRt8A="],["sensors.mjs","sha256-6cvePSx7Sd63xKBtfKfCw8do1LISNT5lbjBwsaGWQF0="],["updates.mjs","sha256-LPUpaIJm+gPcTG8tZjgCR1uSUQ3vP6uS6IABWC1kQuk="]];
const singleDocument = false;
// bundle.mjs prepends the file digests and revision. Keep installations
// independent even when an origin hosts several apps in adjacent folders.
const prefix = 'x2c:' + encodeURIComponent(self.registration.scope) + ':';
const cacheName = prefix + revision;
const resources = new Map(files.map(([name, digest]) =>
  [new URL(name, self.registration.scope).href, digest]));

async function reuse(previous, cache, url, integrity) {
  const response = await previous.match(url);
  if (!response || !response.ok) return false;
  const bytes = await response.clone().arrayBuffer();
  const sha = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  if ('sha256-' + btoa(String.fromCharCode(...sha)) !== integrity) return false;
  await cache.put(url, response);
  return true;
}

self.oninstall = event => event.waitUntil((async () => {
  const old = (await caches.keys()).find(name => name.startsWith(prefix) && name !== cacheName);
  const previous = old && await caches.open(old);
  const cache = await caches.open(cacheName);
  // Reuse verified bytes in a separate cache. Keep the active worker and
  // its complete version intact if any new file is missing or corrupt.
  try {
    const missing = [];
    for (const [url, integrity] of resources) {
      if (previous && await reuse(previous, cache, url, integrity)) continue;
      missing.push(new Request(url, {cache:'reload', integrity}));
    }
    if (missing.length) await saveFiles(cache, missing);
  } catch (error) {
    await caches.delete(cacheName);
    throw error;
  }
  // An embedded program needs no more files. A multi-file viewer can
  // still start workers, so keep its matching files until it closes.
  if (singleDocument) await self.skipWaiting();
})());

self.onactivate = event => event.waitUntil((async () => {
  for (const name of await caches.keys())
    if (name.startsWith(prefix) && name !== cacheName) await caches.delete(name);
  await self.clients.claim();
})());

self.onfetch = event => {
  if (event.request.method !== 'GET') return;
  const target = new URL(event.request.url);
  target.search = '';
  target.hash = '';
  if (target.href === self.registration.scope) target.pathname += 'index.html';
  if (!resources.has(target.href)) return;
  event.respondWith((async () => {
    const cache = await caches.open(cacheName);
    return await cache.match(target.href) || fetch(event.request);
  })());
};

async function saveFiles(cache, missing) {
  await Promise.all(missing.map(async request => {
    const {url, integrity} = request;
    const asset = new URL(url);
    asset.searchParams.set("sdk", integrity.slice("sha256-".length));
    const response = await fetch(asset, {cache:"reload", integrity});
    if (!response.ok) throw Error("Missing offline file: " + asset.pathname);
    await cache.put(url, response);
  }));
}

// The package worker verifies integrity before committing a complete set.
// Check for eviction on demand and repair only against the same digests.
self.onmessage = event => {
  if (event.data === "activate") {
    const [port] = event.ports;
    event.waitUntil((async () => {
      const windows = await self.clients.matchAll({type:"window", includeUncontrolled:true});
      // Other windows in this scope may still need the previous runtime.
      const busy = windows.some(client => client.id !== event.source.id &&
        client.frameType !== "nested" && client.url.startsWith(self.registration.scope));
      if (!busy) await self.skipWaiting();
      port.postMessage(!busy);
    })().catch(() => port.postMessage(false)));
    return;
  }
  if (event.data !== "check" && event.data !== "repair") return;
  const [port] = event.ports;
  event.waitUntil((async () => {
    const cache = await caches.open(cacheName);
    const present = new Set((await cache.keys()).map(request => request.url));
    const missing = [];
    for (const [url, integrity] of resources)
      if (!present.has(url)) missing.push(new Request(url, {cache:"reload", integrity}));
    if (missing.length && event.data === "repair") await saveFiles(cache, missing);
    port.postMessage(!missing.length || event.data === "repair");
  })().catch(() => port.postMessage(false)));
};
