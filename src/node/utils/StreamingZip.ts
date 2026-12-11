'use strict';

import {createDeflateRaw} from 'node:zlib';
import {Readable, Writable} from 'node:stream';

type ZipEntry = {
  path: string,
  crc: number,
  compressedSize: number,
  uncompressedSize: number,
  offset: number,
};

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < table.length; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

const crc32 = (data: Buffer, initial = 0xffffffff): number => {
  let crc = initial;
  for (const byte of data) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return crc >>> 0;
};

const dosDateTime = (date: Date) => {
  const time = ((date.getHours() & 0x1f) << 11) |
      ((date.getMinutes() & 0x3f) << 5) |
      (Math.floor(date.getSeconds() / 2) & 0x1f);
  const day = (((date.getFullYear() - 1980) & 0x7f) << 9) |
      (((date.getMonth() + 1) & 0x0f) << 5) |
      (date.getDate() & 0x1f);
  return {time, day};
};

const u16 = (value: number) => {
  const b = Buffer.alloc(2);
  b.writeUInt16LE(value >>> 0);
  return b;
};

const u32 = (value: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value >>> 0);
  return b;
};

export class StreamingZipWriter {
  // Only the small central-directory metadata is retained; each entry's text
  // and compressed bytes are forwarded to `output` as soon as they are ready.
  // This keeps a 1000-pad export independent of the total archive size.
  private readonly output: Writable;
  private readonly entries: ZipEntry[] = [];
  private offset = 0;
  private closed = false;

  constructor(output: Writable) {
    this.output = output;
  }

  private write(buffer: Buffer): Promise<void> {
    if (this.output.destroyed) throw new Error('zip output stream closed');
    return new Promise((resolve, reject) => {
      this.output.write(buffer, (err) => err ? reject(err) : resolve());
    });
  }

  async addFile(path: string, source: Readable): Promise<void> {
    if (this.closed) throw new Error('zip writer is closed');
    if (this.entries.length >= 65535) throw new Error('ZIP archive has too many entries');
    const name = Buffer.from(path.replace(/^\/+/, ''), 'utf8');
    if (name.includes(Buffer.from('..')) || path.split('/').includes('..')) {
      throw new Error(`unsafe zip path: ${path}`);
    }
    const entryOffset = this.offset;
    const {time, day} = dosDateTime(new Date());
    const localHeader = Buffer.concat([
      u32(0x04034b50), u16(20), u16(0x0800), u16(8),
      u16(time), u16(day), u32(0), u32(0), u32(0),
      u16(name.length), u16(0), name,
    ]);
    await this.write(localHeader);
    this.offset += localHeader.length;

    let runningCrc = 0xffffffff;
    let uncompressedSize = 0;
    let compressedSize = 0;
    const deflate = createDeflateRaw({level: 6});
    const compressed = new Readable({
      read() {},
    });
    deflate.on('data', (chunk: Buffer) => compressed.push(chunk));
    deflate.on('error', (err) => compressed.destroy(err));
    deflate.on('end', () => compressed.push(null));

    const drain = async () => {
      for await (const chunk of compressed) {
        const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        await this.write(buffer);
        compressedSize += buffer.length;
        this.offset += buffer.length;
      }
    };
    const drainPromise = drain();

    for await (const chunk of source) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      runningCrc = crc32(buffer, runningCrc);
      uncompressedSize += buffer.length;
      if (!deflate.write(buffer)) {
        await new Promise<void>((resolve) => deflate.once('drain', resolve));
      }
    }
    deflate.end();
    await drainPromise;
    const finalCrc = (~runningCrc) >>> 0;

    const descriptor = Buffer.concat([
      u32(0x08074b50), u32(finalCrc),
      u32(compressedSize), u32(uncompressedSize),
    ]);
    await this.write(descriptor);
    this.offset += descriptor.length;
    this.entries.push({
      path: name.toString('utf8'), crc: finalCrc,
      compressedSize, uncompressedSize, offset: entryOffset,
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const centralOffset = this.offset;
    const centralChunks: Buffer[] = [];
    for (const entry of this.entries) {
      const name = Buffer.from(entry.path, 'utf8');
      const {time, day} = dosDateTime(new Date());
      centralChunks.push(Buffer.concat([
        u32(0x02014b50), u16(20), u16(20), u16(0x0800), u16(8),
        u16(time), u16(day), u32(entry.crc),
        u32(entry.compressedSize), u32(entry.uncompressedSize),
        u16(name.length), u16(0), u16(0), u16(0), u16(0),
        u32(0), u32(entry.offset), name,
      ]));
    }
    const central = Buffer.concat(centralChunks);
    await this.write(central);
    const end = Buffer.concat([
      u32(0x06054b50), u16(0), u16(0),
      u16(this.entries.length), u16(this.entries.length),
      u32(central.length), u32(centralOffset), u16(0),
    ]);
    await this.write(end);
    await new Promise<void>((resolve, reject) => {
      this.output.end((err?: Error | null) => err ? reject(err) : resolve());
    });
  }
}

// Small helper for callers that already have a complete buffer. It keeps the
// same streaming boundary so callers do not need a ZIP-specific code path.
export const bufferToReadable = (buffer: Buffer | string): Readable =>
    Readable.from([Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer)]);

