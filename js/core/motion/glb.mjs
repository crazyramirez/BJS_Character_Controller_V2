/**
 * Minimal binary glTF reader / writer: just what adding animations to a rigged
 * GLB takes. Untouched data keeps its exact bytes. Runs in browsers and Node.
 */
const MAGIC = 0x46546C67, JSON_CHUNK = 0x4E4F534A, BIN_CHUNK = 0x004E4942;
const COMPONENTS = { 5120: Int8Array, 5121: Uint8Array, 5122: Int16Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };
const WIDTH = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 };

export function readGlb(buffer) {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 20 || view.getUint32(0, true) !== MAGIC) throw new Error('Not a binary glTF (.glb) file.');
  let json = null, bin = new Uint8Array(0);
  for (let at = 12; at + 8 <= bytes.byteLength;) {
    const size = view.getUint32(at, true), type = view.getUint32(at + 4, true), data = bytes.subarray(at + 8, at + 8 + size);
    if (type === JSON_CHUNK && !json) json = JSON.parse(new TextDecoder().decode(data));
    else if (type === BIN_CHUNK && !bin.byteLength) bin = data;
    at += 8 + size + ((4 - (size % 4)) % 4);
  }
  if (!json) throw new Error('The GLB has no JSON chunk.');
  return { json, bin };
}

export function writeGlb({ json, bin }) {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonSize = Math.ceil(text.length / 4) * 4, binSize = Math.ceil(bin.byteLength / 4) * 4;
  const total = 12 + 8 + jsonSize + (binSize ? 8 + binSize : 0);
  const out = new Uint8Array(total), view = new DataView(out.buffer);
  view.setUint32(0, MAGIC, true); view.setUint32(4, 2, true); view.setUint32(8, total, true);
  view.setUint32(12, jsonSize, true); view.setUint32(16, JSON_CHUNK, true);
  out.fill(0x20, 20, 20 + jsonSize); out.set(text, 20);
  if (binSize) {
    view.setUint32(20 + jsonSize, binSize, true); view.setUint32(24 + jsonSize, BIN_CHUNK, true);
    out.set(bin, 28 + jsonSize);
  }
  return out;
}

/** Accessor as numbers (normalized integers decoded). Null when its data is not plainly readable. */
export function readAccessor({ json, bin }, index) {
  const a = json.accessors?.[index];
  if (!a || a.bufferView === undefined || a.sparse) return null;
  const v = json.bufferViews[a.bufferView];
  if ((v.buffer || 0) !== 0 || v.extensions) return null;
  const Type = COMPONENTS[a.componentType], width = WIDTH[a.type], size = Type.BYTES_PER_ELEMENT;
  const start = bin.byteOffset + (v.byteOffset || 0) + (a.byteOffset || 0), stride = v.byteStride || width * size;
  let out;
  if (stride === width * size && start % size === 0) out = new Type(bin.buffer, start, a.count * width);
  else {
    out = new Type(a.count * width);
    const view = new DataView(bin.buffer);
    const get = { 5120: 'getInt8', 5121: 'getUint8', 5122: 'getInt16', 5123: 'getUint16', 5125: 'getUint32', 5126: 'getFloat32' }[a.componentType];
    for (let i = 0; i < a.count; i++) for (let k = 0; k < width; k++) out[i * width + k] = view[get](start + i * stride + k * size, true);
  }
  if (a.normalized && a.componentType !== 5126) {
    const unit = { 5120: 127, 5121: 255, 5122: 32767, 5123: 65535 }[a.componentType];
    out = Float32Array.from(out, x => Math.max(-1, x / unit));
  }
  return out;
}

/**
 * Append (or replace by name) clips. clip: { name, extras, tracks: [{ node, path,
 * times: Float32Array, values: Float32Array }] }. Returns a new GLB.
 */
export function addAnimations(glb, clips) {
  const { json: source, bin } = glb.json ? glb : readGlb(glb);
  const json = { ...source, accessors: [...(source.accessors || [])], bufferViews: [...(source.bufferViews || [])],
    buffers: [...(source.buffers || [])], animations: [...(source.animations || [])] };
  const chunks = [];
  let offset = Math.ceil(bin.byteLength / 4) * 4;
  const store = (array, type) => {
    const width = WIDTH[type], bytes = new Uint8Array(array.buffer, array.byteOffset, array.byteLength);
    json.bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length });
    const accessor = { bufferView: json.bufferViews.length - 1, componentType: 5126, count: array.length / width, type };
    if (type === 'SCALAR') { accessor.min = [array[0]]; accessor.max = [array[array.length - 1]]; }
    json.accessors.push(accessor);
    chunks.push([offset, bytes]); offset += bytes.length;
    return json.accessors.length - 1;
  };
  for (const clip of clips) {
    const times = new Map(), animation = { name: clip.name, samplers: [], channels: [] };
    if (clip.extras) animation.extras = clip.extras;
    for (const track of clip.tracks) {
      if (!times.has(track.times)) times.set(track.times, store(track.times, 'SCALAR'));
      animation.samplers.push({ input: times.get(track.times), interpolation: 'LINEAR', output: store(track.values, track.path === 'rotation' ? 'VEC4' : 'VEC3') });
      animation.channels.push({ sampler: animation.samplers.length - 1, target: { node: track.node, path: track.path } });
    }
    const existing = json.animations.findIndex(a => a.name === clip.name);
    if (existing >= 0) json.animations[existing] = animation; else json.animations.push(animation);
  }
  const data = new Uint8Array(offset);
  data.set(bin);
  for (const [at, bytes] of chunks) data.set(bytes, at);
  json.buffers[0] = { ...(json.buffers[0] || {}), byteLength: data.byteLength };
  if (!json.animations.length) delete json.animations;
  return writeGlb({ json, bin: data });
}

/** Remove clips by name (their keyframe bytes stay until the next full export). */
export function removeAnimations(glb, names) {
  const { json, bin } = glb.json ? glb : readGlb(glb), drop = new Set(names);
  const animations = (json.animations || []).filter(a => !drop.has(a.name));
  const next = { ...json, animations };
  if (!animations.length) delete next.animations;
  return writeGlb({ json: next, bin });
}
