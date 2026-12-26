// A hidden document can take a second per timer. Each inspected action
// needs the input frame and the next frame before it can return. Use a
// worker for these short waits only while an agent is awaiting this view.
let clock, idle, unavailable = false, next = 0;
const pending = new Map();
const active = new Map();
const sleepers = new WeakMap();

function tick(ms, resolve) {
  if (unavailable) return setTimeout(resolve, ms);
  if (!clock) {
    try {
      clock = new Worker(new URL("./frame-timer.js", import.meta.url));
    } catch {
      unavailable = true;
      return setTimeout(resolve, ms);
    }
    clock.onmessage = ({data}) => {
      pending.get(data)?.();
      pending.delete(data);
    };
    clock.onerror = () => {
      unavailable = true;
      clock.terminate();
      clock = null;
      for (const resume of pending.values()) setTimeout(resume, 75);
      pending.clear();
    };
  }
  const id = ++next;
  pending.set(id, resolve);
  clock.postMessage([id, ms]);
}

export function frameWait(ms, view = window) {
  return new Promise(resolve => {
    if (document.hidden && active.has(view) && ms <= 75) {
      tick(ms, resolve);
      return;
    }
    // SDL may already be asleep when the first command arrives. It has
    // one suspended frame per view. Leave longer application timers alone.
    if (!document.hidden || ms > 1) return setTimeout(resolve, ms);
    const finish = () => {
      sleepers.delete(view);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    sleepers.set(view, () => {
      clearTimeout(timer);
      tick(ms, finish);
    });
  });
}

export async function withFrames(view, operation) {
  clearTimeout(idle);
  active.set(view, (active.get(view) || 0) + 1);
  try {
    if (document.hidden) sleepers.get(view)?.();
    return await operation();
  } finally {
    const count = active.get(view) - 1;
    if (count) active.set(view, count);
    else active.delete(view);
    if (!active.size && clock) {
      // Share a clock across a burst of clicks, then release it.
      idle = setTimeout(() => {
        if (!pending.size) {
          clock?.terminate();
          clock = null;
        }
      }, 2000);
    }
  }
}
