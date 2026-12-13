/**
 * Тело вкладки диффа вложенного репозитория не-git проекта (план 2026-12-05, §4.5). Устроено как
 * `DiffBody`: `RepoDiffTab` тянет Monaco и грузится лениво, сбой загрузки чанка — своя граница с «Retry».
 */

import { Suspense } from 'react';
import type { WindowWorkEntry } from '@parley/core';
import type { ParleyBridge } from '../../../shared/bridge.js';
import type { TabSpec } from '../../../shared/layout-types.js';
import { S } from '../../../shared/strings.js';
import { lazyWithRetry } from '../../files/editor/retry-lazy.js';
import { ErrorBoundary } from '../../shell/ErrorBoundary.js';

const lazyRepoDiffTab = lazyWithRetry(async () => (await import('../../review/RepoDiffTab.js')).RepoDiffTab);

export interface RepoDiffBodyProps {
  bridge: ParleyBridge;
  workKey: string;
  entry: WindowWorkEntry;
  tab: Extract<TabSpec, { kind: 'repo-diff' }>;
  font?: { family: string; size: number };
}

export function RepoDiffBody({ bridge, workKey, entry, tab, font }: RepoDiffBodyProps): JSX.Element {
  const { component: RepoDiffTab, retry } = lazyRepoDiffTab.use();
  return (
    <ErrorBoundary title={S.files.editorFailed} onRetry={retry}>
      <Suspense fallback={<div className="flex h-full items-center justify-center text-sm text-muted-foreground">{S.changes.loading}</div>}>
        <RepoDiffTab bridge={bridge} workKey={workKey} entry={entry} tab={tab} {...(font === undefined ? {} : { font })} />
      </Suspense>
    </ErrorBoundary>
  );
}
