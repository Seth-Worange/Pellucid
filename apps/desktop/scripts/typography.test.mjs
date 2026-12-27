import assert from 'node:assert/strict';
import { test } from 'node:test';
import { applyTypography, currentUiFontSize, observeFontLoads, setNoteFont, noteFonts } from '../src/typography.ts';

test('desktop text keeps readable preferences and remeasures after a face loads', t => {
  const stored = new Map(), style = new Map();
  const fonts = new EventTarget(), window = new EventTarget();
  for (const [name, value] of Object.entries({
    window, document: { fonts, documentElement: { dataset: {}, style: { setProperty: (key, v) => style.set(key, v) } } },
    localStorage: { getItem: key => stored.get(key) ?? null, setItem: (key, v) => stored.set(key, v) },
  })) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => old ? Object.defineProperty(globalThis, name, old) : delete globalThis[name]);
  }
  for (const invalid of ['', '0', '17.5', '99', 'NaN']) {
    stored.set('pellucid-ui-font-size', invalid);
    assert.equal(currentUiFontSize(), 14);
  }

  applyTypography('system', 'yahei', 14);
  assert.match(style.get('--ui-font-en'), /^'Segoe UI/);
  assert.equal(style.get('--note-font'), 'var(--ui-font)');
  setNoteFont(noteFonts.find(font => font.id === 'misans'));
  applyTypography('inter', 'serif', 18);
  assert.equal(currentUiFontSize(), 18);
  assert.match(style.get('--ui-font-en'), /^'Inter/);
  assert.match(style.get('--ui-font-zh'), /^'Noto Serif SC'/);
  assert.match(style.get('--note-font'), /^'MiSans SC'/);

  const changed = t.mock.fn();
  window.addEventListener('pellucid-typography', changed);
  const stop = observeFontLoads();
  fonts.dispatchEvent(new Event('loadingdone'));
  stop();
  fonts.dispatchEvent(new Event('loadingdone'));
  assert.equal(changed.mock.callCount(), 1);
});
