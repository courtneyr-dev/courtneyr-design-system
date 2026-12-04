import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { visit } from 'jsonc-parser';
import postcss from 'postcss';
import { parse as parseYaml } from 'yaml';

const [themeDir, designFile = new URL('../DESIGN.md', import.meta.url), valuesFile] = process.argv.slice(2);
if (!themeDir) {
  console.error('Usage: npm run check:canon -- <child-theme-directory> [DESIGN.md] [values.json]');
  process.exit(2);
}

const themeSource = readFileSync(join(themeDir, 'theme.json'), 'utf8');
const theme = JSON.parse(themeSource);
const jsonKeys = [];
visit(themeSource, {
  onObjectBegin: () => jsonKeys.push(new Set()),
  onObjectProperty(key) {
    const keys = jsonKeys.at(-1);
    if (keys.has(key)) throw new Error(`Duplicate theme.json key: ${key}`);
    keys.add(key);
  },
  onObjectEnd: () => jsonKeys.pop(),
});

const css = postcss.parse(readFileSync(join(themeDir, 'assets/css/tokens.css'), 'utf8'));
const frontMatter = readFileSync(designFile, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
if (!frontMatter) {
  throw new Error('DESIGN.md is missing its token front matter');
}
const canon = parseYaml(frontMatter, { uniqueKeys: true });

function rootToken(name) {
  const declarations = [];
  css.walkDecls(name, (declaration) => {
    declarations.push(declaration);
  });
  const [declaration] = declarations;
  if (!declaration) return undefined;
  if (declarations.length !== 1 || declaration.parent.type !== 'rule'
      || declaration.parent.selector !== ':root' || declaration.parent.parent.type !== 'root') {
    return null;
  }
  return declaration.value;
}

const presetTypes = {
  'font-family': [theme.settings?.typography?.fontFamilies, 'fontFamily'],
  'font-size': [theme.settings?.typography?.fontSizes, 'size'],
};

function preset(entries, slug, property) {
  const matches = Array.isArray(entries) ? entries.filter((entry) => entry?.slug === slug) : [];
  return matches.length === 1 ? matches[0][property] : null;
}

function cssValue(value, seen = new Set()) {
  if (typeof value !== 'string') return value;
  const literal = value.trim();
  const variable = literal.match(/^var\(\s*(--[\w-]+)\s*(?:,\s*(.+))?\)$/);
  const reference = literal.match(/^var:preset\|([\w-]+)\|([\w-]+)$/);
  if (!variable && !reference) return literal;
  const key = variable ? variable[1] : literal;
  if (seen.has(key)) return null;
  seen.add(key);
  if (variable) {
    const [, name, fallback] = variable;
    const declared = rootToken(name);
    return cssValue(declared === undefined ? fallback : declared, seen);
  }
  const [, type, slug] = reference;
  const source = presetTypes[type];
  return source ? cssValue(preset(source[0], slug, source[1]), seen) : null;
}

function comparable(value) {
  const literal = String(value);
  if (/^#[\da-f]+$/i.test(literal)) return literal.toLowerCase();
  if (/^-?(?:0+(?:\.0*)?|\.0+)(?:px|em|rem|vw|vh|vmin|vmax|in|cm|mm|pt|pc|ch|ex)$/i.test(literal)) return '0';
  return literal;
}

const elements = theme.styles?.elements;
const fontStack = cssValue(elements?.button?.typography?.fontFamily);

const rows = [
  ['colors.secondary', preset(theme.settings?.color?.palette, 'secondary', 'color')],
  ['colors.tertiary', preset(theme.settings?.color?.palette, 'tertiary', 'color')],
  ['typography.h1.fontWeight', elements?.h1?.typography?.fontWeight],
  ['typography.h2.fontWeight', elements?.h2?.typography?.fontWeight],
  ['typography.button.fontFamily', typeof fontStack === 'string' ? fontStack.split(',')[0].trim().replace(/^["']|["']$/g, '') : fontStack],
  ['components.button.rounded', cssValue(elements?.button?.border?.radius)],
  ['rounded.full', cssValue('var(--cr-radius-full)'), cssValue(preset(theme.settings?.border?.radiusSizes, 'full', 'size'))],
  ['typography.body-md.fontSize', cssValue(theme.styles?.typography?.fontSize)],
];

for (const [path, actual, ...also] of rows) {
  const expected = path.split('.').reduce((node, key) => node?.[key], canon);
  const passed = ['string', 'number'].includes(typeof expected)
    && [actual, ...also].every((value) => ['string', 'number'].includes(typeof value) && comparable(expected) === comparable(value));
  console.log(`${passed ? 'PASS' : 'FAIL'} ${path}: DESIGN.md ${expected ?? '(missing)'}, child theme ${[actual, ...also].map((value) => value ?? '(missing or ambiguous)').join(' / ')}`);
  if (!passed) process.exitCode = 1;
}

if (valuesFile && !process.exitCode) {
  const values = Object.fromEntries(rows.map(([path, actual]) => [path, actual]));
  writeFileSync(valuesFile, JSON.stringify({ values, fontStack }, null, 2) + '\n');
}
