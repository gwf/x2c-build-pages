// The IDE and player have separate service worker scopes. Both wait for a
// complete installation and leave the running document in control of reload.
const workers = navigator.serviceWorker;
const scope = new URL("./", location.href).href;

export function request(worker, command) {
  return new Promise(resolve => {
    const channel = new MessageChannel();
    const timer = setTimeout(() => finish(false), command === "repair" ? 120000 : 10000);
    function finish(ready) {
      clearTimeout(timer);
      channel.port1.close();
      resolve(ready);
    }
    channel.port1.onmessage = event => finish(event.data);
    try { worker.postMessage(command, [channel.port2]); }
    catch { finish(false); }
  });
}

export async function watchUpdates(script, onUpdate) {
  if (!workers) throw Error("Open over HTTPS or localhost.");
  let registration = await workers.getRegistration(scope);
  const existing = registration?.scope === scope;
  if (!existing) registration = await workers.register(script, {updateViaCache:"none"});
  if (!registration) throw Error("Service workers are unavailable.");
  let offered;
  function check() {
    const next = registration.waiting;
    if (registration.active && next && next !== offered) {
      offered = next;
      onUpdate(next);
    }
  }
  function watch() {
    registration.installing?.addEventListener("statechange", check);
    check();
  }
  function refresh() {
    if (document.hidden || !navigator.onLine || registration.installing || registration.waiting) return;
    // A failed background check must not interrupt a cached launch.
    // Move old .js registrations to the same-scope .mjs endpoint. The
    // active worker stays in control until the new installation succeeds.
    const current = registration.active?.scriptURL;
    const next = new URL(script, scope).href;
    if (current && current !== next)
      workers.register(script, {updateViaCache:"none"}).catch(() => {});
    else registration.update().catch(() => {});
  }
  registration.addEventListener("updatefound", watch);
  watch();
  const installing = registration.installing ?? registration.active;
  if (!registration.active || registration.active.state !== "activated") {
    if (!installing) throw Error("Offline files unavailable.");
    await new Promise((resolve, reject) => {
      function changed() {
        if (installing.state === "activated") resolve();
        else if (installing.state === "redundant") reject(Error("Could not save offline files."));
        else return;
        installing.removeEventListener("statechange", changed);
      }
      installing.addEventListener("statechange", changed);
      changed();
    });
  }
  if (existing) refresh();
  document.addEventListener("visibilitychange", refresh);
  window.addEventListener("online", refresh);
  return registration.active;
}

export function offerUpdate(notice, worker, {name, beforeReload}) {
  const later = document.createElement("button");
  later.textContent = "Later";
  later.onclick = () => { notice.hidden = true; };
  const reload = document.createElement("button");
  reload.textContent = "Reload";
  reload.onclick = async () => {
    if (beforeReload && !beforeReload()) {
      notice.firstChild.textContent = "Save changes before reloading. ";
      return;
    }
    later.disabled = reload.disabled = true;
    const refresh = () => location.reload();
    workers.addEventListener("controllerchange", refresh, {once:true});
    if (!await request(worker, "activate")) {
      workers.removeEventListener("controllerchange", refresh);
      later.disabled = reload.disabled = false;
      notice.firstChild.textContent = "Close other " + (name === "Player" ? "player" : name) + " windows to reload. ";
    }
  };
  notice.dataset.state = "update";
  notice.replaceChildren(name + " update ready. ", later, reload);
  notice.hidden = false;
}
