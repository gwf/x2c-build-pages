// The IDE owns the active draft. This adapter keeps the browser objects
// that cannot cross into Wasm memory and the local copies of named apps.
import {sizeButton} from "./expand.mjs";
import {frameWait} from "./frame-wait.mjs";
import {appleMobile, sourceTransfer, sourceName} from "./payload.mjs";

import {exportZip, importZip} from "./archive.mjs";

// Compare the live draft with storage before an agent writes a local file.
// Preserve one recovery point per tab across tool sessions and reloads.
const recoveryPrefix = "x2c:ide:before-agent:";
function hasRecovery() {
  try { return Object.keys(sessionStorage).some(key=>key.startsWith(recoveryPrefix)); }
  catch { return false; }
}
function recovery(input) {
  return sessionStorage.getItem(recoveryPrefix + input);
}
function backup(input, source) {
  try {
    if (!this.store.items?.some(([path, body]) => "local/" + path === input && body === source)) return false;
    if (recovery(input) === null) sessionStorage.setItem(recoveryPrefix + input, source);
    return true;
  } catch { return false; }
}

// One atomic record per program. Never persist the compiled JS module or
// overwrite the last successful build with an untested replacement.
async function localBuild(input, value) {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("x2c-ide", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("builds");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction("builds", value ? "readwrite" : "readonly");
      const store = transaction.objectStore("builds");
      const request = value ? store.put(value, input) : store.get(input);
      transaction.oncomplete = () => resolve(request.result);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

// These three small assets come from the exact SDK build that supplied
// the starter. The editor can show its C and header without loading LLVM.
const counter = "packages/x2cui/examples/counter.x";
async function starter(source, {counterSource, counterWasm, counterBindings, counterCode}) {
  async function verify(bytes, expected) {
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (digest.toHex() !== expected) throw Error("Starter version mismatch");
    return bytes;
  }
  async function load(path, expected) {
    const response = await fetch(new URL(path, import.meta.url), {signal:AbortSignal.timeout(15000)});
    if (!response.ok) throw Error("Cannot load " + path);
    const stream = path.endsWith(".gz")
      ? response.body.pipeThrough(new DecompressionStream("gzip")) : response.body;
    return verify(await new Response(stream).arrayBuffer(), expected);
  }
  await verify(new TextEncoder().encode(source), counterSource);
  const [binary, bindings, code] = await Promise.all([
    load("app/counter.wasm.gz", counterWasm),
    load("ui/bindings.json", counterBindings),
    load("app/counter.code.gz", counterCode)
  ]);
  const json = bytes => JSON.parse(new TextDecoder().decode(bytes));
  const {offset, asm} = json(bindings);
  const {c, h} = json(code);
  return {binary, module:await WebAssembly.compile(binary),
    offset, asm:Uint8Array.fromBase64(asm), c, h};
}

const STAGE = 1, OUTPUT = 2, LAUNCH = 3, EXITED = 4, FAILED = 5, LOCATION = 6,
  READY = 7, CLOSED = 8, INPUT = 9, TOGGLE_SIZE = 10, FOOTER_READY = 11, PHASE = 12, TRANSLATED = 13,
  APP_NAME = 14;

// The page passes the path that its URL selects, or an empty string, and
// whether another site frames the IDE.
export function compiler(request, embedded, store) {
  // x2c supplies either a persistence snapshot or the exact project to run.
  // Keep browser I/O asynchronous while serializing writes in edit order.
  let saving = Promise.resolve(), serial = 0, project, dirty = false;
  const incoming = store.items ?? store.legacy;
  // Workers see the original relative project paths. The receiving
  // workspace keeps imports under their own root, even for lib/.
  const prefix = path => /^local\/Imports\/[^/]+\//.exec(path)?.[0] ?? "local/";
  const relative = path => path.replace(/^local\/Imports\/[^/]+\//, "local/");
  const signature = (input, source, files) => JSON.stringify([input, files ?? source]);
  function notify(type, text) {
    events.push([type, text]);
    api.wake?.();
  }
  function commit(operation) {
    const items = api.batch;
    api.batch = [];
    if (operation === 4) {
      project = items.length > 1 ? Object.fromEntries(items.map(([path, body]) => [relative(path), body])) : undefined;
      return;
    }
    if (operation === 1) {
      try { exportZip(items); }
      catch (error) { notify(16, error.message); }
      return;
    }
    if (operation === 2) {
      importZip(items, records => { api.incoming = records; notify(15, records[0][0]); },
        message => notify(16, message));
      return;
    }
    const sequence = ++serial;
    dirty = true;
    saving = saving.then(async () => {
      if (operation === 3) {
        await store.reset();
        dirty = false;
        changed?.postMessage("reset");
        location.replace(new URL("./", location.href));
        return;
      }
      if (sequence !== serial) return;
      await store.save(items);
      if (sequence === serial) {
        dirty = false;
        if (!embedded && (api.imported || api.openAfterSave)) {
          api.imported = false;
          const url = new URL("./", location.href);
          url.searchParams.set("open", api.openAfterSave || request);
          delete api.openAfterSave;
          history.replaceState(null, "", url);
        }
        notify(17, "");
      }
    }).catch(error => notify(18, error.message));
  }
  document.addEventListener("ide-before-reload", event => {
    if (dirty || dialog.open) event.preventDefault();
  });
  window.addEventListener("beforeunload", event => {
    if (dirty) event.preventDefault();
  });
  const events = [];
  // A worker under /ide/ can be controlled by an older offline installation
  // even when its parent page is outside that scope.
  const sdk = location.pathname.startsWith("/agent/")
    ? "/agent/" + document.querySelector("#canvas").dataset.sdk + "/" : "./";
  const host = new URL(sdk + "project.mjs", import.meta.url).href;
  async function exportHTML({binary, module, offset, asm, inspect}) {
    if (!binary || inspect || WebAssembly.Module.exports(module).some(e => e.name === "ide_snapshot"))
      throw Error("Export needs a separate normal build. Use build_and_run with inspect:false.");
    const {application} = await import(new URL(sdk + "ui/export.mjs", import.meta.url));
    return (await application({binary, offset, asm, inspect})).text();
  }
  let translator, runner, executable, helper, path;
  const changed = !embedded && typeof BroadcastChannel === "function"
    ? new BroadcastChannel("x2c-ide:reset") : null;
  if (changed) changed.onmessage = () => {
    if (dirty) return notify(18, "The workspace was reset in another window. Export ZIP to keep these edits.");
    location.replace(new URL("./", location.href));
  };
  let failure;
  function failed(stage,message) {
    failure={stage,message};
    events.push([FAILED,message]);
  }
  const stage = text => events.push([STAGE, text]);
  const phase = text => events.push([PHASE, text]);

  // Keep keyboard composition, text selection and paste in a real browser
  // input. The IDE still owns filename checks and document creation.
  const dialog = document.querySelector("#new-app");
  const field = dialog.querySelector("input");
  const error = dialog.querySelector("[role=alert]");
  dialog.onsubmit = event => {
    event.preventDefault();
    events.push([APP_NAME, field.value]);
  };
  dialog.querySelector("button[type=button]").onclick = () => dialog.requestClose();
  dialog.oncancel = () => events.push([APP_NAME, ""]);
  field.oninput = () => { error.textContent = ""; };
  // Keep SDL's global keyboard handlers out of native text editing.
  for (const type of ["keydown", "keypress", "keyup", "paste", "copy", "cut"])
    window.addEventListener(type, event => {
      if (dialog.contains(event.target)) event.stopImmediatePropagation();
    }, true);
  function nameApp(open, problem, folder) {
    if (!open) {
      dialog.close();
      return;
    }
    dialog.querySelector("h2").textContent = open === 2 ? "New folder" : "New file";
    dialog.querySelector("label").textContent = open === 2 ? "Folder name" : "File name";
    field.placeholder = open === 2 ? "Sketch" : "main.x";
    dialog.querySelector("#name-hint").textContent = folder + (open === 2 ? "" : " · .x is optional");
    if (!dialog.open) {
      field.value = "";
      dialog.showModal();
    }
    error.textContent = problem;
    field.focus();
  }

  // The player rebuilds an installed program from local/. Translate a shared
  // program under the same path so that both builds have the same digest.
  const unit = input => relative(input).replace(/^shared\//, "local/");

  // The translator can collect the fixed SDK import without draft text.
  // Run sends the actual source to this same worker, even mid-preparation.
  let warmTimer, untouched = true;
  const newTranslator = () => new Worker(new URL(sdk + "translate.mjs", import.meta.url), {type:"module"});
  function prepare(input, edited) {
    if (input === counter) {
      if (!edited) return;
      untouched = false;
    }
    if (translator || submitted != null) return;
    function warm() {
      const connection = navigator.connection;
      if (document.hidden || connection?.saveData ||
          (connection?.effectiveType && connection.effectiveType !== "4g")) return;
      try {
        translator = newTranslator();
        translator.onerror = discardTranslator;
        translator.postMessage({warm:true, input:unit(input), host, ui:true, packaged:true});
      } catch {
        discardTranslator();
      }
    }
    if (edited) {
      clearTimeout(warmTimer);
      warm();
    } else if (!navigator.maxTouchPoints && (!navigator.deviceMemory || navigator.deviceMemory > 4)) {
      warmTimer = setTimeout(warm, 500);
    }
  }

  function discardTranslator() {
    translator?.terminate();
    translator = null;
  }

  // Keep the previous app visible until its replacement initializes.
  let frame, pending, submitted, terminalSource, generated, loading;
  function forget() { generated = executable = null; }
  function generatedText(header, path) {
    const ext = header ? "h" : "c";
    if (!generated) return "";
    if (!generated.files) return generated.input === path ? generated[ext] : "";
    return generated.files[relative(path).slice(0, -1) + ext] ?? "";
  }
  function matches(input, source, attempt) {
    const current = signature(input, source, project);
    project = undefined;
    const program = frame?.program;
    if (attempt === 2) return current === generated?.snapshot;
    if (attempt) return current === submitted;
    return current === (program ? signature(program.input, program.source, program.files) : terminalSource);
  }

  const shareButton = document.querySelector("#share-running");

  const phone = appleMobile();
  const canInstall = program => phone && navigator.onLine && !!program?.binary && !program.inspect;
  function shareRunning() {
    if (frame && !shareButton.hidden) share(frame.program.input, frame.program.source, 1);
  }
  shareButton.onclick = shareRunning;
  function displayName(input) {
    const parts = relative(input).split("/");
    return parts.length > 2 && parts[0] === "local" ? parts[1] : parts.at(-1);
  }

  // CUI draws the toolbar. Keep the accessible button at its exact bounds
  // for keyboard users and for Safari's synchronous Install gesture.
  function shareControl(x, y, width, height, title, clicked) {
    if (!frame || width <= 0 || height <= 0) return hideShareControl();
    const install = canInstall(frame.program);
    const label = install ? "Install" : "Share";
    if (shareButton.textContent !== label) shareButton.textContent = label;
    if (shareButton.getAttribute("aria-description") !== title)
      shareButton.setAttribute("aria-description", title);
    shareButton.toggleAttribute("data-install", install);
    Object.assign(shareButton.style, {
      left:x * 100 + "%", top:y * 100 + "%",
      width:width * 100 + "%", height:height * 100 + "%"
    });
    shareButton.hidden = false;
    if (clicked) shareRunning();
  }
  function hideShareControl() {
    shareButton.hidden = true;
  }

  function place(x, y, width, height, footer) {
    if (!frame) return;
    if (width <= 0 || height <= 0) {
      hideShareControl();
      // CSS visibility does not change document.hidden in the guest.
      if (frame.style.visibility !== "hidden") {
        frame.style.visibility = "hidden";
        frame.contentWindow.dispatchEvent(new Event("x2c-output-hidden"));
      }
      return;
    }
    if (footer >= 0) frame.size.show(!!footer);
    Object.assign(frame.style, {
      left:x * 100 + "%", top:y * 100 + "%",
      width:width * 100 + "%", height:height * 100 + "%", visibility:"visible"
    });
  }

  function openApp(program) {
    const start = performance.now();
    phase("Starting app");
    const next = document.createElement("iframe");
    pending = next;
    next.title = "Program output";
    next.allow = "camera; geolocation; accelerometer; gyroscope; magnetometer; clipboard-write; clipboard-read 'none'";
    next.style.cssText = "position:absolute;border:0;visibility:hidden";
    next.srcdoc = `<!doctype html><style>
      body {margin:0; overflow:hidden}
      canvas {display:block; width:100vw; height:100vh; outline:none}
      </style><canvas tabindex="0" id="canvas"></canvas>
      <script type="module" src="${sdk}ui/host.mjs"></script>`;
    function report(data) {
      if (!next.isConnected) return;
      if (data.embedKey) {
        if (next === frame) frame.size?.key(data.embedKey);
      } else if (data.ready) {
        frame?.remove();
        frame = next;
        frame.program = program;
        if (program.binary && !program.files) {
          const catalog = JSON.parse(document.querySelector("#canvas").dataset.programs);
          const index = catalog.indexOf(program.input);
          const original = !program.inspect && index >= 0 ? catalog[index + 1] : undefined;
          program.shareTransfer = sourceTransfer(sourceName(program.input), program.source, original)
            .then(transfer => program.readyShareTransfer = transfer, () => null);
        }
        pending = null;
        if (program.embedded)
          frame.size = sizeButton(frame.contentDocument.body, () => events.push([TOGGLE_SIZE, ""]));
        const startup = Math.round(performance.now() - start);
        stage("App ready in " + startup + " ms");
        events.push([frame.size ? FOOTER_READY : READY, displayName(program.input)]);
        if (!embedded && program.input.startsWith("local/") && !program.saved && !program.inspect) {
          const {input, source, files, dependencies, binary, offset, asm} = program;
          localBuild(input, {input, source, files, dependencies, binary, offset, asm}).then(
            () => { if (frame === next) stage("Saved last build on this device"); },
            () => { if (frame === next) stage("Could not save build. Check device storage."); });
        }
      } else if (data.stdout) {
        stage(data.stdout.trimEnd());
      } else {
        next.remove();
        const detail = data.error || "Exit " + data.code;
        if (pending === next) {
          pending = null;
          failed("launch",detail);
        } else {
          frame = null;
          hideShareControl();
          events.push([CLOSED, detail]);
        }
      }
    }
    next.onload = async () => {
      if (!next.isConnected) return;
      try {
        const view = next.contentWindow;
        if (program.inspect) view.ideFrameWait = ms => frameWait(ms, view);
        await view.launch(program, report);
      } catch (error) {
        report({error:String(error)});
      }
    };
    document.querySelector("#workspace").append(next);
  }

  // An in-flight compiler or hidden guest never owns the live frame.
  function cancel(idle = false) {
    clearTimeout(warmTimer);
    pending?.remove();
    pending = submitted = loading = null;
    // Keep the Wasm compiler and unchanged library objects warm between apps.
    // Drop only build events. Pending imports and save failures still belong to the IDE.
    for (let i = events.length-1; i >= 0; i--) if (events[i][0] < APP_NAME) events.splice(i, 1);
    if (idle) return;
    for (const worker of [translator, runner]) {
      if (!worker) continue;
      worker.onmessage = worker.onerror = null;
      worker.terminate();
    }
    translator = runner = null;

  }

  function stop(idle) {
    cancel(idle);
    frame?.remove();
    frame = null;
    hideShareControl();
  }

  function run(input, source, ui, saved) {
    if (saved && embedded) return failed("load","Last build is available in the full IDE.");
    const files = project;
    project = undefined;
    const snapshot = signature(input, source, files);
    const usesUI = file => /\bimport\s+"x2cui"/.test(files[file] ?? "");
    if (files) ui = Object.keys(files).some(usesUI);
    // Polling status while translation runs can change the current tool.
    // The request that started this build determines its inspection mode.
    const requestedInspection = !!this.inspect;
    let inspect = ui && requestedInspection;
    clearTimeout(warmTimer);
    failure = undefined;
    loading = null;
    submitted = snapshot;
    const start = performance.now();
    const elapsed = (since = start) => Math.round(performance.now() - since) + " ms";
    let compiling, linking;
    if (path !== input) {
      path = input;
      executable = helper = terminalSource = null;
    }
    let step=saved?"load":"translate";
    function fail(error) {
      if (prefix(input) !== "local/") error = error.replaceAll("local/", prefix(input));
      else if (unit(input) !== input) error = error.replaceAll(unit(input), input);
      failed(step,error);
      for (const row of error.split("\n")) {
        const match = /^(.+?):(\d+):(\d+):\s*(?:(fatal error|error|warning|note):\s*)?(.*)$/.exec(row);
        if (!match) continue;
        const [, file, line, column, kind, text] = match;
        if (file !== input && !kind && !Object.hasOwn(files ?? {}, relative(file))) continue;
        // A diagnostic comes from one line, so each field is newline-free.
        events.push([LOCATION, [file, line, column, kind || "error", text].join("\n")]);
      }
    }
    function launch() {
      step="execute";
      if (ui) return openApp({...executable, interruptible:true, embedded:true});
      // An edit can turn a graphical document into a console program.
      frame?.remove();
      frame = null;
      hideShareControl();
      terminalSource = snapshot;
      events.push([LAUNCH, "Running"]);
      runner.postMessage({module:executable.module, interactive:true});
    }
    if (saved) {
      phase("Opening last build");
      const read = loading = localBuild(input);
      read.then(async program => {
        if (loading !== read) return;
        if (!program) return fail("No saved build yet. Run the app successfully first.");
        const module = await WebAssembly.compile(program.binary);
        if (loading !== read) return;
        stage("Opened last successful build");
        openApp({...program, module, saved:true, interruptible:true, embedded:true});
      }).catch(() => {
        if (loading === read) fail("Cannot open saved build. Run the source to rebuild.");
      });
      return;
    }
    if (executable?.snapshot === snapshot) {
      ui = executable.ui;
      inspect = ui && requestedInspection;
    }
    const reuse = executable?.snapshot === snapshot && executable.inspect === inspect;
    if (reuse) {
      stage("Reused executable");
      if (ui) return launch();
    }
    if (untouched && input === counter && !files && !inspect && ui) {
      const metadata = document.querySelector("#canvas").dataset;
      const catalog = JSON.parse(metadata.programs);
      if (catalog[catalog.indexOf(counter) + 1] === source && metadata.counterSource) {
        phase("Opening Counter");
        const read = loading = starter(source, metadata);
        read.then(({c, h, ...app}) => {
          if (loading !== read) return;
          loading = null;
          generated = {input, source, c, h, snapshot};
          events.push([TRANSLATED, "counter"]);
          executable = {input, source, ui, snapshot, inspect, ...app};
          stage("Opened verified Counter build");
          launch();
        }, () => {
          if (loading !== read) return;
          // An offline or mixed-version cache can still compile the source.
          untouched = false;
          stage("Starter unavailable. Building from source.");
          api.run(input, source, ui, false);
        });
        return;
      }
    }
    // An unchanged console program needs stdin and stdout but no C tools.
    const preload = reuse ? "" : ui ? "?ui" : "?console";
    runner ??= new Worker(new URL(sdk + "execute.mjs" + preload, import.meta.url), {type:"module"});
    runner.onerror = event => {
      runner.terminate();
      runner = null;
      fail(event.message || "Execution worker failed");
    };
    runner.onmessage = ({data}) => {
      if (data.error) return fail(data.error);
      if (data.stage) {
        if (data.stage === "Compiling C") {
          step="compile";
          compiling = performance.now();
        }
        if (data.stage === "Linking") {
          step="link";
          stage("Compiled C in " + elapsed(compiling));
          linking = performance.now();
        }
        return phase(data.stage);
      }
      if (data.input) return events.push([INPUT, ""]);
      if (data.stdout) return events.push([OUTPUT, data.stdout]);
      if (data.module) {
        executable = {input, source, files, ui, snapshot, dependencies:generated?.dependencies, inspect, binary:data.binary, module:data.module, offset:data.offset, asm:data.asm};
        stage("Linked in " + elapsed(linking));
        stage("Built in " + elapsed());
        return launch();
      }
      const exit="Exit " + data.code + "  /  " + elapsed() + " total";
      if (data.code) failed("execute",exit);
      else events.push([EXITED,exit]);
    };
    if (reuse) return launch();
    phase("Translating");
    translator ??= newTranslator();
    translator.onerror = event => {
      discardTranslator();
      fail(event.message || "Translation worker failed");
    };
    translator.onmessage = ({data}) => {
      if (!data.reusable) discardTranslator();
      if (data.error) return fail(data.error);
      if (files && !Array.isArray(data.dependencies)) {
        discardTranslator();
        return fail("The translator did not return project dependencies. Save your work, update the IDE and reopen it.");
      }
      stage("Translated in " + elapsed());
      step="compile";
      phase("Preparing C compiler");
      helper = data.helper;
      const {name, c, h} = data;
      // The translator may have needed UI interfaces for an unused file.
      // Only imports reachable from this entry can make it a graphical app.
      if (files) {
        ui = [unit(input), ...data.dependencies].some(usesUI);
        inspect = ui && requestedInspection;
      }
      generated = {input, source, c, h, files:data.files, dependencies:data.dependencies, snapshot};
      events.push([TRANSLATED, name]);
      runner.postMessage({name, c, h, files:data.files, sources:data.sources, checks:data.checks, ui, inspect, interactive:true});
    };
    translator.postMessage({input:unit(input), source, files, host, helper, ui, packaged:true});
  }
  function link(which) {
    window.open(["../docs/", "https://x2c-lang.dev/"][which], "_blank", "noopener");
  }
  function share(input, source, mode) {
    const running = mode ? frame?.program : undefined;
    const files = project;
    project = undefined;
    const dependencies = files && generated?.snapshot === signature(input, source, files) ? generated.dependencies : undefined;
    const kind = ["source", undefined, "build", "html", "web"][mode];
    // Match the compiler's project paths when sharing an imported app.
    // Keep the original frame and workspace path for saving and comparing builds.
    const program = running?.files ? {...running, input:relative(running.input)} : running;
    document.dispatchEvent(new CustomEvent("share-app", {
      detail:{draft:{input:relative(input), source, files, dependencies}, running:program, kind,
        current:() => frame?.isConnected && frame.program === running,
        install:mode === 1 && canInstall(running)}
    }));
  }
  const api = {get failure() { return failure; }, activeGuest:() => frame, exportHTML, backup, recovery, hasRecovery,
    store, batch:[], assets:[], incoming, commit,
    get dirty() { return dirty; },
    async saved() { await saving; return !dirty; },
    canInstall:() => canInstall(frame?.program),
    events, request, embedded, share, shareControl, link, forget, generatedText, prepare, run, cancel, stop, matches, place, nameApp,
    send:line => runner.postMessage({line})};
  return api;
}
