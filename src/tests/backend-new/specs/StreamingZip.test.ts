import {describe, expect, it} from 'vitest';
import {Writable} from 'node:stream';
import {inflateRawSync} from 'node:zlib';
import {StreamingZipWriter, bufferToReadable} from '../../../node/utils/StreamingZip';

class ArrayWritable extends Writable {
  readonly chunks: Buffer[] = [];

  _write(chunk: Buffer, _encoding: BufferEncoding, callback: (error?: Error | null) => void) {
    this.chunks.push(chunk);
    callback();
  }
}

const readUInt16 = (buffer: Buffer, offset: number) => buffer.readUInt16LE(offset);
const readUInt32 = (buffer: Buffer, offset: number) => buffer.readUInt32LE(offset);

describe('StreamingZipWriter', () => {
it('emits a valid data descriptor ZIP', async () => {
  const output = new ArrayWritable();
  const zip = new StreamingZipWriter(output);
  await zip.addFile('a.txt', bufferToReadable('first'));
  await zip.addFile('nested/b.txt', bufferToReadable('second'));
  await zip.close();

  const archive = Buffer.concat(output.chunks);
  expect(readUInt32(archive, 0)).toBe(0x04034b50);
  const nameLength = readUInt16(archive, 26);
  const extraLength = readUInt16(archive, 28);
  const name = archive.subarray(30, 30 + nameLength).toString('utf8');
  const dataStart = 30 + nameLength + extraLength;
  const descriptorOffset = archive.indexOf(Buffer.from([0x50, 0x4b, 0x07, 0x08]), dataStart);
  const compressedSize = readUInt32(archive, descriptorOffset + 8);
  const decompressed = inflateRawSync(archive.subarray(dataStart, descriptorOffset));
  expect(name).toBe('a.txt');
  expect(decompressed.toString('utf8')).toBe('first');
  expect(readUInt32(archive, descriptorOffset)).toBe(0x08074b50);

  const centralOffset = archive.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  const endOffset = archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  expect(centralOffset).toBeGreaterThan(0);
  expect(endOffset).toBeGreaterThan(centralOffset);
  expect(readUInt16(archive, endOffset + 10)).toBe(2);
  expect(readUInt32(archive, endOffset + 12)).toBe(endOffset - centralOffset);
  expect(readUInt32(archive, endOffset + 16)).toBe(centralOffset);
});

it('handles 1000 entries without retaining the full archive', async () => {
  const output = new ArrayWritable();
  const zip = new StreamingZipWriter(output);
  const start = performance.now();
  const gc = (globalThis as typeof globalThis & {gc?: () => void}).gc;
  gc?.();
  const heapBefore = process.memoryUsage().heapUsed;
  for (let i = 0; i < 1000; i++) {
    await zip.addFile(`pads/${i}.txt`, bufferToReadable(`pad ${i}\n`.repeat(20)));
  }
  await zip.close();
  gc?.();
  const heapGrowth = process.memoryUsage().heapUsed - heapBefore;
  const archive = Buffer.concat(output.chunks);
  expect(performance.now() - start).toBeLessThan(60_000);
  expect(archive.length).toBeGreaterThan(1000);
  if (gc) expect(heapGrowth).toBeLessThan(256 * 1024 * 1024);
  expect(readUInt16(archive, archive.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06])) + 10)).toBe(1000);
});
});
