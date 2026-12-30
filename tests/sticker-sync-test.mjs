/**
 * Sticker library membership: the panel decides *what is in the account*, the emoji folder only
 * supplies artwork. These checks mirror the 2026-11-27 mismatch (51 files on disk, 38 panel
 * cells) so a regression cannot silently re-inflate the library with deleted favourites.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fpDistance, selectLibraryItems, syncStickerLibrary } from '../lib/sticker-sync.js';

let passed = 0;
let failed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${error?.message ?? error}`);
  }
};

/** A 16x16 greyscale fingerprint whose content is driven by `seed` (0..4 give distinct shapes). */
const makeFp = (seed) => {
  const bytes = Buffer.alloc(256);
  for (let i = 0; i < 256; i += 1) {
    const x = i % 16;
    const y = Math.floor(i / 16);
    if (seed === 0) bytes[i] = (x * 16 + y) % 256;
    else if (seed === 1) bytes[i] = (255 - ((x * 8 + y * 5) % 256));
    else if (seed === 2) bytes[i] = x % 2 ? 220 : 30;
    else if (seed === 3) bytes[i] = y % 2 ? 200 : 40;
    else bytes[i] = 128;
  }
  return bytes.toString('base64');
};

const folder = (hash, seed) => ({ id: hash, file: `${hash}.jpg`, bytes: 1024, mtime: 'm', fp: makeFp(seed) });

test('not authoritative: keeps every folder file (never shrinks the library)', () => {
  const folderItems = [folder('aaa', 0), folder('bbb', 1), folder('ccc', 2)];
  const result = selectLibraryItems({ folderItems, panelCells: [{ title: '甲', fp: makeFp(0) }], authoritative: false });
  assert.equal(result.items.length, 3);
  assert.equal(result.dropped, 0);
  assert.equal(result.authoritative, false);
});

test('authoritative panel: drops files that are no longer favourites', () => {
  const folderItems = [folder('aaa', 0), folder('bbb', 1), folder('ccc', 2)];
  const panelCells = [{ title: '甲', fp: makeFp(0) }, { title: '乙', fp: makeFp(1) }];
  const result = selectLibraryItems({ folderItems, panelCells, authoritative: true });
  assert.deepEqual(result.items.map((item) => item.hash), ['aaa', 'bbb']);
  assert.equal(result.dropped, 1);
  assert.equal(result.matched, 2);
  assert.equal(result.unmatchedCells.length, 0);
});

test('matched item keeps the folder artwork and the panel title', () => {
  const folderItems = [folder('abc123', 0)];
  const result = selectLibraryItems({ folderItems, panelCells: [{ title: '摸鱼', fp: makeFp(0) }], authoritative: true });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].hash, 'abc123');
  assert.equal(result.items[0].file, 'abc123.jpg');
  assert.equal(result.items[0].title, '摸鱼');
});

test('panel cell without artwork still belongs to the account', () => {
  const folderItems = [folder('aaa', 0)];
  const panelCells = [{ title: '甲', fp: makeFp(0) }, { title: '只面板有', fp: makeFp(4) }];
  const result = selectLibraryItems({ folderItems, panelCells, authoritative: true });
  assert.equal(result.items.length, 2);
  const panelOnly = result.items.find((item) => item.title === '只面板有');
  assert.ok(panelOnly, '面板独有的表情要保留');
  assert.equal(panelOnly.file, '');
  assert.ok(panelOnly.hash.startsWith('panel:'));
  assert.equal(result.unmatchedCells.length, 1);
  assert.equal(result.matched, 1);
});

test('one disk file cannot be claimed twice', () => {
  const folderItems = [folder('only', 0)];
  const panelCells = [{ title: '甲', fp: makeFp(0) }, { title: '甲二', fp: makeFp(0) }];
  const result = selectLibraryItems({ folderItems, panelCells, authoritative: true });
  const fromDisk = result.items.filter((item) => item.file);
  assert.equal(fromDisk.length, 1);
  assert.equal(result.items.length, 2);
});

test('empty or junk panel cells are ignored', () => {
  const folderItems = [folder('aaa', 0)];
  const result = selectLibraryItems({
    folderItems,
    panelCells: [null, {}, { title: '', fp: '' }, { title: '甲', fp: '' }],
    authoritative: true,
  });
  assert.deepEqual(result.items, []);
});

test('fingerprints beyond maxFp do not count as the same artwork', () => {
  const far = makeFp(2);
  const close = makeFp(0);
  assert.ok(fpDistance(far, close) > 60, '测试前提：两张指纹要足够远');
  const result = selectLibraryItems({
    folderItems: [folder('aaa', 0)],
    panelCells: [{ title: '甲', fp: far }],
    authoritative: true,
  });
  assert.equal(result.items.length, 1);
  assert.equal(result.items[0].file, '', '远到不像，就只能算面板独有');
  assert.equal(result.unmatchedCells.length, 1);
});

test('identical fingerprints are distance 0', () => {
  assert.equal(fpDistance(makeFp(0), makeFp(0)), 0);
});

test('hashes are lower-cased so the folder case cannot duplicate an entry', () => {
  const folderItems = [{ id: 'ABCDEF', file: 'ABCDEF.jpg', fp: makeFp(0) }];
  const result = selectLibraryItems({ folderItems, panelCells: [{ title: '甲', fp: makeFp(0) }], authoritative: true });
  assert.equal(result.items[0].hash, 'abcdef');
});

test('panel-only ids survive small fingerprint noise between scans', () => {
  const noisy = () => {
    const bytes = Buffer.from(makeFp(3), 'base64');
    bytes[0] = Math.min(255, bytes[0] + 2);
    bytes[80] = Math.max(0, bytes[80] - 3);
    return bytes.toString('base64');
  };
  const first = selectLibraryItems({ folderItems: [], panelCells: [{ title: '甲', fp: makeFp(3) }], authoritative: true });
  const second = selectLibraryItems({ folderItems: [], panelCells: [{ title: '甲', fp: noisy() }], authoritative: true });
  assert.equal(first.items[0].hash, second.items[0].hash, '同一条面板表情两次扫描的 id 要一样');
  assert.ok(first.items[0].hash.startsWith('panel:'));
});

test('panel-only ids differ for different artwork', () => {
  const a = selectLibraryItems({ folderItems: [], panelCells: [{ title: '甲', fp: makeFp(1) }], authoritative: true });
  const b = selectLibraryItems({ folderItems: [], panelCells: [{ title: '乙', fp: makeFp(2) }], authoritative: true });
  assert.notEqual(a.items[0].hash, b.items[0].hash);
});

const testAsync = async (name, fn) => {
  try {
    await fn();
    passed += 1;
    console.log(`ok   ${name}`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${name}\n     ${error?.message ?? error}`);
  }
};

const syncFixture = (folderItems, panelScan) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-QQntFishbowl-sticker-sync-'));
  const items = folderItems.map((item) => ({ ...item, hash: item.id, title: '旧标题' }));
  const store = {
    dir,
    items,
    listStickers() { return this.items; },
    syncStickers(next, nextDir) {
      const added = Math.max(0, next.length - this.items.length);
      this.items = next;
      this.dir = nextDir;
      return { total: next.length, added };
    },
  };
  const client = {
    async scanEmoji() { return { dir, total: folderItems.length, items: folderItems }; },
    async listStickers() {
      if (panelScan instanceof Error) throw panelScan;
      return panelScan;
    },
  };
  return { dir, store, client };
};

await testAsync('panel cells without fp/title are not authoritative and keep the old library', async () => {
  const folderItems = [folder('aaa', 0), folder('bbb', 1), folder('ccc', 2)];
  const { dir, store, client } = syncFixture(folderItems, {
    panel: 5,
    partial: 0,
    items: [
      { title: '甲', fp: makeFp(0) }, { title: '乙', fp: makeFp(1) }, { title: '丙', fp: makeFp(2) },
      { title: '', fp: '' }, { title: '读不到图', fp: '' },
    ],
  });
  const logs = [];
  const result = await syncStickerLibrary({ client, store, log: (level, msg) => logs.push(`${level}:${msg}`) });
  assert.equal(result.authoritative, false);
  assert.equal(result.panel, 5);
  assert.equal(result.usable, 3);
  assert.equal(result.partial, 2);
  assert.deepEqual(store.items.map((item) => item.hash), ['aaa', 'bbb', 'ccc']);
  assert.equal(result.dropped, 0);
  assert.match(logs.find((line) => line.startsWith('warn:')) ?? '', /面板扫描不完整/);
  fs.rmSync(dir, { recursive: true, force: true });
});

await testAsync('driver-reported partial scan keeps every old item', async () => {
  const folderItems = [folder('aaa', 0), folder('bbb', 1), folder('ccc', 2)];
  const { dir, store, client } = syncFixture(folderItems, {
    panel: 3,
    partial: 1,
    items: [{ title: '甲', fp: makeFp(0) }, { title: '乙', fp: makeFp(1) }, { title: '丙', fp: makeFp(2) }],
  });
  const result = await syncStickerLibrary({ client, store });
  assert.equal(result.authoritative, false);
  assert.equal(result.partial, 1);
  assert.deepEqual(store.items.map((item) => item.hash), ['aaa', 'bbb', 'ccc']);
  fs.rmSync(dir, { recursive: true, force: true });
});

await testAsync('panel failure or zero cells never shrinks the library', async () => {
  const folderItems = [folder('aaa', 0), folder('bbb', 1)];
  for (const panelScan of [new Error('panel closed'), { panel: 0, partial: 0, items: [] }]) {
    const { dir, store, client } = syncFixture(folderItems, panelScan);
    const result = await syncStickerLibrary({ client, store });
    assert.equal(result.authoritative, false);
    assert.equal(result.dropped, 0);
    assert.deepEqual(store.items.map((item) => item.hash), ['aaa', 'bbb']);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await testAsync('clean complete panel still drops unfavourited files', async () => {
  const folderItems = [folder('aaa', 0), folder('bbb', 1), folder('ccc', 2)];
  const { dir, store, client } = syncFixture(folderItems, {
    panel: 2,
    partial: 0,
    items: [{ title: '甲', fp: makeFp(0) }, { title: '乙', fp: makeFp(1) }],
  });
  const result = await syncStickerLibrary({ client, store });
  assert.equal(result.authoritative, true);
  assert.equal(result.dropped, 1);
  assert.equal(result.merged.total, 2);
  assert.deepEqual(store.items.map((item) => item.hash), ['aaa', 'bbb']);
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(`\n${failed === 0 ? 'ALL PASS' : 'FAILED'} ${passed} passed, ${failed} failed`);
if (failed) process.exitCode = 1;
