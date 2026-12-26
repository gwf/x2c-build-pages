const api = 'https://oai.aihorde.net/v1';
const models = [
  ['Qwen/Qwen4-35B-A3B', 2600],
  ['koboldcpp/Qwen4-35B-A3B', 512],
];
const svgNamespace = 'http://www.w3.org/2000/svg';
const elements = new Set([
  'svg', 'defs', 'g', 'rect', 'path', 'circle', 'ellipse', 'line',
  'polyline', 'polygon', 'linearGradient', 'radialGradient', 'stop',
]);
const attributes = new Set([
  'viewBox', 'width', 'height', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'rx', 'ry',
  'cx', 'cy', 'r', 'fx', 'fy', 'd', 'points', 'id', 'transform', 'gradientUnits',
  'gradientTransform', 'offset', 'fill', 'fill-opacity', 'fill-rule', 'stroke',
  'stroke-width', 'stroke-linecap', 'stroke-linejoin', 'stroke-opacity',
  'opacity', 'stop-color', 'stop-opacity',
]);

function readSvg(content, size) {
  const svg = content.trim().replace(/^\x60\x60\x60(?:svg|xml)?\s+([\s\S]+?)\s*\x60\x60\x60$/i, '$1');
  if (svg.length > 24_000 || !/^<svg\b[\s\S]*<\/svg>$/.test(svg) || /<!|<\?/.test(svg)) {
    throw new Error('Expected one complete SVG');
  }

  const root = new DOMParser().parseFromString(svg, 'image/svg+xml').documentElement;
  const viewBox = root.getAttribute('viewBox')?.trim().split(/[\s,]+/).map(Number);
  if (root.localName !== 'svg' || !viewBox || viewBox.length !== 4 ||
      !viewBox.every(Number.isFinite) || viewBox[2] <= 0 || viewBox[2] !== viewBox[3]) {
    throw new Error('Expected a valid SVG with a square viewBox');
  }

  const nodes = [root, ...root.querySelectorAll('*')];
  if (nodes.length > 96 || root.textContent.trim()) throw new Error('Expected a simple icon without text');
  for (const node of nodes) {
    if (node.namespaceURI !== svgNamespace || !elements.has(node.localName)) {
      throw new Error('Unsupported SVG element');
    }
    for (const {name, value, namespaceURI} of node.attributes) {
      if (node === root && name === 'xmlns' && value === svgNamespace) continue;
      const localPaint = /^(fill|stroke)$/.test(name) && /^url\(#[\w-]+\)$/.test(value);
      if (namespaceURI || !attributes.has(name) || (/url\s*\(/i.test(value) && !localPaint)) {
        throw new Error('Unsupported SVG attribute');
      }
    }
  }
  root.setAttribute('width', String(size));
  root.setAttribute('height', String(size));
  return new XMLSerializer().serializeToString(root);
}

async function renderPng(svg, size, signal) {
  const url = URL.createObjectURL(new Blob([svg], {type: 'image/svg+xml'}));
  const image = new Image();
  try {
    // Decode the SVG as an image and return only PNG bytes to the host.
    await new Promise((resolve, reject) => {
      const abort = () => reject(signal.reason);
      signal.addEventListener('abort', abort, {once: true});
      const done = (callback) => (event) => {
        signal.removeEventListener('abort', abort);
        callback(event);
      };
      image.onload = done(resolve);
      image.onerror = done(() => reject(new Error('Browser could not decode the SVG')));
      if (signal.aborted) abort();
      else image.src = url;
    });
    signal.throwIfAborted();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const context = canvas.getContext('2d');
    if (!context) throw new Error('Canvas 2D is unavailable');
    context.fillStyle = '#0b1429';
    context.fillRect(0, 0, size, size);
    context.drawImage(image, 0, 0, size, size);
    const png = await new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
    signal.throwIfAborted();
    if (!png) throw new Error('Browser could not encode the PNG');
    return png;
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Request an optional app icon from AI Horde using a public-facing description.
 * Returns { png: Blob, model: string, queueWaitSeconds: number|null }.
 * Run from a browser document. The host owns app creation, persistence, and retries.
 */
export async function generateAppIcon(description, {signal, size = 180, timeoutMs = 150_000} = {}) {
  if (typeof description !== 'string' || !description.trim() || description.length > 1000) {
    throw new TypeError('Expected an app description of 1 to 1000 characters');
  }
  if (!Number.isInteger(size) || size < 16 || size > 1024 ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 300_000) {
    throw new RangeError('Expected size 16–1024 and timeoutMs 1–300000');
  }
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(signal.reason);
  signal?.addEventListener('abort', cancel, {once: true});
  const deadline = setTimeout(() => {
    controller.abort(new DOMException('Icon generation timed out', 'TimeoutError'));
  }, timeoutMs);
  const request = {credentials: 'omit', signal: controller.signal};

  try {
    const index = await fetch(api + '/models', request);
    if (!index.ok) throw new Error('AI Horde model lookup returned HTTP ' + index.status);
    const {data} = await index.json();
    const failures = [];
    for (const [model, target] of models) {
      const cap = data.find((entry) => entry.id === model)?.top_provider?.max_completion_tokens;
      if (!Number.isInteger(cap) || cap < 384) continue;
      const budget = Math.min(cap, target);
      const compact = budget <= 768 ? ' Use a 100 by 100 viewBox, short integer paths, and at most 900 SVG characters.' : '';
      const response = await fetch(api + '/chat/completions', {
        ...request, method: 'POST', headers: {'Content-Type': 'application/json'},
        body: JSON.stringify({
          model, stream: false, temperature: 0.25, max_tokens: budget,
          messages: [
            {role: 'system', content:
              'Design one iOS Home Screen icon. Return only a complete SVG with a square viewBox and full-bleed opaque background. ' +
              'Use simple shapes and bold, distinct silhouettes legible at 60 pixels. Render the app concept visually. ' +
              'Use no text, logos, external assets, CSS, filters, masks, or animation.' + compact},
            {role: 'user', content: description.trim()},
          ],
        }),
      });
      if (!response.ok) {
        const payload = await response.json().catch(() => null);
        controller.signal.throwIfAborted();
        const code = payload?.error?.code;
        const error = new Error('AI Horde ' + model + ' returned HTTP ' + response.status + (code ? ' (' + code + ')' : ''));
        if (response.status !== 404 || response.headers.get('x-should-retry') === 'false') throw error;
        failures.push(error);
        continue;
      }

      const result = await response.json();
      const choice = result.choices?.[0];
      try {
        if (choice?.finish_reason !== 'stop' || typeof choice.message?.content !== 'string') {
          throw new Error('Model stopped without complete artwork (' + (choice?.finish_reason ?? 'unknown') + ')');
        }
        const svg = readSvg(choice.message.content, size);
        const png = await renderPng(svg, size, controller.signal);
        return {png, model: result.model ?? model, queueWaitSeconds: result.x_horde?.queue_wait_seconds ?? null};
      } catch (error) {
        controller.signal.throwIfAborted();
        failures.push(error);
      }
    }
    if (failures.length) throw new AggregateError(failures, 'AI Horde did not produce a usable icon');
    throw new Error('No supported AI Horde worker is available');
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', cancel);
  }
}
