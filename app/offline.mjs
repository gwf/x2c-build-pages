import {watchUpdates, offerUpdate} from "./updates.mjs";

// The player and the selected executable can become ready in either order.
// A waiting update must not suppress saving the first successful build.
const notice = document.querySelector("#offline");
let pending, hide, installError, saveError;
let saved = false, active = false, saving = false, announce = false;

function show(state, message, retry) {
  clearTimeout(hide);
  notice.dataset.state = state;
  notice.textContent = message;
  if (retry) {
    const button = document.createElement("button");
    button.textContent = "Retry";
    button.onclick = retry;
    notice.append(button);
  }
  notice.hidden = false;
}

function retry() {
  if (installError) start();
  if (saveError) ready();
}

function update() {
  if (installError || saveError) {
    const build = saveError ? "Could not save this build. " : saved ? "Build saved. " : "";
    show("error", build + (installError || ""), retry);
  } else if (saving || (saved && !active)) {
    show("preparing", saving ? "Saving this build…" : "Build saved. Preparing offline files…");
  } else if (active && pending && (saved || notice.hasAttribute("data-runtime-mismatch"))) {
    clearTimeout(hide);
    offerUpdate(notice, pending, {name:"Player"});
  } else if (active && saved && announce) {
    show("ready", "Ready offline");
    hide = setTimeout(() => { notice.hidden = true; }, 2000);
  } else {
    notice.hidden = true;
  }
}

async function ready() {
  if (saving || saved || notice.saveBuild === undefined) return;
  const save = notice.saveBuild;
  saveError = false;
  if (save) {
    saving = true;
    update();
    try { await save(); }
    catch { saveError = true; }
    saving = false;
    if (saveError) return update();
    announce = true;
  }
  delete notice.saveBuild;
  saved = true;
  update();
}

async function start() {
  if (installError) announce = true;
  installError = "";
  update();
  try {
    await watchUpdates("./worker.mjs", worker => {
      pending = worker;
      update();
    });
    active = true;
  } catch (error) {
    installError = "Offline access unavailable. " + error.message;
  }
  update();
}

if (parent === window) {
  notice.addEventListener("build-ready", ready);
  notice.addEventListener("runtime-mismatch", update);
  start();
  // The app can be ready before this module finishes loading.
  ready();
}
