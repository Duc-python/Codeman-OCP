/**
 * Tiny synthetic executable headers for the Rust sidecar compatibility tests.
 *
 * The parser only looks at the magic, byte order and machine/arch fields, so a
 * few dozen bytes are enough; nothing here is runnable. `writeHeaderFixture`
 * still sets the executable bit because auto-activation checks it before the
 * header on POSIX.
 */
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type FixtureArch = 'x64' | 'arm64' | 'ia32';

const ELF_MACHINE: Record<FixtureArch, number> = { ia32: 3, x64: 62, arm64: 183 };
const MACH_CPU: Record<FixtureArch, number> = { ia32: 7, x64: 0x01000007, arm64: 0x0100000c };
const PE_MACHINE: Record<FixtureArch, number> = { ia32: 0x014c, x64: 0x8664, arm64: 0xaa64 };

/** An ELF header for Linux, 64-bit, little- or big-endian. */
export function elfHeader(arch: FixtureArch, bigEndian = false): Buffer {
  const buffer = Buffer.alloc(64);
  buffer.set([0x7f, 0x45, 0x4c, 0x46, 2, bigEndian ? 2 : 1, 1], 0);
  if (bigEndian) buffer.writeUInt16BE(ELF_MACHINE[arch], 18);
  else buffer.writeUInt16LE(ELF_MACHINE[arch], 18);
  return buffer;
}

/** A thin 64-bit little-endian Mach-O header for macOS. */
export function machOHeader(arch: FixtureArch): Buffer {
  const buffer = Buffer.alloc(32);
  buffer.writeUInt32BE(0xcffaedfe, 0); // CF FA ED FE: little-endian 64-bit magic
  buffer.writeUInt32LE(MACH_CPU[arch], 4);
  return buffer;
}

/** A universal/fat Mach-O with one table entry per supplied architecture. */
export function fatMachOHeader(archs: FixtureArch[]): Buffer {
  const buffer = Buffer.alloc(8 + archs.length * 20);
  buffer.writeUInt32BE(0xcafebabe, 0);
  buffer.writeUInt32BE(archs.length, 4);
  archs.forEach((arch, index) => {
    const offset = 8 + index * 20;
    buffer.writeUInt32BE(MACH_CPU[arch], offset);
    buffer.writeUInt32BE(0, offset + 4);
    buffer.writeUInt32BE(0x1000 + index * 0x1000, offset + 8);
    buffer.writeUInt32BE(0x1000, offset + 12);
    buffer.writeUInt32BE(12, offset + 16);
  });
  return buffer;
}

/** A PE/COFF header for Windows with the machine field at `e_lfanew + 4`. */
export function peHeader(arch: FixtureArch): Buffer {
  const buffer = Buffer.alloc(0x100);
  buffer.write('MZ', 0);
  buffer.writeUInt32LE(0x80, 0x3c);
  buffer.writeUInt32BE(0x50450000, 0x80); // PE\0\0
  buffer.writeUInt16LE(PE_MACHINE[arch], 0x84);
  return buffer;
}

/** Write a fixture and make it executable where the platform has that concept. */
export function writeHeaderFixture(directory: string, name: string, bytes: Buffer): string {
  const file = join(directory, name);
  writeFileSync(file, bytes);
  if (process.platform !== 'win32') chmodSync(file, 0o755);
  return file;
}

/** A header that names the running platform and architecture. */
export function currentPlatformHeader(): Buffer {
  const arch: FixtureArch = process.arch === 'arm64' ? 'arm64' : process.arch === 'ia32' ? 'ia32' : 'x64';
  if (process.platform === 'darwin') return machOHeader(arch);
  if (process.platform === 'win32') return peHeader(arch);
  return elfHeader(arch);
}
