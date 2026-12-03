import React from 'react';
import type { PreparationProgress } from '../main/preparation-progress';

const labels = {
  ru: { discovery: 'Проверка доступной сборки', java: 'Java 21', minecraft: 'Minecraft 1.21.1', neoforge: 'NeoForge 21.1.268', modpack: 'Подписанная сборка', migration: 'Одноразовый перенос данных NF252', verify: 'Проверка файлов', ready: 'Готово', launch: 'Запуск игры', error: 'Операция остановлена' },
  en: { discovery: 'Checking available modpack', java: 'Java 21', minecraft: 'Minecraft 1.21.1', neoforge: 'NeoForge 21.1.268', modpack: 'Signed modpack', migration: 'One-time NF252 data migration', verify: 'Verifying files', ready: 'Ready', launch: 'Launching game', error: 'Operation stopped' }
};

function bytes(value: number): string {
  return `${(value / 1_048_576).toFixed(1)} MiB`;
}

export function PreparationMeter({ progress, lang }: { progress: PreparationProgress; lang: 'ru' | 'en' }) {
  const settled = progress.stage === 'error' || progress.stage === 'ready';
  const measured = !settled && progress.total !== null && progress.total > 0;
  return <section className={`preparation-meter${settled ? ' settled' : ''}`} aria-label={lang === 'ru' ? 'Подготовка игры' : 'Game preparation'}>
    <div className="preparation-heading"><strong>{labels[lang][progress.stage]}</strong>{measured && <span>{Math.floor(progress.received / progress.total! * 100)}%</span>}</div>
    {!settled && <>
      <progress className="sr-only" aria-label={labels[lang][progress.stage]} max={measured ? progress.total! : undefined} value={measured ? progress.received : undefined} />
      <div className={`preparation-track ${measured ? 'measured' : 'indeterminate'}`} aria-hidden="true"><span style={measured ? { transform: `scaleX(${Math.max(0, Math.min(1, progress.received / progress.total!))})` } : undefined} /></div>
      <small>{measured ? `${bytes(progress.received)} / ${bytes(progress.total!)}` : (lang === 'ru' ? 'Общий объём пока неизвестен' : 'Total size is not yet known')}{progress.totalFiles !== null && ` · ${progress.completedFiles} / ${progress.totalFiles} ${lang === 'ru' ? 'файлов' : 'files'}`}</small>
    </>}
    <small className="preparation-file" title={progress.file}>{progress.file}</small>
  </section>;
}
