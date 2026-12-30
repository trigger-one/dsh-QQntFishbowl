/**
 * M09/A21：旧实例释放顺序与迁移闸门回归。
 *
 * 重点：
 *   1. apply 必须等待旧实例 release/dispose 完成后才进入迁移；
 *   2. release 超时/拒绝时 migrationBlocked=true，启动迁移被跳过；
 *   3. 旧实例对象既有 dispose 又有 release 时优先 release；
 *   4. 源码层固定“先 release、后迁移”和“实例暴露 release”的契约。
 */
import fs from 'node:fs';
import { releasePreviousInstance } from '../index.js';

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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const original = globalThis.__dshQQntFishbowlInstance;

try {
  /* 1) release 优先于 dispose，且必须等它完成。 */
  {
    let released = false;
    let disposed = false;
    let captured = null;
    globalThis.__dshQQntFishbowlInstance = {
      dispose: () => {
        disposed = true;
      },
      release: async (reason, timeoutMs) => {
        captured = { reason, timeoutMs };
        await sleep(25);
        released = true;
        return { ok: true };
      },
    };
    const result = await releasePreviousInstance({ timeoutMs: 500 });
    check('release 被优先调用并等待完成', released === true && disposed === false, JSON.stringify({ released, disposed }));
    check('release 收到重载原因与超时', captured?.reason === '插件重载' && captured?.timeoutMs === 500, JSON.stringify(captured));
    check('成功释放后不阻止迁移', result.ok === true && result.migrationBlocked === false);
    check('释放后清空旧实例引用', globalThis.__dshQQntFishbowlInstance === null);
  }

  /* 2) 旧实例只有 dispose 时也能等待。 */
  {
    let done = false;
    globalThis.__dshQQntFishbowlInstance = {
      dispose: async () => {
        await sleep(10);
        done = true;
      },
    };
    const result = await releasePreviousInstance({ timeoutMs: 500 });
    check('仅有 dispose 的旧实例被等待', done === true && result.ok === true && result.hadPrevious === true);
  }

  /* 3) release 明确报告未排空 -> 阻止迁移。 */
  {
    globalThis.__dshQQntFishbowlInstance = {
      release: async () => ({ ok: false, error: '还有回合未结束' }),
    };
    const result = await releasePreviousInstance({ timeoutMs: 500 });
    check('release 报告未排空时阻止迁移', result.ok === false && result.migrationBlocked === true, JSON.stringify(result));
  }

  /* 4) release 永不结束时超时并阻止迁移。 */
  {
    globalThis.__dshQQntFishbowlInstance = {
      release: () => new Promise(() => {}),
    };
    const started = Date.now();
    const result = await releasePreviousInstance({ timeoutMs: 60 });
    const elapsed = Date.now() - started;
    check('release 卡死时超时并阻止迁移', result.ok === false && result.timeout === true && result.migrationBlocked === true, JSON.stringify(result));
    check('超时有界（不会无限等待）', elapsed < 1500, `elapsed=${elapsed}`);
  }

  /* 5) release 抛错也不让 apply 崩溃，但必须阻止迁移。 */
  {
    globalThis.__dshQQntFishbowlInstance = {
      release: async () => {
        throw new Error('boom');
      },
    };
    const result = await releasePreviousInstance({ timeoutMs: 500 });
    check('release 拒绝时迁移被阻止', result.ok === false && result.migrationBlocked === true, JSON.stringify(result));
  }

  /* 6) 没有旧实例时直接允许。 */
  {
    globalThis.__dshQQntFishbowlInstance = undefined;
    const result = await releasePreviousInstance({ timeoutMs: 50 });
    check('无旧实例时正常启动', result.ok === true && result.hadPrevious === false && result.migrationBlocked === false);
  }

  /* 7) 源码顺序与实例契约。 */
  {
    const source = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8');
    const applyAt = source.indexOf('export async function apply');
    const releaseCall = source.indexOf('await releasePreviousInstance()');
    const applyInnerCall = source.indexOf('return applyInner(ctx, pluginConfig, { release })');
    const migrateAfter = source.indexOf('migrateRenamedDataDir({ bases: pluginDataBases(), log: migrationLog })');
    check('apply 为 async 并先 await release 再进入 applyInner', applyAt >= 0 && releaseCall > applyAt && applyInnerCall > releaseCall);
    check('启动迁移位于 applyInner 且受 migrationBlocked 保护', migrateAfter > applyInnerCall && /if \(migrationBlocked\)/.test(source.slice(applyInnerCall, migrateAfter)));
    check('实例对象暴露 release', /__dshQQntFishbowlInstance = \{ dispose: disposeAll, release: releaseForReload \}/.test(source));
    check('applyInner 内不再先迁移后 dispose 旧实例', !/globalThis\.__dshQQntFishbowlInstance\?\.dispose\)/.test(source));
    check(
      '数据根迁移走 applyDataRootMigration（全新目录，无 merge/overwrite），并携带可用 extras 计划',
      /applyDataRootMigration\(\{[\s\S]{0,500}?sourceDir,[\s\S]{0,500}?featureDirs:\s*featurePlan\.items\.map/.test(source),
    );
    check('数据根迁移在触碰目标与断开前先拒绝进行中的回合', /if \(engine\.hasOpenTurns\(\)\)[\s\S]{0,240}assertWritable\(targetRoot\)/.test(source));
    check('数据根迁移后更新 SessionChat.cwd', /const nextCwd = path\.join\(targetRoot, 'workspace'\)[\s\S]{0,160}sessionChat\.cwd = nextCwd/.test(source));
    check('旧 workspace 删除受 migrationBlocked 保护', /const migrateWorkspacesOnce[\s\S]{0,220}if \(migrationBlocked\) return Promise\.resolve\(\[\]\)/.test(source));
  }
} finally {
  globalThis.__dshQQntFishbowlInstance = original;
}

console.log(`migration-release-test: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
