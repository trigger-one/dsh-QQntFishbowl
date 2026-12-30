/**
 * Validate a diagnostic image path before it is read by the management API.
 *
 * The panel is authenticated by DSH, but `imagePath` is still an arbitrary
 * local-file read primitive if left unchecked. Accept only regular files whose
 * real path stays inside the active data root, or inside the system temp dir
 * with the driver's own screenshot prefix.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PROJECT_NAME } from './identity.js';

export const DEFAULT_IMAGE_MAX_BYTES = 50 * 1024 * 1024;

export class ImagePathError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ImagePathError';
    this.code = 'IMAGE_PATH_REJECTED';
  }
}

function inside(real, root) {
  const rel = path.relative(root, real);
  if (!rel) return true;
  return rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

function realDirectory(input) {
  if (!input) return '';
  try {
    const real = fs.realpathSync.native(path.resolve(String(input)));
    return fs.statSync(real).isDirectory() ? real : '';
  } catch {
    return '';
  }
}

/**
 * @param {unknown} input caller supplied path
 * @param {{rootDir?: string, tempDir?: string, maxBytes?: number}} options
 * @returns {{path: string, name: string, size: number}}
 */
export function resolveAllowedImagePath(input, options = {}) {
  if (typeof input !== 'string' || !input.trim()) {
    throw new ImagePathError('没有指定 imagePath，或路径不是字符串');
  }
  const raw = input.trim();
  if (raw.includes('\0')) throw new ImagePathError('图片路径非法');
  // Reject UNC/device paths before touching the filesystem: resolving them can
  // trigger an outbound SMB lookup on Windows.
  if (/^(?:\\\\|\/\/)/.test(raw)) throw new ImagePathError('不接受 UNC 或设备路径');
  if (!path.isAbsolute(raw)) throw new ImagePathError('图片路径必须是绝对路径');
  if (!/^[A-Za-z]:[\\/]/.test(raw) && process.platform === 'win32') {
    throw new ImagePathError('图片路径非法');
  }
  const drive = /^[A-Za-z]:/.exec(raw);
  const rest = drive ? raw.slice(2) : raw;
  if (rest.includes(':')) throw new ImagePathError('不接受 NTFS 备用数据流或其他设备路径');
  if (/^[A-Za-z]:[\\/]/.test(raw) && /(?:^|[\\/])(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\.[^\\/]*)?$/i.test(path.basename(raw))) {
    throw new ImagePathError('不接受设备文件名');
  }

  const candidate = path.resolve(raw);
  let real;
  try {
    real = fs.realpathSync.native(candidate);
  } catch {
    throw new ImagePathError('图片文件不存在或路径无法解析');
  }
  let stat;
  try {
    stat = fs.statSync(real);
  } catch {
    throw new ImagePathError('图片文件无法读取');
  }
  if (!stat.isFile()) throw new ImagePathError('imagePath 必须指向普通文件');
  const maxBytes = Number(options.maxBytes) > 0 ? Number(options.maxBytes) : DEFAULT_IMAGE_MAX_BYTES;
  if (stat.size <= 0) throw new ImagePathError('图片文件为空');
  if (stat.size > maxBytes) throw new ImagePathError(`图片文件超过大小上限（${maxBytes} 字节）`);

  const rootDir = realDirectory(options.rootDir);
  const tempDir = realDirectory(options.tempDir ?? os.tmpdir());
  const inRoot = Boolean(rootDir && inside(real, rootDir));
  const inDriverTemp = Boolean(
    tempDir
      && inside(real, tempDir)
      && path.basename(candidate).startsWith(`${PROJECT_NAME}-`),
  );
  if (!inRoot && !inDriverTemp) {
    throw new ImagePathError('图片路径不在允许读取的目录内');
  }
  return { path: real, name: path.basename(real), size: stat.size };
}
