export function minimalGlb() {
  const jsonBytes = new TextEncoder().encode(JSON.stringify({ asset: { version: '2.0' }, bufferViews: [] }) + '   ');
  const jsonLength = Math.ceil(jsonBytes.length / 4) * 4;
  const json = new Uint8Array(jsonLength).fill(0x20);
  json.set(jsonBytes);
  const binary = new Uint32Array([1]);
  const length = 12 + 8 + json.length + 8 + binary.byteLength;
  const out = new Uint8Array(length);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true);
  view.setUint32(4, 2, true);
  view.setUint32(8, length, true);
  view.setUint32(12, json.length, true);
  view.setUint32(16, 0x4e4f534a, true);
  out.set(json, 20);
  const binOffset = 20 + json.length;
  view.setUint32(binOffset, binary.byteLength, true);
  view.setUint32(binOffset + 4, 0x004e4942, true);
  out.set(new Uint8Array(binary.buffer), binOffset + 8);
  return out;
}
