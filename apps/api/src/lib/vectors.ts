/** Float32 vectors are stored as raw little-endian BLOBs, the layout sqlite-vec expects. */
export function encodeVector(values: number[] | Float32Array): Buffer {
  const floats = values instanceof Float32Array ? values : Float32Array.from(values);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}

export function decodeVector(blob: Buffer | Uint8Array): Float32Array {
  const buf = Buffer.isBuffer(blob) ? blob : Buffer.from(blob);
  const copy = new ArrayBuffer(buf.byteLength);
  Buffer.from(copy).set(buf);
  return new Float32Array(copy);
}

export function normalize(values: number[]): number[] {
  let sum = 0;
  for (const v of values) sum += v * v;
  const magnitude = Math.sqrt(sum);
  if (magnitude === 0) return values;
  return values.map((v) => v / magnitude);
}

/** Both inputs are expected to be unit vectors, so this is the dot product. */
export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  const length = Math.min(a.length, b.length);
  let dot = 0;
  for (let i = 0; i < length; i += 1) dot += (a[i] as number) * (b[i] as number);
  return dot;
}
