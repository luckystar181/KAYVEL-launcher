import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, readFile, readdir, link, symlink, lstat, rename } from 'node:fs/promises';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { migrateLegacyInstance, LEGACY_INSTANCE } from '../dist/main/instance-migration.js';
import { instancePath } from '../dist/main/prepare-instance.js';
import { acquireGameDirectoryLock } from '../dist/main/installer.js';
import { applyGameDefaults } from '../dist/main/game-defaults.js';
import { optionalModsMarker, SWITCHABLE_MODS, inspectOptionalMod } from '../dist/main/optional-mod-files.js';
import { withDownloadSignal, cancelDownload } from '../dist/main/download-session.js';

const stopped = async () => {};
async function put(root, path, bytes) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), bytes, { flag: 'wx' });
}
async function fixture({ legacy = true } = {}) {
  const userData = await mkdtemp(join(process.env.KAYVEL_TEST_TMPDIR ?? tmpdir(), 'kayvel-migration-'));
  const root = instancePath(userData);
  const source = join(userData, 'instances', LEGACY_INSTANCE);
  await mkdir(join(root, '.kayvel'), { recursive: true });
  if (legacy) await mkdir(source);
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const key = publicKey.export({ type: 'spki', format: 'pem' });
  const paths = ['resourcepacks/managed.zip', ...SWITCHABLE_MODS.map(mod => mod.path)];
  const files = paths.map(path => ({ path, size: 7, sha256: createHash('sha256').update('managed').digest('hex'), url: 'https://github.com/example/pack/releases/download/v0.2.11-v3S/' + path.split('/').pop() }));
  for (const path of paths) await put(root, path, 'managed');
  const bytes = Buffer.from(JSON.stringify({ schemaVersion: 1, buildVersion: 'v0.2.11-v3S', minecraftVersion: '1.21.1', neoforgeVersion: '21.1.268', files }));
  await put(root, '.kayvel/signed-manifest.json', JSON.stringify({ bytes: bytes.toString('base64'), signature: sign(null, bytes, privateKey).toString('base64') }));
  await put(root, '.kayvel/optional-mods-managed.json', optionalModsMarker(bytes));
  return { userData, source, root, key, files };
}

test('NF252 migration copies personal data and completed defaults, preserves originals and managed NF268 files', async () => {
  const f = await fixture();
  await mkdir(join(f.source, '.kayvel'));
  applyGameDefaults(f.source);
  const options = 'version:3955\nlang:en_us\nresourcePacks:["vanilla"]\nrenderDistance:7\nkey_key.freecam.toggle:key.keyboard.j\n';
  await writeFile(join(f.source, 'options.txt'), options);
  const paths = ['saves/World/level.dat', 'config/personal.toml', 'config/xaerominimap.txt', 'defaultconfigs/world.toml', 'screenshots/image.png', 'resourcepacks/personal.zip', 'schematics/my.nbt', 'xaero/map/data.bin', 'xaero/minimap/Multiplayer_example/dim%0/points.txt', 'XaeroWorldMap/Multiplayer_example/DIM0/region.zip', 'XaeroWaypoints/Multiplayer_example/dim%0/points.txt', 'XaeroWaypoints_BACKUP240807/points.txt', 'optionsof.txt', 'optionsshaders.txt'];
  for (const path of paths) await put(f.source, path, 'fictional personal ' + path);
  await mkdir(join(f.source, 'saves/empty'), { recursive: true });
  for (const path of ['mods/old.jar', 'kubejs/server_scripts/old.js', 'libraries/old.jar', '.preparation/ready.json', 'resourcepacks/managed.zip']) await put(f.source, path, 'old managed');
  await put(f.userData, 'local-profile.json', 'fictional profile');
  await put(f.source, '.kayvel/disabled-mods/' + SWITCHABLE_MODS[0].path.slice(5), 'old optional bytes are never imported');
  await migrateLegacyInstance(f.userData, f.key, () => {}, { stopped });
  assert.equal(await readFile(join(f.root, 'options.txt'), 'utf8'), options);
  applyGameDefaults(f.root);
  assert.equal(await readFile(join(f.root, 'options.txt'), 'utf8'), options, 'completed X/C defaults must not run again');
  for (const path of paths) {
    assert.equal(await readFile(join(f.root, path), 'utf8'), 'fictional personal ' + path);
    assert.deepEqual(await readFile(join(f.root, path)), await readFile(join(f.source, path)));
    assert.equal((await lstat(join(f.root, path))).nlink, 1);
  }
  assert.equal((await lstat(join(f.root, 'saves/empty'))).isDirectory(), true);
  assert.equal(await readFile(join(f.root, 'resourcepacks/managed.zip'), 'utf8'), 'managed');
  await assert.rejects(lstat(join(f.root, 'mods/old.jar')), { code: 'ENOENT' });
  await assert.rejects(lstat(join(f.root, 'kubejs/server_scripts/old.js')), { code: 'ENOENT' });
  assert.equal(await inspectOptionalMod(f.root, f.files[1]), 'disabled');
  assert.equal(await inspectOptionalMod(f.root, f.files.find(file => file.path === SWITCHABLE_MODS.find(mod => mod.id === 'irisBonk').path)), 'disabled', 'legacy Iris-off preference must also disable dependent Bonk');
  assert.equal(await readFile(join(f.userData, 'local-profile.json'), 'utf8'), 'fictional profile');
  const done = JSON.parse(await readFile(join(f.root, '.kayvel/nf252-migrated.json'), 'utf8'));
  assert.equal(await readFile(join(f.root, done.backup, 'files/options.txt'), 'utf8'), options);
  for (const path of [...paths, 'servers.dat']) assert.deepEqual(await readFile(join(f.root, done.backup, 'files', path)), await readFile(join(f.source, path)));
  assert.deepEqual(await readFile(join(f.root, 'servers.dat')), await readFile(join(f.source, 'servers.dat')));
  await writeFile(join(f.root, 'options.txt'), 'later player choice');
  await migrateLegacyInstance(f.userData, f.key, () => {}, { stopped: async () => assert.fail('completed migration must not inspect processes') });
  assert.equal(await readFile(join(f.root, 'options.txt'), 'utf8'), 'later player choice');
  assert.equal(await readFile(join(f.source, 'options.txt'), 'utf8'), options);
});

test('migration resumes with all four optional mods disabled and never imports old JAR bytes', async () => {
  const f = await fixture();
  for (const mod of SWITCHABLE_MODS) await put(f.source, '.kayvel/disabled-mods/' + mod.path.slice(5), 'untrusted old mod bytes');
  await put(f.source, 'options.txt', 'fictional options');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped, copied: () => { throw new Error('synthetic pause'); } }), /synthetic pause/);
  const journal = JSON.parse(await readFile(join(f.root, '.kayvel/nf252-migration.json'), 'utf8'));
  assert.equal(journal.disabled.length, 4);
  await migrateLegacyInstance(f.userData, f.key, () => {}, { stopped });
  for (const mod of SWITCHABLE_MODS) {
    assert.equal(await inspectOptionalMod(f.root, f.files.find(file => file.path === mod.path)), 'disabled');
    assert.equal(await readFile(join(f.root, '.kayvel/disabled-mods', mod.path.slice(5)), 'utf8'), 'managed');
    assert.equal(await readFile(join(f.source, '.kayvel/disabled-mods', mod.path.slice(5)), 'utf8'), 'untrusted old mod bytes');
  }
  assert.equal(await readFile(join(f.root, 'options.txt'), 'utf8'), 'fictional options');
});

test('new installation without NF252 records no import and does not probe processes', async () => {
  const f = await fixture({ legacy: false });
  await migrateLegacyInstance(f.userData, f.key, () => {}, { stopped: async () => assert.fail('no legacy processes needed') });
  const done = JSON.parse(await readFile(join(f.root, '.kayvel/nf252-migrated.json'), 'utf8'));
  assert.equal(done.legacyPresent, false);
  await assert.rejects(lstat(join(f.root, 'options.txt')), { code: 'ENOENT' });
});

test('interrupted migration resumes from verified snapshot without replacing files or importing changed source', async () => {
  const f = await fixture();
  await put(f.source, 'options.txt', 'original options');
  await put(f.source, 'saves/W/level.dat', 'original world');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped, copied: () => { throw new Error('simulated interruption'); } }), /simulated interruption/);
  await assert.rejects(lstat(join(f.root, '.kayvel/nf252-migrated.json')), { code: 'ENOENT' });
  await writeFile(join(f.source, 'options.txt'), 'changed legacy');
  await migrateLegacyInstance(f.userData, f.key, () => {}, { stopped });
  assert.equal(await readFile(join(f.root, 'options.txt'), 'utf8'), 'original options');
  assert.equal(await readFile(join(f.root, 'saves/W/level.dat'), 'utf8'), 'original world');
  assert.equal(await readFile(join(f.source, 'options.txt'), 'utf8'), 'changed legacy');
});

test('migration rejects existing personal destination before importing any files', async () => {
  const f = await fixture();
  await put(f.source, 'options.txt', 'legacy');
  await put(f.source, 'config/personal.toml', 'legacy config');
  await put(f.root, 'options.txt', 'existing NF268 player choice');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped }), /Перенос/);
  assert.equal(await readFile(join(f.root, 'options.txt'), 'utf8'), 'existing NF268 player choice');
  await assert.rejects(lstat(join(f.root, 'config/personal.toml')), { code: 'ENOENT' });
});

for (const kind of ['hardlink', 'junction']) test('migration rejects source ' + kind + ' without importing personal files', async () => {
  const f = await fixture();
  await put(f.source, 'options.txt', 'legacy');
  if (kind === 'hardlink') await link(join(f.source, 'options.txt'), join(f.source, 'other.txt'));
  else {
    const outside = join(f.userData, 'outside');
    await mkdir(outside);
    await put(outside, 'private.txt', 'never import');
    await symlink(outside, join(f.source, 'config'), 'junction');
  }
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped }), /Перенос/);
  await assert.rejects(lstat(join(f.root, 'options.txt')), { code: 'ENOENT' });
  assert.equal(await readFile(join(f.source, 'options.txt'), 'utf8'), 'legacy');
});

test('running process check and source lock prevent migration, without terminating processes', async () => {
  const f = await fixture();
  await put(f.source, 'options.txt', 'legacy');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped: async () => { throw new Error('fictional running Java'); } }), /running Java/);
  const release = await acquireGameDirectoryLock(f.source);
  try { await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped }), /заблокирована/); }
  finally { await release(); }
  await assert.rejects(lstat(join(f.root, 'options.txt')), { code: 'ENOENT' });
});

test('resume refuses changed destination and keeps the full snapshot and source', async () => {
  const f = await fixture();
  await put(f.source, 'options.txt', 'legacy');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped, copied: () => { throw new Error('stop'); } }));
  await writeFile(join(f.root, 'options.txt'), 'changed destination');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped }), /Перенос/);
  assert.equal(await readFile(join(f.root, 'options.txt'), 'utf8'), 'changed destination');
  assert.equal(await readFile(join(f.source, 'options.txt'), 'utf8'), 'legacy');
  assert.ok((await readdir(join(f.root, '.kayvel/migrations'))).length > 0);
});

for (const place of ['config', '.kayvel', '.kayvel/migrations']) test('migration refuses destination ancestor junction: ' + place, async () => {
  const f = await fixture();
  await put(f.source, 'options.txt', 'legacy');
  await put(f.source, 'config/personal.toml', 'legacy config');
  const outside = join(f.userData, 'outside');
  await mkdir(outside);
  if (place === '.kayvel') {
    const { rename } = await import('node:fs/promises');
    await rename(join(f.root, '.kayvel'), join(f.root, '.kayvel-preserved'));
  }
  await symlink(outside, join(f.root, place), 'junction');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped }));
  await assert.rejects(lstat(join(f.root, 'options.txt')), { code: 'ENOENT' });
  assert.deepEqual(await readdir(outside), []);
});

test('migration target lock prevents copying and remains owned by its caller', async () => {
  const f = await fixture();
  await put(f.source, 'options.txt', 'legacy');
  const release = await acquireGameDirectoryLock(f.root);
  try { await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped }), /заблокирована/); }
  finally { await release(); }
  await assert.rejects(lstat(join(f.root, 'options.txt')), { code: 'ENOENT' });
});

test('resume rejects a linked snapshot ancestor without writing destination or outside files', async () => {
  const f = await fixture();
  await put(f.source, 'options.txt', 'legacy');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped, copied: () => { throw new Error('stop'); } }));
  const { rename, unlink } = await import('node:fs/promises');
  await unlink(join(f.root, 'options.txt'));
  await rename(join(f.root, '.kayvel/migrations'), join(f.root, '.kayvel/migrations-preserved'));
  const outside = join(f.userData, 'outside');
  await mkdir(outside);
  await symlink(outside, join(f.root, '.kayvel/migrations'), 'junction');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped }), /Перенос/);
  await assert.rejects(lstat(join(f.root, 'options.txt')), { code: 'ENOENT' });
  assert.deepEqual(await readdir(outside), []);
});

test('identical manually copied files are accepted without rewriting them, and missing files get a snapshot', async () => {
  const f = await fixture();
  const manual = ['options.txt', 'servers.dat', 'config/personal.toml', 'xaero/map/region.zip'];
  for (const path of [...manual, 'saves/W/level.dat']) await put(f.source, path, 'fictional personal ' + path);
  for (const path of manual) await put(f.root, path, 'fictional personal ' + path);
  const before = await Promise.all(manual.map(path => lstat(join(f.root, path))));
  const copied = [];
  await migrateLegacyInstance(f.userData, f.key, () => {}, { stopped, copied: path => copied.push(path) });
  assert.deepEqual(copied, ['saves/W/level.dat']);
  const done = JSON.parse(await readFile(join(f.root, '.kayvel/nf252-migrated.json'), 'utf8'));
  for (const [index, path] of manual.entries()) {
    const after = await lstat(join(f.root, path));
    for (const field of ['ino', 'size', 'mtimeMs', 'birthtimeMs']) assert.equal(after[field], before[index][field], path + ': ' + field);
    assert.deepEqual(await readFile(join(f.root, path)), await readFile(join(f.source, path)));
    assert.deepEqual(await readFile(join(f.root, done.backup, 'files', path)), await readFile(join(f.source, path)));
  }
  assert.equal(await readFile(join(f.root, 'saves/W/level.dat'), 'utf8'), 'fictional personal saves/W/level.dat');
});

test('same-sized but different manually copied file reports the exact conflict and imports nothing', async () => {
  const f = await fixture();
  await put(f.source, 'options.txt', 'source');
  await put(f.source, 'config/personal.toml', 'legacy config');
  await put(f.root, 'options.txt', 'target');
  await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped }), /NF268 отличается.*options\.txt/);
  assert.equal(await readFile(join(f.root, 'options.txt'), 'utf8'), 'target');
  assert.equal(await readFile(join(f.source, 'options.txt'), 'utf8'), 'source');
  for (const path of ['config/personal.toml', '.kayvel/nf252-migrated.json', '.kayvel/nf252-migration.json', '.kayvel/migrations']) {
    await assert.rejects(lstat(join(f.root, path)), { code: 'ENOENT' });
  }
});

test('completed receipt skips locks, manifests, source, snapshot and all later user-data comparisons', async () => {
  const f = await fixture();
  for (const path of ['options.txt', 'config/personal.toml', 'saves/W/level.dat', 'xaero/map/region.zip']) await put(f.source, path, 'original ' + path);
  await migrateLegacyInstance(f.userData, f.key, () => {}, { stopped });
  const receiptPath = join(f.root, '.kayvel/nf252-migrated.json');
  const receiptBefore = await readFile(receiptPath);
  const done = JSON.parse(receiptBefore);
  await rename(f.source, f.source + '-preserved');
  await rename(join(f.root, done.backup), join(f.root, done.backup + '-preserved'));
  await writeFile(join(f.root, '.kayvel/signed-manifest.json'), 'intentionally unavailable fixture manifest');
  const paths = ['options.txt', 'config/personal.toml', 'saves/W/level.dat', 'xaero/map/region.zip'];
  for (const path of paths) await writeFile(join(f.root, path), 'later player change ' + path);
  const lock = await acquireGameDirectoryLock(f.root);
  try {
    for (let launch = 0; launch < 3; launch++) {
      await migrateLegacyInstance(f.userData, 'not needed after completion', () => assert.fail('completed migration must not emit checking progress'), {
        stopped: async () => assert.fail('completed migration must not inspect processes'),
        copied: () => assert.fail('completed migration must not copy files')
      });
    }
  } finally { await lock(); }
  assert.deepEqual(await readFile(receiptPath), receiptBefore);
  for (const path of paths) assert.equal(await readFile(join(f.root, path), 'utf8'), 'later player change ' + path);
});

test('no-legacy receipt remains final even if NF252 later appears', async () => {
  const f = await fixture({ legacy: false });
  await migrateLegacyInstance(f.userData, f.key, () => {}, { stopped });
  await put(f.source, 'options.txt', 'later old installation');
  await migrateLegacyInstance(f.userData, f.key, () => assert.fail('must not restart import'), { stopped: async () => assert.fail('must not inspect NF252') });
  await assert.rejects(lstat(join(f.root, 'options.txt')), { code: 'ENOENT' });
});

for (const contents of ['not JSON', JSON.stringify({ schema: 2, source: LEGACY_INSTANCE }), JSON.stringify({ schema: 1, source: 'wrong instance' })]) {
  test('invalid completion receipt fails closed without importing: ' + contents, async () => {
    const f = await fixture();
    await put(f.source, 'options.txt', 'source');
    await put(f.root, '.kayvel/nf252-migrated.json', contents);
    await assert.rejects(migrateLegacyInstance(f.userData, f.key, () => {}, { stopped: async () => assert.fail('invalid receipt must not trigger import') }));
    await assert.rejects(lstat(join(f.root, 'options.txt')), { code: 'ENOENT' });
    assert.equal(await readFile(join(f.root, '.kayvel/nf252-migrated.json'), 'utf8'), contents);
  });
}

test('one-time migration reports byte and file progress for large files in every verification phase', async () => {
  const f = await fixture();
  await put(f.source, 'saves/W/region/r.0.0.mca', Buffer.alloc(4 * 1024 * 1024, 73));
  await put(f.source, 'options.txt', 'settings');
  const events = [];
  await migrateLegacyInstance(f.userData, f.key, progress => events.push({ ...progress }), { stopped });
  for (const phase of ['проверка NF252', 'резервной копии NF252', 'снимка и продолжение', 'Перенос недостающих']) {
    const measured = events.filter(event => event.file.includes(phase) && event.total > 0);
    assert.ok(measured.some(event => event.received > 0 && event.received < event.total), phase + ': intermediate bytes');
    assert.ok(measured.some(event => event.received === event.total && event.completedFiles === event.totalFiles), phase + ': completed');
    for (const event of measured) {
      assert.ok(event.received >= 0 && event.received <= event.total, phase + ': byte bounds');
      assert.ok(event.completedFiles >= 0 && event.completedFiles <= event.totalFiles, phase + ': file bounds');
    }
  }
  assert.equal(events.at(-1).stage, 'ready');
});

for (const phase of ['проверка NF252', 'резервной копии NF252', 'снимка и продолжение', 'Перенос недостающих']) {
  test('cancellation during chunked hashing is safe and retryable: ' + phase, async () => {
    const f = await fixture();
    const path = 'saves/W/region/r.0.0.mca';
    const bytes = Buffer.alloc(4 * 1024 * 1024, 91);
    await put(f.source, path, bytes);
    const controller = new AbortController();
    let cancelled = false;
    await assert.rejects(withDownloadSignal(controller.signal, () => migrateLegacyInstance(f.userData, f.key, progress => {
      if (!cancelled && progress.file.includes(phase) && progress.received > 0 && progress.received < progress.total) {
        cancelled = true;
        cancelDownload(controller);
      }
    }, { stopped })), /отменена/);
    assert.equal(cancelled, true);
    assert.deepEqual(await readFile(join(f.source, path)), bytes);
    for (const marker of ['.kayvel/nf252-migrated.json', '.kayvel/lock']) await assert.rejects(lstat(join(f.root, marker)), { code: 'ENOENT' });
    await assert.rejects(lstat(join(f.source, '.kayvel/lock')), { code: 'ENOENT' });
    await migrateLegacyInstance(f.userData, f.key, () => {}, { stopped });
    assert.deepEqual(await readFile(join(f.root, path)), bytes);
    assert.equal(JSON.parse(await readFile(join(f.root, '.kayvel/nf252-migrated.json'), 'utf8')).legacyPresent, true);
  });
}
