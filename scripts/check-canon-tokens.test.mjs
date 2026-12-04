import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const script = fileURLToPath(new URL('./check-canon-tokens.mjs', import.meta.url));
const design = `---
colors:
  secondary: "#126782"
  tertiary: "#fb8500"
typography:
  h1:
    fontWeight: 900
  h2:
    fontWeight: 800
  button:
    fontFamily: Roboto Slab
  body-md:
    fontSize: 1rem
components:
  button:
    rounded: 0
rounded:
  full: 9999px
---
`;
const theme = {
  settings: {
    color: { palette: [{ slug: 'secondary', color: '#126782' }, { slug: 'tertiary', color: '#fb8500' }] },
    typography: { fontFamilies: [{ slug: 'accent', fontFamily: '"Roboto Slab", serif' }] },
    border: { radiusSizes: [{ slug: 'full', size: '9999px' }] },
  },
  styles: {
    elements: {
      h1: { typography: { fontWeight: 900 } },
      h2: { typography: { fontWeight: 800 } },
      button: { typography: { fontFamily: 'var:preset|font-family|accent' }, border: { radius: '0' } },
    },
    typography: { fontSize: 'var(--cr-text-base)' },
  },
};
const css = ':root { --cr-radius-full: 9999px; --cr-text-base: 1rem; }';

function run(t, inputs = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'canon-tokens-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'assets/css'), { recursive: true });
  const designPath = join(dir, 'DESIGN.md');
  writeFileSync(designPath, inputs.design ?? design);
  writeFileSync(join(dir, 'theme.json'), inputs.json ?? JSON.stringify(inputs.theme ?? theme));
  writeFileSync(join(dir, 'assets/css/tokens.css'), inputs.css ?? css);
  const result = spawnSync(process.execPath, [script, dir, designPath], { encoding: 'utf8' });
  assert.ifError(result.error);
  return { status: result.status, output: result.stdout + result.stderr };
}

test('accepts a quoted canonical key and reports all eight rows', (t) => {
  const result = run(t, { design: design.replace('  secondary:', '  "secondary":') });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.output.match(/^PASS /gm)?.length, 8);
});

test('rejects an overridden or non-root canonical CSS declaration', (t) => {
  for (const changed of [
    css + '\n:root { --cr-radius-full: 24px; --cr-text-base: 1.25rem }',
    css.replace(':root', '.unrelated'),
    `@media (min-width: 40rem) { ${css} }`,
  ]) {
    const result = run(t, { css: changed });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /rounded\.full|--cr-radius-full/);
  }
});

test('does not read a token from block prose or duplicate maps', (t) => {
  for (const changed of [
    design.replace('  secondary:', '  notes: |\n    secondary:'),
    design.replace('  tertiary:', 'colors:\n  tertiary:'),
  ]) {
    const result = run(t, { design: changed });
    assert.equal(result.status, 1, result.output);
  }
});

test('rejects duplicate theme preset owners and JSON keys', (t) => {
  const palette = structuredClone(theme);
  palette.settings.color.palette.push({ slug: 'secondary', color: '#fff' });
  const fonts = structuredClone(theme);
  fonts.settings.typography.fontFamilies.push({ slug: 'accent', fontFamily: 'Arial' });
  for (const inputs of [
    { theme: palette },
    { theme: fonts },
    { json: JSON.stringify(theme).replace('"fontWeight":900', '"fontWeight":700,"fontWeight":900') },
  ]) {
    const result = run(t, inputs);
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /[Dd]uplicate|FAIL/);
  }
});

test('names a missing button font and reports the other seven rows', (t) => {
  const changed = structuredClone(theme);
  delete changed.styles.elements.button.typography.fontFamily;
  const result = run(t, { theme: changed });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /^FAIL typography\.button\.fontFamily/m);
  assert.equal(result.output.match(/^PASS /gm)?.length, 7);
});

test('resolves canonical CSS references, presets and equivalent literals', (t) => {
  const chained = structuredClone(theme);
  chained.settings.color.palette[1].color = '#FB8500';
  chained.styles.elements.button.border.radius = '0px';
  chained.styles.typography.fontSize = 'var(--cr-text-base, 2rem)';
  let result = run(t, { theme: chained, css: css.replace('--cr-text-base: 1rem', '--cr-body-size: 1rem; --cr-text-base: var(--cr-body-size)') });
  assert.equal(result.status, 0, result.output);

  chained.styles.typography.fontSize = 'var:preset|font-size|small';
  chained.settings.typography.fontSizes = [{ slug: 'small', size: 'var(--absent-token, 1rem)' }];
  result = run(t, { theme: chained });
  assert.equal(result.status, 0, result.output);
});

test('rejects a conflicting full radius preset and an ambiguous variable with a fallback', (t) => {
  const badRadius = structuredClone(theme);
  badRadius.settings.border.radiusSizes[0].size = '24px';
  let result = run(t, { theme: badRadius });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /^FAIL rounded\.full/m);

  const fallback = structuredClone(theme);
  fallback.styles.typography.fontSize = 'var(--cr-text-base, 1rem)';
  for (const changed of [
    css + '\n:root { --cr-text-base: 1.25rem; }',
    css.replace('--cr-text-base: 1rem', '--cr-text-base: var(--loop); --loop: var(--cr-text-base)'),
  ]) {
    result = run(t, { theme: fallback, css: changed });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /^FAIL typography\.body-md\.fontSize/m);
  }
});
