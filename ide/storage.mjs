// The IDE already writes builds to x2c-ide v1 under string paths. Array
// keys are disjoint from every path. Keeping the workspace in the same
// store lets reset clear the builds and advance the revision atomically,
// without a schema upgrade that would lock out older IDE windows.
const filesKey = ["workspace"];
const revisionKey = ["revision"];
const legacyPrefix = "x2c:ide:draft:local/";
const recoveryPrefix = "x2c:ide:before-agent:";

function keys(storage, prefix) {
  return Object.keys(storage).filter(key => key.startsWith(prefix));
}

export async function openWorkspace() {
  const db = await new Promise((resolve, reject) => {
    const open = indexedDB.open("x2c-ide", 1);
    open.onupgradeneeded = () => open.result.createObjectStore("builds");
    open.onerror = () => reject(open.error);
    open.onsuccess = () => resolve(open.result);
  });
  db.onversionchange = () => db.close();

  // Always read the files and their revision together. On subsequent
  // saves only the revision has to cross back into JS.
  const [items, initial] = await new Promise((resolve, reject) => {
    const tx = db.transaction("builds");
    const store = tx.objectStore("builds");
    const files = store.get(filesKey), version = store.get(revisionKey);
    tx.oncomplete = () => resolve([files.result ?? null, version.result ?? 0]);
    tx.onabort = () => reject(tx.error);
  });
  let revision = initial;
  const legacy = items === null ? keys(localStorage, legacyPrefix).sort().map(key =>
    [key.slice(legacyPrefix.length), localStorage.getItem(key)]) : [];

  function commit(next) {
    return new Promise((resolve, reject) => {
      const tx = db.transaction("builds", "readwrite");
      const store = tx.objectStore("builds");
      const version = store.get(revisionKey);
      version.onsuccess = () => {
        if ((version.result ?? 0) !== revision) return tx.abort();
        if (next === null) store.clear();
        else store.put(next, filesKey);
        // Reset also leaves a revision so a stale first-run window
        // cannot silently restore the deleted workspace.
        store.put(revision + 1, revisionKey);
      };
      tx.onabort = () => reject(tx.error ??
        new Error("Workspace changed in another window. Reload before saving."));
      tx.oncomplete = () => {
        revision++;
        resolve();
      };
    });
  }

  let migrating = legacy.length > 0;
  return {
    items, legacy,
    // Check before an agent mutates the editor. Commit checks again inside
    // the write transaction in case another window saves in between.
    isCurrent() {
      return new Promise((resolve, reject) => {
        const tx = db.transaction("builds");
        const version = tx.objectStore("builds").get(revisionKey);
        tx.oncomplete = () => resolve((version.result ?? 0) === revision);
        tx.onabort = () => reject(tx.error);
      });
    },
    async save(items) {
      // Capture this edit before yielding to the storage transaction.
      if (!Array.isArray(items)) throw new TypeError("Expected a workspace.");
      const snapshot = structuredClone(items);
      await commit(snapshot);
      this.items = snapshot;
      if (!migrating) return;
      for (const [path, source] of legacy) {
        const key = legacyPrefix + path;
        if (localStorage.getItem(key) === source) localStorage.removeItem(key);
      }
      migrating = false;
    },
    async reset() {
      await commit(null);
      for (const key of keys(localStorage, legacyPrefix)) localStorage.removeItem(key);
      for (const key of keys(sessionStorage, recoveryPrefix)) sessionStorage.removeItem(key);
    }
  };
}
