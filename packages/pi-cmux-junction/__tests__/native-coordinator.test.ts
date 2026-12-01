import { constants } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import { resolveNativeCoordinator } from '../extensions/cmux-junction/native-coordinator.js';
import { validateBinary } from '../scripts/native-package.mjs';

describe('native coordinator selection', () => {
  it.each([
    ['darwin', 'arm64'],
    ['darwin', 'x64'],
    ['linux', 'arm64'],
    ['linux', 'x64'],
  ])('selects the packaged %s-%s binary with no external lookup', (platform, arch) => {
    const access = vi.fn();
    const path = `/installed package/native/bin/${platform}-${arch}/pi-junction-coordinator`;
    expect(
      resolveNativeCoordinator({ platform, arch, packageDirectory: '/installed package', access }),
    ).toEqual({ ok: true, path });
    expect(access).toHaveBeenCalledExactlyOnceWith(path, constants.X_OK);
  });

  it('reports an actionable missing or non-executable binary without a fallback', () => {
    const result = resolveNativeCoordinator({
      platform: 'darwin',
      arch: 'arm64',
      packageDirectory: '/source',
      access: () => {
        throw new Error('ENOENT');
      },
    });
    expect(result).toMatchObject({ ok: false });
    if (result.ok) throw new Error('expected unavailable');
    expect(result.message).toContain('darwin-arm64');
    expect(result.message).toContain('pnpm build:native');
    expect(result).not.toHaveProperty('path');
  });

  it('rejects an unsupported platform before probing the filesystem', () => {
    const access = vi.fn();
    expect(resolveNativeCoordinator({ platform: 'win32', arch: 'x64', access })).toMatchObject({
      ok: false,
    });
    expect(access).not.toHaveBeenCalled();
  });
});

describe('native package architecture checks', () => {
  it('rejects an ELF file placed in a macOS release directory', () => {
    const elf = Buffer.alloc(64);
    elf.set([0x7f, 0x45, 0x4c, 0x46, 2, 1]);
    elf.writeUInt16LE(62, 18);
    expect(() => validateBinary(elf, 'x86_64-unknown-linux-gnu')).not.toThrow();
    expect(() => validateBinary(elf, 'x86_64-apple-darwin')).toThrow('darwin-x64');
  });

  it('rejects a Mach-O binary for the wrong CPU', () => {
    const macho = Buffer.alloc(32);
    macho.writeUInt32LE(0xfeedfacf, 0);
    macho.writeUInt32LE(0x0100000c, 4);
    expect(() => validateBinary(macho, 'aarch64-apple-darwin')).not.toThrow();
    expect(() => validateBinary(macho, 'x86_64-apple-darwin')).toThrow('darwin-x64');
  });

  it('rejects a truncated binary without reading beyond the buffer', () => {
    expect(() => validateBinary(Buffer.alloc(3), 'aarch64-apple-darwin')).toThrow('darwin-arm64');
  });
});
