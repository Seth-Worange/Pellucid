import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { transformSync } from 'esbuild';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

// Exercise the real component without a browser, Electron profile or live Hub.
test('idle composer warmup skips all 1000 history slots until the chat is visible', async t => {
  const hooks = registerHooks({
    load(url, context, next) {
      if (url.endsWith('.css')) return { format: 'module', source: '', shortCircuit: true };
      if (!url.endsWith('.tsx')) return next(url, context);
      const { code } = transformSync(readFileSync(new URL(url), 'utf8'), { loader: 'tsx', jsx: 'automatic' });
      return { format: 'module', source: code, shortCircuit: true };
    },
  });
  t.after(() => hooks.deregister());
  const { ChatPanel } = await import('../src/ChatPanel.tsx');
  const turns = Array.from({ length: 1000 }, (_, i) => ({
    id: String(i), question: 'question' + i, answer: 'answer' + i, citations: [],
  }));
  const hubStatus = { aiEnabled: true, aiProtocol: 'openai' };
  const render = (active, busy = false) => renderToStaticMarkup(createElement(ChatPanel, {
    turns, hubStatus, models: { hubStatus, effortLevels: [] }, locale: 'en',
    active, busy, insights: [], question: '', queuedQuestions: [], sourceKind: 'pdf',
  }));
  const hidden = render(false);
  assert.match(hidden, /class="composer-input"/);
  assert.doesNotMatch(hidden, /chat-turn-slot|question999|answer999/);
  const visible = render(true);
  assert.equal(visible.match(/class="chat-turn-slot"/g)?.length, 1000);
  assert.equal(visible.match(/class="chat-ai-body"/g)?.length, 2);
  assert.match(visible, /answer999/);
  const disabledDeletes = html => html.match(/<button [^>]*disabled[^>]*aria-label="Delete turn"/g)?.length ?? 0;
  assert.equal(disabledDeletes(visible), 0);
  assert.equal(disabledDeletes(render(true, true)), 2);
});
