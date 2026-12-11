/** 以原文件字节为单位尝试无损压缩，附件的格式、元数据及哈希不变。 */
export async function gzipImageIfSmaller(original: ArrayBuffer): Promise<ArrayBuffer | undefined> {
  if (original.byteLength < 256 || typeof CompressionStream === "undefined") return;
  const stream = new Blob([original]).stream().pipeThrough(new CompressionStream("gzip"));
  const compressed = await new Response(stream).arrayBuffer();
  if (compressed.byteLength < original.byteLength) return compressed;
}

/** 逐段还原原图，限制输出为清单中声明且由调用方验证过的原始字节数。 */
export async function gunzipImage(compressed: ArrayBuffer, originalSize: number): Promise<ArrayBuffer> {
  const bytes = new Uint8Array(originalSize);
  const reader = new Blob([compressed]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
  let offset = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      if (offset + next.value.byteLength > originalSize) throw new Error("image exceeds its declared size");
      bytes.set(next.value, offset);
      offset += next.value.byteLength;
    }
    if (offset !== originalSize) throw new Error("incomplete decompressed image");
    return bytes.buffer;
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}
