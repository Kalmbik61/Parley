// @vitest-environment node

import { expect, it } from 'vitest';
import { JSDOM } from 'jsdom';
import { renderToStaticMarkup } from 'react-dom/server';
import type { FeedTool } from '@parley/core';
import { ToolItem } from './ToolItem.js';

const AT = '2026-10-01T00:00:00.000Z';

it('снимок строки MCP показывает прогресс, затем итог и длительность', () => {
  const call = {
    id: 'tool:mcp:1', toolUseId: 'mcp:1', kind: 'tool' as const,
    name: 'fixture.slow', at: AT, input: {},
  };
  const snapshot = (item: FeedTool) => {
    const dom = new JSDOM(renderToStaticMarkup(<ToolItem item={item} />));
    try {
      const row = dom.window.document.querySelector('[data-testid="chat-tool"]')!;
      return {
        status: row.getAttribute('data-tool-status'),
        text: row.textContent,
        progress: row.querySelector('[data-mcp-progress]')?.getAttribute('title') ?? null,
      };
    } finally {
      dom.window.close();
    }
  };
  const running = snapshot({ ...call, status: 'running', mcp: { progress: { progress: 2, total: 5, message: 'Indexing' } } });
  const done = snapshot({ ...call, status: 'done', endedAt: '2026-10-01T00:00:02.000Z', mcp: { outcome: 'ok' } });
  expect([running, done]).toMatchInlineSnapshot(`
    [
      {
        "progress": "2 / 5 · Indexing",
        "status": "running",
        "text": "fixture.slow2 / 5 · Indexing",
      },
      {
        "progress": null,
        "status": "done",
        "text": "fixture.slowOK · 2s",
      },
    ]
  `);
});
