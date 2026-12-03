import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { copyFile, lstat, readFile, readdir, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { acquireGameDirectoryLock, getInstalledManifest } from './installer.js';
import { prepareFileDirectory, safeRelativePath, writeNewFile } from './install-files.js';
import { assertRecoveryProcessesStopped } from './lock-processes.js';
import { instancePath } from './prepare-instance.js';
import { checkDownloadCancelled } from './download-session.js';
import { hasOptionalModsMarker, isSwitchable, moveOptionalModWithDependencies, SWITCHABLE_MODS } from './optional-mod-files.js';
import { stageProgress, type ReportProgress } from './preparation-progress.js';

export const LEGACY_INSTANCE = 'kayvel-1.21.1-neoforge-21.1.252-v3S';
const receipt = '.kayvel/nf252-migrated.json';
const journal = '.kayvel/nf252-migration.json';
const excluded = new Set(['.kayvel', '.preparation', '.cache', 'assets', 'libraries', 'versions', 'runtime', 'natives', 'mods', 'kubejs', 'logs', 'crash-reports', 'customskinloader', 'accounts', '.kayvel-neoforge-ready', 'launcher_accounts.json', 'launcher_profiles.json']);
type Entry = { path: string; size: number; sha256: string };
type Plan = { schema: 1; source: string; id: string; files: Entry[]; directories: string[]; disabled: string[] };
const fail = (path = '') => new Error('Перенос NF252 → NF268 остановлен.' + (path ? ' Не удалось проверить файл: ' + path + '.' : '') + ' Старый экземпляр и резервная копия сохранены; существующие файлы не перезаписываются.');
const conflict = (path: string) => new Error('Перенос NF252 → NF268 остановлен: файл NF268 отличается от NF252 или небезопасен: ' + path + '. Обе версии сохранены; автоматическая перезапись отключена.');

function migrationProgress(report: ReportProgress, label: string, files: Entry[]) {
  const total = files.reduce((sum, file) => sum + file.size, 0);
  let received = 0, completedFiles = 0, current = label;
  const emit = () => report({ stage: 'migration', file: current, received, total, completedFiles, totalFiles: files.length });
  emit();
  return {
    file(path: string) { current = label + ': ' + path; emit(); },
    bytes(size: number) { received += size; emit(); },
    done() { completedFiles++; emit(); }
  };
}
type MigrationProgress = ReturnType<typeof migrationProgress>;

async function migrationDigest(path: string, progress?: MigrationProgress) {
  checkDownloadCancelled();
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) {
    checkDownloadCancelled();
    hash.update(chunk);
    progress?.bytes(chunk.length);
  }
  checkDownloadCancelled();
  return hash.digest('hex');
}

async function migrationCompleted(root: string): Promise<boolean> {
  if (!await existingPath(root, receipt)) return false;
  const done = await json(root, receipt) as { schema?: number; source?: string };
  if (done.schema !== 1 || done.source !== LEGACY_INSTANCE) throw fail();
  return true;
}

async function info(path: string) {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
async function directory(path: string) {
  const entry = await lstat(path);
  if (!entry.isDirectory() || entry.isSymbolicLink()) throw fail();
}
async function existingPath(root: string, relative: string) {
  const parts = safeRelativePath(relative).split('/');
  await directory(root);
  for (let index = 1; index < parts.length; index++) {
    const parent = await info(join(root, ...parts.slice(0, index)));
    if (!parent) return null;
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw fail();
  }
  return info(join(root, relative));
}
async function json(root: string, path: string): Promise<unknown> {
  await prepareFileDirectory(root, path);
  const entry = await lstat(join(root, path));
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size > 20_000_000) throw fail();
  return JSON.parse(await readFile(join(root, path), 'utf8'));
}
function selected(path: string, managed: Set<string>) {
  safeRelativePath(path);
  const metadata = path === '.kayvel/game-defaults-v1' || path.startsWith('.kayvel/game-defaults-v1/');
  return (metadata || !excluded.has(path.split('/')[0].toLowerCase())) && !managed.has(path.toLowerCase());
}
async function migrationFile(root: string, file: Entry) {
  const parts = safeRelativePath(file.path).split('/');
  await directory(root);
  for (let index = 1; index < parts.length; index++) await directory(join(root, ...parts.slice(0, index)));
  const path = join(root, file.path);
  const entry = await lstat(path);
  if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size !== file.size) throw fail(file.path);
  return { path, entry };
}
async function checkedFile(root: string, file: Entry, progress?: MigrationProgress) {
  checkDownloadCancelled();
  progress?.file(file.path);
  const { path, entry } = await migrationFile(root, file);
  if (await migrationDigest(path, progress) !== file.sha256) throw fail(file.path);
  const after = await lstat(path);
  if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1 || entry.ino !== after.ino || entry.dev !== after.dev || entry.size !== after.size || entry.mtimeMs !== after.mtimeMs) throw fail(file.path);
  progress?.done();
  return path;
}
function validatePlan(value: unknown, managed: Set<string>): Plan {
  const plan = value as Plan;
  if (!plan || plan.schema !== 1 || plan.source !== LEGACY_INSTANCE || !/^[a-f0-9-]{36}$/.test(plan.id) ||
      !Array.isArray(plan.files) || !Array.isArray(plan.directories) || !Array.isArray(plan.disabled) || plan.disabled.length > SWITCHABLE_MODS.length ||
      plan.disabled.some(path => typeof path !== 'string' || !managed.has(path.toLowerCase()) || !isSwitchable({ path, size: 0, sha256: '', url: '' })) ||
      plan.files.length + plan.directories.length > 100_000) throw fail();
  const seen = new Set<string>();
  for (const path of [...plan.directories, ...plan.files.map(file => file?.path)]) {
    if (typeof path !== 'string' || !selected(path, managed) || seen.has(path.toLowerCase())) throw fail();
    seen.add(path.toLowerCase());
  }
  for (const file of plan.files) if (!Number.isSafeInteger(file.size) || file.size < 0 || !/^[a-f0-9]{64}$/.test(file.sha256)) throw fail();
  return plan;
}

export async function migrateLegacyInstance(userData: string, publicKey: string, report: ReportProgress = () => {},
    dependencies: { stopped?: () => Promise<void>; copied?: (path: string) => void } = {}): Promise<void> {
  const root = instancePath(userData);
  await directory(userData);
  await directory(join(userData, 'instances'));
  await directory(root);
  if (await migrationCompleted(root)) return;
  const releaseTarget = await acquireGameDirectoryLock(root);
  let releaseSource: (() => Promise<void>) | undefined;
  try {
    if (await migrationCompleted(root)) return;
    checkDownloadCancelled();
    const source = join(userData, 'instances', LEGACY_INSTANCE);
    const pending = await existingPath(root, journal);
    if (!await info(source) && !pending) {
      await writeNewFile(root, receipt, JSON.stringify({ schema: 1, source: LEGACY_INSTANCE, legacyPresent: false }));
      return;
    }
    await directory(source);
    await (dependencies.stopped ?? assertRecoveryProcessesStopped)();
    releaseSource = await acquireGameDirectoryLock(source);
    const signed = await getInstalledManifest(join(root, '.kayvel'), publicKey);
    if (!signed) throw fail();
    const managed = new Set(signed.manifest.files.map(file => file.path.toLowerCase()));
    stageProgress(report, 'migration', 'Одноразовое сохранение options.txt, конфигов, миров, карт и точек Xaero из NF252; старые данные остаются на месте');
    let plan: Plan;
    if (pending) plan = validatePlan(await json(root, journal), managed);
    else {
      plan = { schema: 1, source: LEGACY_INSTANCE, id: randomUUID(), files: [], directories: [], disabled: [] };
      if (await existingPath(source, '.kayvel/disabled-mods')) {
        await directory(join(source, '.kayvel'));
        await directory(join(source, '.kayvel', 'disabled-mods'));
        for (const file of signed.manifest.files.filter(isSwitchable)) {
          const disabled = await info(join(source, '.kayvel', 'disabled-mods', file.path.slice(5)));
          if (!disabled) continue;
          if (!disabled.isFile() || disabled.isSymbolicLink() || disabled.nlink !== 1 || await info(join(source, file.path))) throw fail();
          plan.disabled.push(file.path);
        }
      }
      const walk = async (relative = '') => {
        await directory(relative ? join(source, relative) : source);
        for (const name of await readdir(relative ? join(source, relative) : source)) {
          checkDownloadCancelled();
          const path = relative ? relative + '/' + name : name;
          if (!selected(path, managed)) continue;
          if (plan.files.length + plan.directories.length >= 100_000) throw fail();
          const entry = await lstat(join(source, path));
          if (entry.isSymbolicLink()) throw fail();
          if (entry.isDirectory()) { plan.directories.push(path); await walk(path); }
          else if (entry.isFile() && entry.nlink === 1) {
            plan.files.push({ path, size: entry.size, sha256: '' });
            report({ stage: 'migration', file: 'Одноразовый перенос NF252: список файлов — ' + path, received: 0, total: null, completedFiles: plan.files.length, totalFiles: null });
          } else throw fail();
        }
      };
      await walk();
      const defaults = '.kayvel/game-defaults-v1';
      if (await existingPath(source, defaults)) {
        await directory(join(source, '.kayvel'));
        plan.directories.push(defaults);
        await walk(defaults);
      }
      const total = plan.files.reduce((sum, file) => sum + file.size, 0);
      const disk = await statfs(root);
      if (!Number.isSafeInteger(total) || disk.bavail * disk.bsize < total * 2 + 1_000_000_000) throw new Error('Недостаточно места для переноса миров и резервной копии NF252. Старые файлы сохранены.');
      for (const path of plan.directories) {
        const entry = await existingPath(root, path);
        if (entry && (!entry.isDirectory() || entry.isSymbolicLink())) throw conflict(path);
      }
      const existing: Entry[] = [];
      for (const file of plan.files) {
        const entry = await existingPath(root, file.path);
        if (!entry) continue;
        if (!entry.isFile() || entry.isSymbolicLink() || entry.nlink !== 1 || entry.size !== file.size) throw conflict(file.path);
        existing.push(file);
      }
      const hashing = migrationProgress(report, 'Одноразовый перенос: проверка NF252', plan.files);
      for (const file of plan.files) {
        checkDownloadCancelled();
        hashing.file(file.path);
        const { path, entry: before } = await migrationFile(source, file);
        file.sha256 = await migrationDigest(path, hashing);
        const after = await lstat(path);
        if (!after.isFile() || after.isSymbolicLink() || after.nlink !== 1 || before.ino !== after.ino || before.dev !== after.dev || before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw fail(file.path);
        hashing.done();
      }
      validatePlan(plan, managed);
      const matching = migrationProgress(report, 'Одноразовая проверка уже скопированных файлов NF268', existing);
      for (const file of existing) {
        try { await checkedFile(root, file, matching); }
        catch { checkDownloadCancelled(); throw conflict(file.path); }
      }
      const backup = join(root, '.kayvel', 'migrations', 'nf252-' + plan.id, 'files');
      await prepareFileDirectory(root, '.kayvel/migrations/nf252-' + plan.id + '/files/placeholder');
      for (const path of plan.directories) await prepareFileDirectory(backup, path + '/placeholder');
      const snapshotProgress = migrationProgress(report, 'Создание и проверка резервной копии NF252', [...plan.files, ...plan.files, ...plan.files]);
      for (const file of plan.files) {
        checkDownloadCancelled();
        const original = await checkedFile(source, file, snapshotProgress);
        const target = await prepareFileDirectory(backup, file.path);
        await copyFile(original, target, constants.COPYFILE_EXCL);
        await checkedFile(backup, file, snapshotProgress);
        await checkedFile(source, file, snapshotProgress);
      }
      checkDownloadCancelled();
      await writeNewFile(root, journal, JSON.stringify(plan));
    }
    const backupRelative = '.kayvel/migrations/nf252-' + plan.id + '/files';
    const backup = join(root, backupRelative);
    const snapshot = await existingPath(root, backupRelative);
    if (!snapshot?.isDirectory() || snapshot.isSymbolicLink()) throw fail();
    const existingFiles: Entry[] = [];
    for (const file of plan.files) if (await existingPath(root, file.path)) existingFiles.push(file);
    const verification = migrationProgress(report, 'Проверка сохранённого снимка и продолжение переноса', [...plan.files, ...existingFiles]);
    for (const file of plan.files) {
      await checkedFile(backup, file, verification);
      if (await existingPath(root, file.path)) {
        try { await checkedFile(root, file, verification); }
        catch { checkDownloadCancelled(); throw conflict(file.path); }
      }
    }
    for (const path of plan.directories) await prepareFileDirectory(root, path + '/placeholder');
    const copying = migrationProgress(report, 'Перенос недостающих файлов NF252 → NF268', [...plan.files, ...plan.files]);
    for (const file of plan.files) {
      checkDownloadCancelled();
      const original = await checkedFile(backup, file, copying);
      const target = await prepareFileDirectory(root, file.path);
      if (!await info(target)) {
        await copyFile(original, target, constants.COPYFILE_EXCL);
        dependencies.copied?.(file.path);
      }
      await checkedFile(root, file, copying);
    }
    for (const path of plan.disabled) {
      const file = signed.manifest.files.find(file => file.path === path);
      if (!file) throw fail();
      await moveOptionalModWithDependencies(root, signed.manifest.files, file, 'disabled', async () => {
        const current = await getInstalledManifest(join(root, '.kayvel'), publicKey);
        if (!current?.bytes.equals(signed.bytes) || !await hasOptionalModsMarker(root, signed.bytes)) throw fail();
      });
    }
    checkDownloadCancelled();
    await writeNewFile(root, receipt, JSON.stringify({ schema: 1, source: LEGACY_INSTANCE, legacyPresent: true, backup: '.kayvel/migrations/nf252-' + plan.id, files: plan.files.length }));
    stageProgress(report, 'ready', 'Настройки и миры перенесены; резервные копии NF252 сохранены');
  } finally {
    try { await releaseSource?.(); }
    finally { await releaseTarget(); }
  }
}
