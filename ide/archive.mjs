// ZIP and the file chooser live at the browser boundary. Paths are relative
// to one receiving folder. Reject the entire archive before changing the tree.
import {unzipSync, zipSync} from "./fflate.mjs";

const utf8 = new TextEncoder();
const text = new TextDecoder("utf-8", {fatal:true, ignoreBOM:true});
const maxBytes = 16 * 1024 * 1024;

// Older workspaces also store non-.x text as bytes. Keep anything the
// editor cannot represent intact for ZIP export, regardless of its name.
export function editableText(data) {
  if (data.length >= 65536 || data.some(b => b < 32 && b !== 9 && b !== 10 && b !== 13 || b === 127))
    return data;
  try { return text.decode(data); }
  catch { return data; }
}

export function archive(items) {
  const files = Object.create(null);
  for (const [path, source] of items)
    files[source === null ? path + "/" : path] = source instanceof Uint8Array ? source : utf8.encode(source ?? "");
  return zipSync(files);
}

// fflate's filter does not expose external attributes or verify the CRC.
// Check the central directory before allocating output buffers.
function directory(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const word = offset => view.getUint16(offset, true);
  const number = offset => view.getUint32(offset, true);
  const invalid = () => { throw Error("Invalid or unsupported ZIP."); };
  let end = bytes.length - 22;
  while (end >= 0 && bytes.length - end <= 65557 && number(end) !== 0x06054b50) end--;
  if (end < 0 || number(end) !== 0x06054b50 || end + 22 + word(end + 20) !== bytes.length ||
      number(end+4) || word(end+8) !== word(end+10) || word(end+10) > 1024) invalid();
  let offset = number(end+16);
  const records = new Map();
  for (let i=0; i<word(end+10); i++) {
    if (offset + 46 > end || number(offset) !== 0x02014b50 || (word(offset+8) & 1)) invalid();
    const type = word(offset+40) & 0xf000;
    if (type && type !== 0x4000 && type !== 0x8000) throw Error("ZIP links and special files are not supported.");
    const start = offset+46, length = word(offset+28);
    const name = text.decode(bytes.subarray(start, start+length));
    if (length > 512 || records.has(name)) invalid();
    records.set(name, {crc:number(offset+16), size:number(offset+24)});
    offset = start + length + word(offset+30) + word(offset+32);
  }
  if (offset !== end) invalid();
  return records;
}

function crc32(bytes) {
  let crc = -1;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit=0; bit<8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return ~crc >>> 0;
}

export function extract(bytes) {
  if (bytes.length > maxBytes) throw Error("ZIP is larger than 16 MB.");
  const records = directory(bytes);
  let total = 0;
  const entries = new Map();
  const files = unzipSync(bytes, {filter({name, originalSize}) {
    if (name.startsWith("__MACOSX/") || name.endsWith(".DS_Store")) return false;
    const folder = name.endsWith("/");
    const path = folder ? name.slice(0, -1) : name;
    if (!records.has(name) || path.split("/").length > 64 || path.split("/").some(part => !part.trim() || part === "." ||
          part === ".." || part === "__proto__" || /[\\:\x00-\x1f]/.test(part)) || entries.has(path))
      throw Error("Invalid or duplicate ZIP path: " + name);
    if (folder && originalSize) throw Error("Nonempty ZIP directory: " + path);
    total += originalSize;
    if (entries.size >= 1024 || total > maxBytes || (path.endsWith(".x") && originalSize >= 65536))
      throw Error("ZIP exceeds the workspace import limits.");
    entries.set(path, folder);
    return true;
  }});
  if (!entries.size) throw Error("No workspace files or folders in this ZIP.");
  return Array.from(entries, ([path, folder]) => {
    for (let end = path.indexOf("/"); end >= 0; end = path.indexOf("/", end + 1))
      if (entries.get(path.slice(0, end)) === false) throw Error("ZIP path conflicts with a file: " + path);
    if (folder) return [path, null];
    const record = records.get(path), data = files[path];
    if (!data || data.length !== record.size || crc32(data) !== record.crc)
      throw Error("Damaged file in ZIP: " + path);
    if (!path.endsWith(".x")) return [path, editableText(data)];
    const source = text.decode(data);
    if (source?.includes("\0")) throw Error("Invalid source in " + path);
    return [path, source];
  }).sort(([a], [b]) => a < b ? -1 : 1);
}

export function exportZip(items) {
  const link = document.createElement("a");
  link.href = URL.createObjectURL(new Blob([archive(items)], {type:"application/zip"}));
  link.download = "x2c-workspace.zip";
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}

export function importZip(items, receive, failed) {
  const picker = document.createElement("input");
  picker.type = "file";
  picker.accept = ".zip,application/zip";
  picker.onchange = async () => {
    const file = picker.files[0];
    if (!file) return;
    try {
      if (file.size > maxBytes) throw Error("ZIP is larger than 16 MB.");
      const result = extract(new Uint8Array(await file.arrayBuffer()));
      receive(receiveImport(items, result));
    } catch (error) { failed(error.message); }
  };
  picker.click();
}

export function receiveImport(items, records, time = new Date()) {
  const base = "Imports/" + time.toISOString().slice(0, 16).replace("T"," ").replace(":",".");
  let dir = base;
  for (let n = 2; items.some(([path]) => path === dir || path.startsWith(dir + "/")); n++)
    dir = base + " (" + n + ")";
  return [[dir, null], ...records.map(([path, source]) => [dir + "/" + path, source])];
}
