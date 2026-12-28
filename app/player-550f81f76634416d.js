"use strict";
const ide = new URL("../ide/", location.href);
const compiler = new URL("../agent/0e92bec01449f004656b8120007166baca69049f10e1b3bb0b4c3eff9f0a05b5/", location.href);
const playerRuntime = "NsdF3iOUT6Xjcd_2yKwJxIvVKAIeCIdKKQ6WCb5PaVE";
// The first manifest must be available during parsing. Keep only the final
// PNG and a revision locally, never the description or the model's SVG.
function appIcons(build, manifest, link) {
  const storage = "player-icon:" + build;
  const panel = document.querySelector("#icons");
  const form = panel.querySelector("form");
  const message = panel.querySelector("p[role]");
  const preview = panel.querySelector("img");
  const reset = panel.querySelector("[type=button]");
  const original = manifest.icons[0].src;
  let job;
  const read = () => JSON.parse(localStorage.getItem(storage) || "{}");
  function display({png}) {
    const src = png?.startsWith("data:image/png;base64,") ? png : original;
    preview.src = src;
    document.querySelector('link[rel="apple-touch-icon"]').href = src;
    manifest.icons[0].src = src;
    link.href = "data:application/manifest+json," + encodeURIComponent(JSON.stringify(manifest));
  }
  try { display(read()); } catch { return; }
  if (!navigator.locks) return;
  panel.hidden = false;
  function cancel() {
    job?.abort();
    job = null;
    message.textContent = "";
  }
  window.addEventListener("pagehide", cancel);
  window.addEventListener("hashchange", cancel);
  window.addEventListener("storage", event => {
    if (event.key === storage || event.key === null) {
      cancel();
      display(read());
    }
  });

  async function change(description) {
    cancel();
    job = new AbortController();
    const {signal} = job;
    const revision = crypto.randomUUID();
    // Serialize only the revision checks and writes across player tabs.
    const update = fn => navigator.locks.request(storage, {signal}, async () => {
      const exists = await caches.match(key);
      signal.throwIfAborted();
      if (!current() || !exists) throw Error("Build unavailable");
      fn(read());
    });
    try {
      if (!description) {
        await update(() => {
          localStorage.removeItem(storage);
          display({});
        });
        return;
      }
      if (!navigator.onLine) {
        message.textContent = "Reconnect to generate an icon.";
        return;
      }
      message.textContent = "Generating… You can close this dialog.";
      await update(({png}) => localStorage.setItem(storage, JSON.stringify({png, revision})));
      const {generateAppIcon} = await import("./app-icon-generation.mjs");
      const {png} = await generateAppIcon(description, {signal});
      const data = "data:image/png;base64," + new Uint8Array(await png.arrayBuffer()).toBase64();
      await update(previous => {
        if (previous.revision !== revision) return;
        const icon = {revision, png:data};
        localStorage.setItem(storage, JSON.stringify(icon));
        display(icon);
        message.textContent = "Icon saved. Reload before adding to your Home Screen.";
      });
    } catch {
      if (!signal.aborted) message.textContent = "Could not change the icon. Check offline storage and your connection.";
    }
  }
  form.onsubmit = event => {
    event.preventDefault();
    const description = form.elements.description.value.trim();
    if (description) void change(description);
  };
  reset.onclick = () => change(null);
}

"use strict";

// One document owns one app link. Keep its identity fixed across awaits,
// including when another launch is still waiting for the network.
const address = new URL(location.href);
const {searchParams:params, hash} = address;
const showInstallGuide = params.get("install") === "1";
const name = params.get("app");
const id = params.get("build");
const inputPath = params.get("input");
const status = document.querySelector("#status");
const retry = document.querySelector("#retry");
const cancel = document.querySelector("#cancel");
const file = document.querySelector("#file");
const control = document.querySelector("#install");
const footer = document.querySelector("#app-name");
const offline = document.querySelector("#offline");
const bundle = /^#bundle[.=]/.test(hash);
const pasteLink = hash.startsWith("#p=") || hash.startsWith("#bundle=");
const localSource = bundle || pasteLink || hash.startsWith("#src.");
const runtime = params.get("runtime");
const prebuilt = runtime !== null || hash.startsWith("#wasm=");
let key;
const payload = () => import("./payload.mjs");

const setup = document.querySelector("main");
const opening = document.querySelector("#opening");
let retired = false, compiling, camera, locationDevice;
const current = () => !retired && location.href === address.href;

function followLink() {
  if (current()) return;
  // Fragment navigation normally keeps this document. WebKit takes the
  // first manifest, so start a new document at the current history entry.
  // Retire the old app immediately, even on a slow or offline navigation.
  retired = true;
  camera?.close();
  locationDevice?.close();
  compiling?.terminate();
  document.querySelector('link[rel="manifest"]')?.remove();
  document.body.replaceChildren(opening);
  opening.hidden = false;
  location.reload();
}
window.addEventListener("hashchange", followLink);
window.addEventListener("pageshow", followLink); // Back can restore a retired document.

function showSetup(loading = false) {
  setup.toggleAttribute("data-loading", loading);
  opening.hidden = true;
  setup.hidden = false;
}

function fail(error) {
  if (!current()) return;
  showSetup();
  status.textContent = error.message || String(error);
  if (retry.onclick) retry.hidden = false;
}

// The embedding page supplies a private return path for keyboard requests.
const embedded = parent !== window && params.get("embed") === "1";
let keys;
if (embedded) window.addEventListener("message", event => {
  if (event.source === parent && event.data === "embed-keys")
    keys = event.ports[0];
});

// Delegate only imported APIs. The browser handles permission requests
// when the app uses them. Embedded players get no device access through this path.
async function deviceAccess(bytes) {
  if (parent !== window) return {allow:""};
  const module = await WebAssembly.compile(bytes);
  const imports = WebAssembly.Module.imports(module);
  const uses = name => imports.some(i => i.module === "env" && i.kind === "function" && i.name === name);
  let allow = "";
  if (uses("x2c_motion_start")) allow += "; accelerometer *; gyroscope *; magnetometer *";
  return {allow, video:uses("x2c_camera_start"), location:uses("x2c_location_start")};
}

// Keep the stream, authorization and stop control in the top-level player.
// Only a top-level player with camera imports creates a port.
function playerCamera(frame) {
  const {port1:port, port2:guest} = new MessageChannel();
  const stop = document.querySelector("#camera-stop");
  const visible = () => current() && frame.isConnected && frame.style.visibility === "visible" && !document.hidden;
  let active, poll, revoked = false, ready = false;

  function end(status = -3) {
    if (!active) return;
    const {session, release} = active;
    active = undefined;
    cancelAnimationFrame(poll);
    release?.();
    stop.hidden = true;
    port.postMessage({session, status});
  }
  async function capture(request) {
    // Optional camera code must never hold up app launch.
    let source;
    try {
      source = await import("./camera.mjs");
    } catch {
      if (active === request) end(-1);
      return;
    }
    if (request !== active) return;
    if (!visible()) return end(-2);
    const {session, rear} = request;
    const camera = source.openCameraSource();
    request.release = camera.close;
    const started = camera.start(rear);
    if (started < 0) return end(started);
    stop.hidden = false;
    let previous = started;
    function present() {
      if (!visible()) return end();
      const status = camera.status();
      if (status < 0) return end(status);
      const facing = camera.facing();
      if (status !== previous) {
        port.postMessage({session, status, facing});
        previous = status;
      }
      if (status === 2 && request.read) {
        const {maxWidth, maxHeight} = request.read;
        const result = camera.read(maxWidth, maxHeight, (width, height) => pixels => {
          // Transfer only this frame. The guest never owns a track or a device ID.
          request.read = null;
          port.postMessage({session, status, facing, width, height, pixels}, [pixels.buffer]);
        });
        if (result < 0) return end(result);
      }
      poll = requestAnimationFrame(present);
    }
    present();
  }
  port.onmessage = ({data}) => {
    const {session, action, rear, maxWidth, maxHeight} = data ?? {};
    if (!Number.isSafeInteger(session)) return;
    if (action === "start") {
      end();
      if (revoked || document.hidden || (ready && !visible()) || (rear !== 0 && rear !== 1))
        return port.postMessage({session, status:-2});
      active = {session, rear};
      // A guest may request capture before its first ready message.
      if (ready) capture(active);
    } else if (active?.session === session) {
      if (action === "stop") end(0);
      if (action === "read" && [maxWidth, maxHeight].every(n => Number.isInteger(n) && n > 0 && n <= 640))
        active.read = {maxWidth, maxHeight};
    }
  };
  const abort = new AbortController();
  const options = {signal:abort.signal};
  // Revoke before notifying the guest so an immediate retry cannot reopen capture.
  stop.addEventListener("click", () => {
    revoked = true;
    end(-2);
  }, options);
  control.addEventListener("click", () => end(), options);
  document.addEventListener("visibilitychange", () => { if (document.hidden) end(); }, options);
  window.addEventListener("pagehide", () => end(), options);
  return {guest, show() {
    if (ready) return;
    ready = true;
    if (active) capture(active);
  }, close() {
    end();
    abort.abort();
    port.close();
  }};
}

// WebKit denies geolocation to a document with an opaque origin before
// asking the user. Use the same private port and lifetime as the camera.
function playerLocation(frame) {
  const {port1:port, port2:guest} = new MessageChannel();
  const visible = () => current() && frame.isConnected && frame.style.visibility === "visible" && !document.hidden;
  let active, ready = false;

  function end(status) {
    if (!active) return;
    const {session, release} = active;
    active = undefined;
    release?.();
    if (status !== undefined) port.postMessage({session, status});
  }
  async function locate(request) {
    let source;
    try {
      source = await import("./sensors.mjs");
    } catch {
      if (active === request) end(-1);
      return;
    }
    if (request !== active) return;
    if (!visible()) return end(-3);
    const {session, watch} = request;
    const release = source.watchLocation(watch, (status, values) => {
      if (request !== active) return;
      if (!visible()) return end(-3);
      port.postMessage({session, status, values});
      if (status < 0 || !watch) end();
    });
    if (request === active) request.release = release;
    else release();
  }
  port.onmessage = ({data}) => {
    const {session, action, watch} = data ?? {};
    if (!Number.isSafeInteger(session) || session < 1) return;
    if (action === "start") {
      if (watch !== 0 && watch !== 1) return port.postMessage({session, status:-4});
      if (document.hidden || (ready && !visible())) return port.postMessage({session, status:-3});
      end();
      active = {session, watch};
      if (ready) locate(active);
    } else if (action === "stop" && active?.session === session) end();
  };
  const abort = new AbortController();
  const options = {signal:abort.signal};
  const interrupt = () => end(-3);
  control.addEventListener("click", interrupt, options);
  document.addEventListener("visibilitychange", () => { if (document.hidden) interrupt(); }, options);
  window.addEventListener("pagehide", interrupt, options);
  return {guest, show() {
    if (ready) return;
    ready = true;
    if (active) locate(active);
  }, close() {
    interrupt();
    abort.abort();
    port.close();
  }};
}

// Do not give a shared program the site's origin or access to stored builds.
async function run(bytes, saved = false) {
  if (!current()) return;
  const {buildDigest, savePlayerBuild} = await payload();
  if (id && await buildDigest(bytes) !== id) throw Error("This build differs from the running app. Open Share in the IDE for a new link.");
  const {asm, offset} = await (await fetch("./bindings.json")).json();
  const host = await (await fetch("./host.mjs")).text();
  if (!current()) return;
  const access = await deviceAccess(bytes);
  if (!current()) return;
  const frame = document.createElement("iframe");
  frame.title = document.title;
  frame.style.visibility = "hidden";
  frame.sandbox = "allow-scripts";
  frame.allow = "microphone *; clipboard-write *; clipboard-read 'none'";
  frame.allow += access.allow;
  frame.srcdoc = `<!doctype html><style>body{margin:0;overflow:hidden}
    canvas{display:block;width:100vw;height:100dvh;touch-action:none;outline:none}</style>
    <canvas tabindex="0" id="canvas"></canvas><script type="module">
    ${host.replaceAll(/<\/script/gi, "<\\/script")}
    // Safari can leave focus on the body after pointerdown. Copy requires
    // the canvas to have focus when the app handles the completed tap.
    const surface = document.querySelector("#canvas");
    const focusCanvas = () => {
      if (document.activeElement === document.body) surface.focus({preventScroll:true});
    };
    surface.addEventListener("pointerup", focusCanvas, {capture:true});
    surface.addEventListener("touchend", focusCanvas, {capture:true, passive:true});
    window.onmessage = async ({data, source}) => {
      if (source !== parent) return;
      let ownFooter = false;
      const report = ({ready, error, code, embedKey}) =>
        parent.postMessage({ready, error, code, embedKey, ownFooter}, "*");
      try {
        const module = await WebAssembly.compile(data.bytes);
        ownFooter = WebAssembly.Module.exports(module).some(e => e.name === "x2c_embed_keys" && e.kind === "global");
        await window.launch({...data, module}, report);
      }
      catch (e) { report({error:String(e)}); }
    };</script>`;
  // Use the same reserved footer corner as Expand in the IDE. The host
  // supplies a separate strip for apps without a CUI footer of their own.
  const actions = parent === window && (hash !== "#file" || control.hasAttribute("data-install"));
  camera?.close();
  locationDevice?.close();
  const launchCamera = access.video ? playerCamera(frame) : null;
  const launchLocation = access.location ? playerLocation(frame) : null;
  camera = launchCamera;
  locationDevice = launchLocation;
  function closeDevices() {
    launchCamera?.close();
    launchLocation?.close();
  }
  frame.onload = () => {
    if (!current() || launchCamera !== camera || launchLocation !== locationDevice) return;
    // A guest navigation must never transfer the port to another document.
    frame.onload = closeDevices;
    const cameraPort = launchCamera?.guest ?? null;
    const locationPort = launchLocation?.guest ?? null;
    frame.contentWindow.postMessage({
      bytes, offset, asm:Uint8Array.fromBase64(asm), interruptible:true, embedded:embedded || actions,
      cameraPort, locationPort
    }, "*", [cameraPort, locationPort].filter(Boolean));
  };
  window.onmessage = ({source, data}) => {
    if (!current() || source !== frame.contentWindow) return;
    if (data.embedKey === "focus" || data.embedKey === "restore") {
      if (actions && data.embedKey === "focus") control.focus({preventScroll:true});
      else keys?.postMessage(data.embedKey);
    } else if (data.ready) {
      setup.hidden = true;
      opening.hidden = true;
      frame.style.visibility = "visible";
      launchCamera?.show();
      launchLocation?.show();
      if (actions) {
        footer.hidden = data.ownFooter;
        control.hidden = false;
        if (showInstallGuide && control.hasAttribute("data-install")) control.click();
      }
      offline.saveBuild = saved ? null : () => savePlayerBuild(key, bytes);
      offline.dispatchEvent(new Event("build-ready"));
    } else if (data.error || data.code !== undefined) {
      footer.hidden = control.hidden = true;
      closeDevices();
      frame.remove();
      fail(Error(data.error || "Exit " + data.code));
    }
  };
  document.body.append(frame);
}

async function worker(path, data) {
  const w = compiling = new Worker(new URL(path, compiler), {type:"module"});
  try {
    return await new Promise((resolve, reject) => {
      cancel.hidden = false;
      cancel.onclick = () => reject(Error("Build cancelled."));
      w.onerror = e => reject(Error(e.message || "Could not start the build worker."));
      w.onmessageerror = () => reject(Error("Could not read the build worker's reply."));
      w.onmessage = ({data}) => {
        if (data.ready) status.textContent = "Translating project…";
        else if (data.stage) status.textContent = data.stage;
        else if (data.error) reject(Error(data.error));
        else resolve(data);
      };
      w.postMessage(data);
    });
  } finally {
    w.terminate();
    compiling = cancel.onclick = null;
    cancel.hidden = true;
  }
}

async function linkedSource() {
  const {readSourceBundle, unpack} = await payload();
  if (localSource) {
    const app = await readSourceBundle(name, hash);
    if (inputPath) app.input = inputPath;
    return app;
  }
  const encoded = hash.slice(1);
  const response = await fetch(new URL("app/" + name + ".json", ide));
  if (!response.ok) throw Error("The catalog source is unavailable.");
  const base = await response.json();
  if (!hash) return base;
  const [start, end, edit] = JSON.parse(await unpack(encoded));
  return {input:base.input, source:base.source.slice(0, start) + edit + base.source.slice(end)};
}

async function rebuild() {
  status.textContent = pasteLink ? "Loading source…" : "Preparing this app on your device…";
  const {input, source, files} = await linkedSource().catch(error => {
    if (pasteLink) throw Error("Could not open the shared source. Check the link and your connection.");
    throw error;
  });
  if (!current()) return;
  status.textContent = "Starting translator…";
  const app = await worker("player-translate.mjs", {
    input, source, files, host:new URL("project.mjs", compiler).href, ui:true, packaged:true
  });
  if (!current()) return;
  status.textContent = "Loading and preparing C compiler…";
  const result = await worker("execute.mjs", {
    name:app.name, c:app.c, h:app.h, files:app.files, sources:app.sources, checks:app.checks,
    ui:true, interactive:true
  });
  status.textContent = "Starting the app…";
  await run(result.binary);
}

async function openPrebuilt() {
  status.textContent = "Downloading the app…";
  const {readBuildPaste} = await payload();
  await run(await readBuildPaste(hash.slice("#wasm=".length)));
}

// Exact links name a build. A source link can use the current tools, and a
// bare name opens the current catalog build.
function validLink() {
  if (!/^[a-z0-9_-]{1,32}$/.test(name || "")) return false;
  if (prebuilt) return /^[\w-]{43}$/.test(id || "") && /^[\w-]{43}$/.test(runtime || "") &&
    /^#wasm=[A-Za-z0-9_-]{8}(?:\.[A-Za-z0-9_-]{8})?$/.test(hash) && inputPath === null && !params.has("embed");
  const validInput = inputPath === null ||
    (localSource && !bundle && id !== null && inputPath.endsWith("/" + name + ".x") &&
      /^(?:examples|packages\/x2cui\/examples)\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+\.x$/.test(inputPath));
  return (id === null || /^[\w-]{43}$/.test(id)) &&
    (pasteLink ? /^#(?:p|bundle)=[A-Za-z0-9_-]{8}$/.test(hash)
      : id !== null || !hash || localSource) &&
    validInput;
}

async function savedName() {
  if (prebuilt) return (await payload()).prebuiltName(runtime, id);
  if (id) return id;
  if (!localSource) return "app-" + name;
  // A source-only link can be rebuilt when its host and bindings change.
  const source = JSON.stringify([playerRuntime, name, hash]);
  return "src-" + await (await payload()).buildDigest(new TextEncoder().encode(source));
}

async function openBuild() {
  if (!validLink()) {
    showSetup();
    status.textContent = prebuilt ? "This build link is invalid. Copy it again from Share build in the IDE."
      : "This link is missing a valid app or build ID. Run the app in the IDE and open a new Install link. Add it to your Home Screen again.";
    control.hidden = true;
    return;
  }
  if (prebuilt && runtime !== playerRuntime) {
    showSetup();
    status.textContent = "This build needs a different player runtime. Reopen this link after updating the player.";
    control.hidden = true;
    offline.dataset.runtimeMismatch = "";
    offline.dispatchEvent(new Event("runtime-mismatch"));
    return;
  }
  const title = !prebuilt && !localSource && hash ? name + " " + id.slice(0, 4) : name;
  document.title = title;
  footer.textContent = title;
  document.querySelector("h1").textContent = name;
  if (id) document.querySelector("#identity").textContent = "Build " + id.slice(0, 8);
  document.querySelector('meta[name="apple-mobile-web-app-title"]').content = title;
  if (showInstallGuide) {
    params.delete("install");
    history.replaceState(null, "", address);
  }
  // WebKit keeps the first manifest. Include the exact build and any edit.
  const icon = document.querySelector('link[rel="apple-touch-icon"]').href;
  const manifest = {name:title, short_name:title, display:"standalone", start_url:address.href,
    scope:new URL("./", address).href, background_color:"#17181c", theme_color:"#17181c",
    icons:[{src:icon, sizes:"180x180", type:"image/png"}]};
  const link = document.createElement("link");
  link.rel = "manifest";
  link.href = "data:application/manifest+json," + encodeURIComponent(JSON.stringify(manifest));
  const iconId = id || (!localSource && "app-" + name);
  const customize = parent === window && hash !== "#file";
  if (customize && iconId) appIcons(iconId, manifest, link);
  document.head.append(link);
  if (!WebAssembly.Suspending) throw Error("This app requires WebAssembly JSPI. Update Safari and iOS.");
  const homeScreen = navigator.standalone || matchMedia("(display-mode: standalone)").matches;
  const {appleMobile, buildCacheKey, linkURL, showLinkDialog} = await payload();
  if (!current()) return;
  const install = appleMobile() && !homeScreen;
  if (parent === window) {
    control.title = install ? "Install" : "Share";
    control.setAttribute("aria-label", control.title);
    control.toggleAttribute("data-touch", navigator.maxTouchPoints > 0);
    control.toggleAttribute("data-install", install);
    const dialog = document.querySelector("#app-link-dialog");
    dialog.querySelector("#running").textContent = name;
    dialog.querySelector("#app-install-steps").hidden = !install;
    control.onclick = () => current() && showLinkDialog(dialog, install ? "Add to Home Screen" : "Share",
      hash === "#file" && install ? undefined : () => ({url:() => address.href}));
  }
  // Keep the editor link available in the running app's dialog and on a
  // failed build. A cached launch never needs to fetch the source first.
  if (localSource) {
    for (const edit of document.querySelectorAll("[data-edit]")) {
      edit.href = linkURL(ide, name, {editor:true, hash});
      edit.hidden = false;
    }
  }
  const build = await savedName();
  if (!current()) return;
  key = buildCacheKey(build, address.href);
  if (customize && !iconId) appIcons(build, manifest, link);
  if (hash !== "#file") retry.onclick = () => launch().catch(fail);
  return launch();
}

async function launch() {
  if (!current()) return;
  retry.hidden = true;
  setup.hidden = true;
  opening.hidden = false;
  const saved = await window.caches?.match(key).catch(() => null);
  if (!current()) return;
  // A bare name follows the catalog. Use its saved build only when offline.
  if (saved && (id || localSource || !navigator.onLine)) return run(await saved.arrayBuffer(), true);
  if (prebuilt) {
    showSetup(true);
    return openPrebuilt();
  }
  if (!hash) {
    const response = await fetch(new URL("app/" + name + ".wasm.gz", ide))
      .catch(error => { if (!saved) throw error; });
    if (!response?.ok) {
      if (saved) return run(await saved.arrayBuffer(), true);
      throw Error("The original build is unavailable.");
    }
    const binary = await new Response(response.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
    // Bare catalog links follow the published app. A repeat launch of the
    // same version requires neither another cache write nor a save notice.
    if (saved) {
      const {buildDigest} = await payload();
      if (await buildDigest(await saved.arrayBuffer()) === await buildDigest(binary))
        return run(binary, true);
    }
    return run(binary);
  }
  showSetup(hash !== "#file");
  if (hash === "#file") {
    if (control.hasAttribute("data-install")) control.hidden = false;
    file.hidden = false;
    status.textContent = "Select the build from Files after opening the Home Screen icon.";
    return;
  }
  document.querySelector("#identity").hidden = true;
  return rebuild();
}

file.querySelector("input").onchange = async event => {
  const chosen = event.target.files[0];
  if (chosen) chosen.arrayBuffer().then(run).catch(fail);
};
openBuild().catch(fail);
