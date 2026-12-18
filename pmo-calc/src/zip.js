// Минимальный zip для xlsx без зависимостей: DecompressionStream/CompressionStream есть в браузере и Node 18+.
const td = new TextDecoder(), te = new TextEncoder();
const pipe = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer());

export async function unzip(buf) {
  const b = new Uint8Array(buf), v = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let e = b.length - 22;
  while (e >= 0 && v.getUint32(e, true) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip');
  const files = new Map();
  let p = v.getUint32(e + 16, true);
  for (let i = 0, n = v.getUint16(e + 10, true); i < n; i++) {
    const method = v.getUint16(p + 10, true), size = v.getUint32(p + 20, true);
    const nl = v.getUint16(p + 28, true), xl = v.getUint16(p + 30, true), cl = v.getUint16(p + 32, true);
    const off = v.getUint32(p + 42, true);
    const name = td.decode(b.subarray(p + 46, p + 46 + nl));
    const start = off + 30 + v.getUint16(off + 26, true) + v.getUint16(off + 28, true);
    const raw = b.subarray(start, start + size);
    files.set(name, method === 8 ? await pipe(raw, new DecompressionStream('deflate-raw')) : raw.slice());
    p += 46 + nl + xl + cl;
  }
  return files;
}

const CRC = Array.from({ length: 256 }, (_, n) => { for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1; return n >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };

export async function zip(files) {
  const local = [], central = [];
  let offset = 0;
  for (const [name, data] of files) {
    const bytes = typeof data === 'string' ? te.encode(data) : data;
    const packed = await pipe(bytes, new CompressionStream('deflate-raw'));
    const nm = te.encode(name), crc = crc32(bytes);
    const head = (len, sig, shift) => {
      const h = new Uint8Array(len), v = new DataView(h.buffer);
      v.setUint32(0, sig, true); if (shift) v.setUint16(4, 20, true);
      v.setUint16(4 + shift, 20, true); v.setUint16(6 + shift, 0x0800, true); v.setUint16(8 + shift, 8, true);
      v.setUint16(12 + shift, 0x21, true); // дата 01.01.1980
      v.setUint32(14 + shift, crc, true); v.setUint32(18 + shift, packed.length, true); v.setUint32(22 + shift, bytes.length, true);
      v.setUint16(26 + shift, nm.length, true);
      return [h, v];
    };
    const [lh] = head(30, 0x04034b50, 0);
    const [ch, cv] = head(46, 0x02014b50, 2);
    cv.setUint32(42, offset, true);
    local.push(lh, nm, packed);
    central.push(ch, nm);
    offset += 30 + nm.length + packed.length;
  }
  const end = new Uint8Array(22), ev = new DataView(end.buffer);
  const csize = central.reduce((a, x) => a + x.length, 0);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(8, files.size, true); ev.setUint16(10, files.size, true);
  ev.setUint32(12, csize, true); ev.setUint32(16, offset, true);
  return new Uint8Array(await new Blob([...local, ...central, end]).arrayBuffer());
}
