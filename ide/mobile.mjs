const threshold = 8;

function inside(canvas, rect, touch) {
  if (!rect) return false;
  const bounds = canvas.getBoundingClientRect();
  const x = touch.clientX - bounds.left, y = touch.clientY - bounds.top;
  return x >= rect.x && x < rect.x + rect.w && y >= rect.y && y < rect.y + rect.h;
}

function installTouches(canvas, ide, scrollTo, input) {
  let gesture = null;
  const replayed = new WeakSet();
  const options = {capture: true, passive: false};

  function consume(event) {
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  const insideProjects = touch => inside(canvas, ide.projects, touch);

  // SDL combines presses received in one frame. Keep the next contact out
  // of SDL until the drawer change and the new hit rectangles are complete.
  const held = [];
  function release() {
    while (held.length && !ide.afterLayout) held.shift()();
  }
  function route(event) {
    if (replayed.has(event)) return;
    if (ide.afterLayout) {
      consume(event);
      const {touches, targetTouches, changedTouches} = event;
      const contact = Object.assign(new Event(event.type, {bubbles:true, cancelable:true}),
        {touches, targetTouches, changedTouches});
      held.push(() => canvas.dispatchEvent(contact));
      return;
    }
    if (event.type !== "touchend" || event.touches.length) return;
    const touch = event.changedTouches[0];
    if (!touch) return;
    if (document.activeElement === input) {
      if (inside(canvas, ide.filter, touch) || inside(canvas, ide.editor, touch)) {
        // CUI must apply the tap before text goes to its focused control.
        ide.afterLayout = release;
        return;
      }
      canvas.focus({preventScroll:true});
    }
    if (inside(canvas, ide.drawerButton, touch) ||
        (ide.drawerButton && insideProjects(touch) && gesture && !gesture.scrolling && !gesture.horizontal && !gesture.cancelled))
      ide.afterLayout = release;
  }
  for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"])
    canvas.addEventListener(type, route, options);

  function replayTap(touch) {
    for (const type of ["touchstart", "touchend"]) {
      // Emscripten reads these lists directly. Reuse the original Touch so
      // the SDL canvas coordinate conversion also applies to a deferred tap.
      const active = type === "touchstart" ? [touch] : [];
      const event = Object.assign(new Event(type, {bubbles: true, cancelable: true}), {
        touches: active, targetTouches: active, changedTouches: [touch]
      });
      replayed.add(event);
      canvas.dispatchEvent(event);
    }
  }

  canvas.addEventListener("touchstart", event => {
    if (replayed.has(event)) return;
    if (gesture) {
      gesture.cancelled = true;
      consume(event);
      return;
    }
    const touch = event.changedTouches[0];
    if (event.touches.length !== 1 || !touch || !insideProjects(touch)) return;
    // Let SDL track the selected row's move handle all the way to its drop.
    if (touch.clientX >= ide.projects.x + ide.projects.w - 42) return;
    // SDL turns touchstart into a mouse press. Hold it until we know this
    // contact was a tap, so a drag cannot activate a file or group.
    consume(event);
    gesture = {start: touch, offset: ide.projects.offset, lastY: touch.clientY,
      scrolling: false, cancelled: false};
  }, options);

  function move(touch) {
    if (gesture.cancelled) return;
    const dx = touch.clientX - gesture.start.clientX;
    const dy = gesture.start.clientY - touch.clientY;
    if (gesture.horizontal) return;
    if (!gesture.scrolling) {
      if (Math.hypot(dx, dy) < threshold) return;
      if (Math.abs(dx) > Math.abs(dy)) {
        gesture.horizontal = true;
        return;
      }
      gesture.scrolling = true;
    }
    if (touch.clientY !== gesture.lastY && ide.projects) scrollTo(gesture.offset + dy);
    gesture.lastY = touch.clientY;
  }

  canvas.addEventListener("touchmove", event => {
    if (!gesture) return;
    consume(event);
    const touch = Array.from(event.changedTouches).find(t => t.identifier === gesture.start.identifier);
    if (touch) move(touch);
  }, options);

  function end(event) {
    if (!gesture || replayed.has(event)) return;
    consume(event);
    const touch = Array.from(event.changedTouches).find(t => t.identifier === gesture.start.identifier);
    if (!touch && event.targetTouches.length) return;
    if (touch && event.type === "touchend") move(touch);
    if (gesture.horizontal && !gesture.cancelled && touch && event.type === "touchend" &&
        gesture.start.clientX - touch.clientX > 36) {
      ide.swipe = Math.round(gesture.start.clientY - canvas.getBoundingClientRect().top);
      ide.wake();
    }
    const tap = touch && event.type === "touchend" && !gesture.scrolling && !gesture.horizontal &&
      !gesture.cancelled && insideProjects(gesture.start) && insideProjects(touch);
    const start = gesture.start;
    if (event.targetTouches.length) gesture.cancelled = true;
    else gesture = null;
    if (tap) replayTap(start);
  }

  canvas.addEventListener("touchend", end, options);
  canvas.addEventListener("touchcancel", end, options);

  return action => {
    if (ide.afterLayout) held.push(action);
    else action();
  };
}

export function installMobile(module) {
  const {canvas, ide} = module;
  const input = document.querySelector("#ide-input");
  const afterTouch = installTouches(canvas, ide, y => module._ide_scroll(y), input);
  const workspace = canvas.parentElement;
  const viewport = window.visualViewport;
  function resize() {
    if (!viewport || document.activeElement !== input || viewport.scale !== 1) {
      workspace.style.removeProperty("max-height");
      return;
    }
    workspace.style.maxHeight = Math.round(viewport.height) + "px";
  }
  viewport?.addEventListener("resize", resize);
  input.onblur = resize;

  // Focus inside the user's gesture. Waiting for the next Wasm frame loses
  // the activation Safari requires to show the software keyboard.
  canvas.addEventListener("pointerup", event => {
    if (event.pointerType !== "touch" || !event.isPrimary) return;
    // While the layout is pending, reserve keyboard focus for a tap.
    // The touchend handler releases it if the target isn't a text field.
    if (!ide.afterLayout && !inside(canvas, ide.editor, event) && !inside(canvas, ide.filter, event)) return;
    input.focus({preventScroll:true});
    resize();
  });

  // Keep one character before the insertion point so Backspace still emits
  // an input event. The actual selection and undo history live in CUI.
  const reset = () => { input.value = "\u200b"; };
  reset();
  // Safari can send two word deletions between one Backspace down/up pair
  // when we restore the placeholder. Count each key repeat only once.
  let backspaceDown = false, wordDeleted = false;
  for (const name of ["keydown", "keyup", "keypress"])
    input.addEventListener(name, event => {
      if (event.key === "Backspace" && name !== "keypress") {
        backspaceDown = name === "keydown";
        wordDeleted = false;
      }
      // Let SDL handle hardware navigation, Delete and shortcuts. Printable
      // keys arrive through input, including keys without a key code on iOS.
      if (event.isComposing || (!event.metaKey && !event.ctrlKey &&
          (event.key.length === 1 || ["Unidentified", "Process", "Enter", "Backspace"].includes(event.key))))
        event.stopPropagation();
      else event.preventDefault();
    });
  function commit() {
    const text = input.value.replace(/^\u200b/, "");
    reset();
    if (!text) return;
    afterTouch(() => {
      if (/[\r\n\t]/.test(text) || text.length > 60) {
        module.x2cuiClipboard.paste(text, 0);
      } else {
        ide.typed = text;
        module._ide_type(0);
      }
    });
  }
  input.oncompositionend = commit;
  input.oninput = event => {
    if (event.isComposing) return;
    if (event.inputType === "deleteContentBackward") afterTouch(() => module._ide_type(1));
    else if (event.inputType === "deleteWordBackward") {
      if (!backspaceDown || !wordDeleted) afterTouch(() => module._ide_type(3));
      wordDeleted = true;
    } else if (event.inputType === "insertLineBreak" || event.inputType === "insertParagraph")
      afterTouch(() => module._ide_type(2));
    else return commit();
    reset();
  };
}
