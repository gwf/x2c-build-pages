// A link carries UTF-8 source as gzip in unpadded base64url. The IDE and
// the player share this encoding. The limit is the editor's text capacity.
const limit = 65535;
const hostedTextLimit = 990000;
const buildWasmLimit = 16 * 1024 * 1024;
const pastefy = "https://pastefy.app";
const pasteId = /^[A-Za-z0-9_-]{8}$/;

export function pasteReference(hash) {
  return hash.startsWith("#p=") && pasteId.test(hash.slice(3)) ? hash.slice(3) : null;
}

async function putPaste(title, content, signal) {
  const response = await fetch(pastefy + "/api/v2/paste", {
    method:"POST", credentials:"omit", headers:{"Content-Type":"application/json"},
    body:JSON.stringify({title, content, type:"PASTE", visibility:"UNLISTED"}),
    signal:AbortSignal.any([signal, AbortSignal.timeout(12000)])
  });
  if (!response.ok) throw Error("Pastefy returned HTTP " + response.status + ".");
  const result = await response.json();
  const id = result?.paste?.id;
  if (result?.success === false || typeof id !== "string" || !pasteId.test(id))
    throw Error("Pastefy returned an invalid link.");
  return id;
}

async function getPasteText(id, maxBytes, tooLarge) {
  if (typeof id !== "string" || !pasteId.test(id)) throw Error("This Pastefy link is invalid.");
  const response = await fetch(pastefy + "/" + id + "/raw", {
    credentials:"omit", signal:AbortSignal.timeout(12000)
  });
  if (!response.ok) throw Error("Pastefy returned HTTP " + response.status + ".");
  const bytes = await readBounded(response.body, maxBytes);
  if (!bytes) throw Error(tooLarge);
  return new TextDecoder("utf-8", {fatal:true}).decode(bytes);
}

async function readBounded(stream, maxBytes) {
  const reader = stream.getReader();
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) break;
      size += value.length;
      if (size > maxBytes) {
        await reader.cancel();
        return null;
      }
      parts.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

export async function getPaste(id) {
  const source = await getPasteText(id, limit, "This source is too large for the IDE.");
  if (source.includes("\0")) throw Error("This link does not contain valid source text.");
  return source;
}

export async function pack(text) {
  const stream = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(stream).arrayBuffer())
    .toBase64({alphabet:"base64url", omitPadding:true});
}

export async function unpack(encoded, maxBytes = limit) {
  const long = "This link is too long. Create a new link in the IDE.";
  // Text that does not compress still fits, with room for the gzip framing.
  if (encoded.length > 88000) throw Error(long);
  const packed = Uint8Array.fromBase64(encoded, {alphabet:"base64url"});
  const stream = new Blob([packed]).stream().pipeThrough(new DecompressionStream("gzip"));
  const bytes = await readBounded(stream, maxBytes);
  if (!bytes) throw Error(long);
  return new TextDecoder("utf-8", {fatal:true}).decode(bytes);
}

// Reuse a reference only for the exact source read or uploaded in this page.
const pastes = new Map();
const pasteKey = (name, source) => name + "\0" + source;
function rememberPaste(key, id) {
  pastes.delete(key);
  if (pastes.size >= 16) pastes.delete(pastes.keys().next().value);
  pastes.set(key, id);
}

export async function readSource(name, hash) {
  if (hash.startsWith("#src.")) return unpack(hash.slice(5));
  const id = pasteReference(hash);
  const source = await getPaste(id);
  rememberPaste(pasteKey(name, source), id);
  return source;
}

// Keep the original workspace paths so the compiler resolves includes in
// the same way on the receiving device. The IDE imports into a fresh folder.
const bundleFormat = "x2c-source-1";
const invalidBundle = "This link does not contain a valid x2c project.";
const bundleTooLarge = "The project exceeds the source link size limit. Share a build instead.";
const utf8 = new TextEncoder();

function validateBundle(bundle) {
  const {format, input, files} = bundle ?? {};
  if (format !== bundleFormat || typeof input !== "string" ||
      !files || typeof files !== "object" || Array.isArray(files) ||
      !Object.hasOwn(files, input) || Object.keys(files).length > 1024) throw Error(invalidBundle);
  let total = 0;
  for (const [path, text] of Object.entries(files)) {
    if (!path.startsWith("local/") || !path.endsWith(".x") ||
        /[\\:\x00-\x1f\x7f-\x9f]/.test(path) || utf8.encode(path.slice(6)).length > 512 ||
        path.split("/").some(part => !part || part === "." || part === "..") ||
        typeof text !== "string" || text.includes("\0")) throw Error(invalidBundle);
    // A file cannot also be a directory containing a second file.
    for (let i = path.indexOf("/", 6); i >= 0; i = path.indexOf("/", i + 1))
      if (Object.hasOwn(files, path.slice(0, i))) throw Error(invalidBundle);
    const size = utf8.encode(text).length;
    if (size > limit) throw Error(invalidBundle);
    total += size;
    if (total > hostedTextLimit) throw Error(bundleTooLarge);
  }
  return {input, source:files[input], files};
}

export async function readSourceBundle(name, hash) {
  let json;
  if (hash.startsWith("#bundle.")) json = await unpack(hash.slice(8), hostedTextLimit);
  else if (hash.startsWith("#bundle=")) json = await getPasteText(hash.slice(8), hostedTextLimit, bundleTooLarge);
  else return {input:"local/" + name + ".x", source:await readSource(name, hash)};
  return validateBundle(JSON.parse(json));
}

// A running program can retain the whole workspace for compilation. Only
// the compiler's dependency list determines which files leave the device.
export async function sourceBundleTransfer(name, program) {
  const {input, dependencies, files} = program;
  const rebuild = "Run the app again to identify the files needed to share its source.";
  if (!Array.isArray(dependencies) || !files || files[input] !== program.source) throw Error(rebuild);
  const paths = [...new Set([input, ...dependencies])];
  if (paths.some(path => typeof path !== "string" || !Object.hasOwn(files, path))) throw Error(rebuild);
  const bundle = {format:bundleFormat, input, files:Object.fromEntries(paths.map(path => [path, files[path]]))};
  validateBundle(bundle);
  const json = JSON.stringify(bundle);
  if (utf8.encode(json).length > hostedTextLimit) throw Error(bundleTooLarge);
  const packed = await pack(json);
  let hash = packed.length <= 1200 ? "#bundle." + packed : null;
  return {
    get hash() { return hash; },
    count:paths.length,
    async upload(signal) {
      hash = "#bundle=" + await putPaste(name + ".x2c.json", json, signal);
    }
  };
}

export function appleMobile() {
  return /iPhone|iPad|iPod/.test(navigator.userAgent) ||
    (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
}

export const sourceName = input => input.split("/").pop().slice(0, -2).toLowerCase();
export const validName = name => /^[a-z0-9_-]{1,32}$/.test(name ?? "");
export const buildDigest = async bytes => new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))
  .toBase64({alphabet:"base64url", omitPadding:true});

export function prebuiltName(runtime, id) {
  return "prebuilt-" + runtime + "-" + id;
}

export function buildCacheKey(build, player) {
  return new URL("./saved/" + build, player);
}

export async function savePlayerBuild(key, bytes) {
  const cache = await caches.open("ide-builds");
  await cache.put(key, new Response(bytes));
}

export function linkURL(ide, name, {editor = false, build, hash = "", input} = {}) {
  const url = new URL(editor ? "./" : "../app/", ide);
  url.searchParams.set(editor ? "name" : "app", name);
  if (build) url.searchParams.set("build", build);
  if (input && (hash.startsWith("#p=") || hash.startsWith("#src."))) url.searchParams.set("input", input);
  url.hash = hash;
  return url.href;
}

// A catalog build can use the published source or a compact replacement.
// Hosted links always carry the complete source.
export async function sourceTransfer(name, source, original) {
  let fragment = "";
  if (source !== original) {
    let payload = source;
    if (original !== undefined) {
      let start = 0, end = original.length, tail = source.length;
      while (start < end && original[start] === source[start]) start++;
      while (end > start && tail > start && original[end - 1] === source[tail - 1]) {
        end--;
        tail--;
      }
      payload = JSON.stringify([start, end, source.slice(start, tail)]);
    }
    fragment = (original === undefined ? "#src." : "#") + await pack(payload);
  }
  const inlineLimit = 1200 + (original === undefined ? "#src.".length : 1);
  const key = pasteKey(name, source);
  let hosted = pastes.get(key);
  return {
    get hash() {
      if (fragment.length <= inlineLimit && (!fragment || original !== undefined)) return fragment;
      hosted ??= pastes.get(key);
      if (hosted) return "#p=" + hosted;
      return fragment.length <= inlineLimit ? fragment : null;
    },
    async upload(signal) {
      if (new TextEncoder().encode(source).length > limit) throw Error("This source is too large for the IDE.");
      hosted = await putPaste(name + ".x", source, signal);
      rememberPaste(key, hosted);
    }
  };
}

// A second Pastefy ID fits in the same QR link. Split only on a base64
// quartet boundary so the two responses form one gzip stream.
const buildPastes = new WeakMap();
const buildParts = 2;

export async function buildTransfer(name, bytes, runtime, ide) {
  const link = new URL(linkURL(ide, name, {build:await buildDigest(bytes)}));
  link.searchParams.set("runtime", runtime);
  return {
    url() {
      const id = buildPastes.get(bytes);
      if (id) {
        link.hash = "wasm=" + id;
        return link.href;
      }
      return null;
    },
    transfer:{async upload(signal) {
      if (bytes.byteLength > buildWasmLimit) throw Error("This Wasm build is too large to share.");
      const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
      const gzip = await readBounded(stream, buildParts * hostedTextLimit / 4 * 3);
      if (!gzip) throw Error("This compressed build is too large to share.");
      const encoded = gzip.toBase64();
      const ids = [];
      for (let start = 0; start < encoded.length; start += hostedTextLimit) {
        const part = encoded.slice(start, start + hostedTextLimit);
        ids.push(await putPaste(name + ".wasm.gz.b64", part, signal));
      }
      buildPastes.set(bytes, ids.join("."));
    }},
    uploadError:error => error.message
  };
}

export async function readBuildPaste(reference) {
  const ids = reference.split(".");
  if (ids.length > buildParts || !ids.every(id => pasteId.test(id)))
    throw Error("This shared build link is invalid.");
  let text = "";
  try {
    for (const id of ids)
      text += await getPasteText(id, hostedTextLimit, "This shared build exceeds the download limit.");
  } catch (error) {
    if (error.message.startsWith("Pastefy returned HTTP"))
      throw Error("Couldn’t download the shared build. " + error.message);
    throw error;
  }
  let bytes;
  try {
    const gzip = Uint8Array.fromBase64(text, {lastChunkHandling:"strict"});
    const stream = new Blob([gzip]).stream().pipeThrough(new DecompressionStream("gzip"));
    bytes = await readBounded(stream, buildWasmLimit);
  } catch {
    throw Error("The shared build isn’t valid base64-encoded gzip.");
  }
  if (!bytes) throw Error("This shared Wasm build exceeds the size limit.");
  if (bytes.length < 8 || new DataView(bytes.buffer).getBigUint64(0) !== 0x0061736d01000000n)
    throw Error("The shared build isn’t a Wasm module.");
  return bytes;
}

function canScanHere() {
  return location.protocol === "https:" &&
    !/^(localhost|.*\.localhost|127(?:\.\d+){3}|\[::1\])$/.test(location.hostname) &&
    !matchMedia("(pointer:coarse)").matches;
}

export async function showLinkDialog(dialog, title, prepare) {
  if (dialog.open) return;
  const session = new AbortController();
  const status = dialog.querySelector("[data-link-status]");
  const field = dialog.querySelector("[data-link-field]");
  const consent = dialog.querySelector("[data-link-consent]");
  const confirm = consent?.querySelector("button");
  const copy = dialog.querySelector("[data-link-copy]");
  const share = dialog.querySelector("[data-link-share]");
  const open = dialog.querySelector("[data-link-open]");
  const qr = dialog.querySelector("[data-link-qr]");
  const image = qr.querySelector("div");
  let copied;
  dialog.onclose = () => {
    session.abort();
    clearTimeout(copied);
  };
  dialog.querySelector("h2").textContent = title;
  if (consent) consent.hidden = true;
  copy.hidden = field.hidden = qr.hidden = true;
  qr.open = false;
  copy.textContent = "Copy link";
  copy.removeAttribute("data-copied");
  if (open) open.hidden = true;
  if (share) share.hidden = true;
  image.replaceChildren();
  status.textContent = prepare ? "Preparing link…" : "";
  dialog.showModal();
  if (!prepare) return;

  async function ready(link) {
    if (session.signal.aborted) return;
    const url = link.url();
    if (consent) consent.hidden = true;
    status.textContent = "";
    if (open && link.install) {
      open.hidden = false;
      open.onclick = async () => {
        const player = window.open("", "_blank");
        if (!player) {
          status.textContent = "Allow Safari to open a new tab, then try again.";
          return false;
        }
        try {
          await link.install(player, url);
          if (!session.signal.aborted) dialog.close();
          return true;
        } catch {
          player.close();
          if (!session.signal.aborted) status.textContent = "Couldn’t open the app. Try again.";
          return false;
        }
      };
    }
    if (await link.handoff?.(url)) {
      if (!session.signal.aborted) dialog.close();
      return;
    }
    if (session.signal.aborted) return;
    copy.hidden = false;
    field.value = url;
    copy.onclick = async () => {
      try {
        await navigator.clipboard.writeText(url);
        if (session.signal.aborted) return;
        field.hidden = true;
        status.textContent = "";
        copy.textContent = "Link copied";
        copy.setAttribute("data-copied", "");
        clearTimeout(copied);
        copied = setTimeout(() => {
          copy.textContent = "Copy link";
          copy.removeAttribute("data-copied");
        }, 1800);
      } catch {
        if (session.signal.aborted) return;
        field.hidden = false;
        field.focus();
        field.select();
        status.textContent = "Copy the selected link.";
      }
    };
    const data = {url};
    if (share && navigator.share && (!navigator.canShare || navigator.canShare(data))) {
      share.hidden = false;
      share.onclick = async () => {
        try {
          await navigator.share(data);
        } catch (error) {
          if (!session.signal.aborted && error.name !== "AbortError")
            status.textContent = "Couldn’t share the link. You can still copy it.";
        }
      };
    }
    if (!canScanHere()) return;
    try {
      const {default:qrcode} = await import("./qrcode.mjs");
      if (session.signal.aborted) return;
      const code = qrcode(0, "M");
      code.addData(url);
      code.make();
      // Keep a four-module quiet zone and use whole CSS pixels per module.
      const cellSize = Math.max(1, Math.floor(450 / (code.getModuleCount() + 8)));
      image.innerHTML = code.createSvgTag({cellSize, alt:"Scan to open"});
      qr.hidden = false;
    } catch {
      // Copy remains available if the address cannot be rendered as a QR.
    }
  }

  try {
    const link = await prepare();
    if (session.signal.aborted) return;
    if (link.error) {
      status.textContent = link.error;
      return;
    }
    const url = link.url();
    if (url) return ready(link);
    const create = async (event) => {
      if (event?.isTrusted) link.reserve?.();
      consent.hidden = true;
      confirm.disabled = true;
      status.textContent = "Creating link…";
      try {
        if (!navigator.onLine) throw Error("Offline");
        await link.transfer.upload(session.signal);
        await ready(link);
        if (!session.signal.aborted) copy.focus();
      } catch (error) {
        link.cancel?.();
        if (session.signal.aborted) return;
        status.textContent = navigator.onLine
          ? link.uploadError?.(error) || "Couldn’t create the link."
          : "Reconnect, then retry.";
        consent.hidden = false;
        confirm.textContent = "Retry";
        confirm.disabled = false;
        confirm.focus();
      }
    };
    confirm.onclick = create;
    status.textContent = "";
    consent.hidden = false;
    confirm.disabled = false;
    confirm.textContent = link.uploadLabel ?? "Create link";
    confirm.focus();
  } catch {
    if (!session.signal.aborted) status.textContent = "Couldn’t prepare the link. Close and try again.";
  }
}
