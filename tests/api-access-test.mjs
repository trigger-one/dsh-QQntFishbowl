/**
 * Management API access hardening (M14/A06):
 * - imagePath accepts only real files under the active data root or the
 *   driver screenshot prefix in the system temp directory;
 * - traversal, UNC, device, ADS, directories and oversize files are rejected;
 * - the DSH route declares auth and checks the owner peer.
 * Run: node api-access-test.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveAllowedImagePath, ImagePathError, DEFAULT_IMAGE_MAX_BYTES } from '../lib/image-path.js';

let pass = 0;
let fail = 0;
const check = (name, ok, detail = '') => {
  if (ok) {
    pass += 1;
    console.log(`PASS ${name}`);
  } else {
    fail += 1;
    console.log(`FAIL ${name}${detail ? ` -> ${detail}` : ''}`);
  }
};
const rejects = (name, input, options = {}) => {
  let got = null;
  try {
    resolveAllowedImagePath(input, options);
  } catch (error) {
    got = error;
  }
  check(name, got instanceof ImagePathError, got ? String(got.message) : 'accepted');
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-api-access-'));
try {
  const root = path.join(tmp, 'data');
  const other = path.join(tmp, 'data2');
  fs.mkdirSync(root, { recursive: true });
  fs.mkdirSync(other, { recursive: true });
  const allowed = path.join(root, 'good.png');
  fs.writeFileSync(allowed, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  const outside = path.join(other, 'outside.png');
  fs.writeFileSync(outside, Buffer.from('outside'));
  const driverTemp = path.join(os.tmpdir(), `dsh-QQntFishbowl-test-${process.pid}.png`);
  fs.writeFileSync(driverTemp, Buffer.from('temp'));
  try {
    const got = resolveAllowedImagePath(allowed, { rootDir: root });
    check('data root image accepted', got.path === fs.realpathSync.native(allowed) && got.name === 'good.png' && got.size === 4);
    const gotTemp = resolveAllowedImagePath(driverTemp, { rootDir: root });
    check('driver temp screenshot accepted', gotTemp.name === path.basename(driverTemp));
    rejects('outside data root rejected', outside, { rootDir: root });
    rejects('sibling share-prefix directory rejected', outside, { rootDir: root });
    rejects('relative path rejected', 'good.png', { rootDir: root });
    rejects('traversal rejected', path.join(root, '..', 'data2', 'outside.png'), { rootDir: root });
    rejects('UNC road rejected before lookup', '\\\\server\\share\\a.png', { rootDir: root });
    rejects('extended device path rejected', '\\\\?\\C:\\Windows\\win.ini', { rootDir: root });
    rejects('ADS stream rejected', `${allowed}:stream`, { rootDir: root });
    rejects('directory rejected', root, { rootDir: root });
    rejects('missing file rejected', path.join(root, 'missing.png'), { rootDir: root });
    rejects('empty path rejected', '  ', { rootDir: root });
    rejects('non-string rejected', { path: allowed }, { rootDir: root });
    fs.writeFileSync(path.join(root, 'empty.png'), '');
    rejects('empty file rejected', path.join(root, 'empty.png'), { rootDir: root });
    fs.writeFileSync(path.join(root, 'big.png'), Buffer.alloc(20));
    rejects('over size limit rejected', path.join(root, 'big.png'), { rootDir: root, maxBytes: 10 });
    check('default max is 50 MiB', DEFAULT_IMAGE_MAX_BYTES === 50 * 1024 * 1024);
    const tempWithoutPrefix = path.join(os.tmpdir(), `other-${process.pid}.png`);
    fs.writeFileSync(tempWithoutPrefix, 'temp');
    rejects('temp file without driver prefix rejected', tempWithoutPrefix, { rootDir: root });
    try { fs.unlinkSync(tempWithoutPrefix); } catch {}
  } finally {
    try { fs.unlinkSync(driverTemp); } catch {}
  }

  const indexSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
  check('route explicitly requires DSH auth', /auth:\s*['"]required['"]/.test(indexSource));
  check('route checks owner peer', /peer\.principal\?\.kind\s*!==\s*['"]owner['"]|peer\.principal\?\.kind\s*===\s*['"]owner['"]/.test(indexSource));
  check('vision-test uses whitelist resolver', indexSource.includes('resolveAllowedImagePath(file, { rootDir })'));
  check('simulate resolves image once', indexSource.includes('resolvedImagePath = resolveAllowedImagePath'));
  check('origin check uses request Host', indexSource.includes('const requestHost = request.headers.get(\'host\') || url.host'));
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`api-access-test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
