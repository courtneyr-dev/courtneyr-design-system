import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseDeclarations } from '../stories/lib/foundations.js';

const [themeDir, designFile = new URL('../DESIGN.md', import.meta.url)] = process.argv.slice(2);
if (!themeDir) {
  console.error('Usage: npm run check:canon -- <child-theme-directory> [DESIGN.md]');
  process.exit(2);
}

const theme = JSON.parse(readFileSync(join(themeDir, 'theme.json'), 'utf8'));
const css = new Map(parseDeclarations(readFileSync(join(themeDir, 'assets/css/tokens.css'), 'utf8'))
  .map(({ name, value }) => [name, value]));
const frontMatter = readFileSync(designFile, 'utf8').match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)?.[1];
if (!frontMatter) {
  throw new Error('DESIGN.md is missing its token front matter');
}

// Read scalar leaves in the established DESIGN.md token front matter. Ignore prose
// blocks and arrays. Duplicate leaves are ambiguous and fail the comparison.
const canon = new Map();
const parents = [];
for (const line of frontMatter.split(/\r?\n/)) {
  const entry = line.match(/^( *)([\w-]+):(?: +(.*))?$/);
  if (!entry) continue;
  const [, space, key, value] = entry;
  while (parents.at(-1)?.indent >= space.length) parents.pop();
  const path = [...parents.map((parent) => parent.key), key].join('.');
  if (!value || value.startsWith('#')) {
    parents.push({ indent: space.length, key });
    continue;
  }
  const scalar = value.match(/^(?:"([^"]*)"|'([^']*)'|([^#]+?))\s*(?:#.*)?$/);
  if (scalar) {
    if (canon.has(path)) throw new Error(`Duplicate DESIGN.md token: ${path}`);
    canon.set(path, scalar[1] ?? scalar[2] ?? scalar[3]);
  }
}

function cssValue(value) {
  const name = value?.match(/^var\((--[\w-]+)\)$/)?.[1];
  return name ? css.get(name) : value;
}

const { elements, typography } = theme.styles;
const buttonFont = elements.button.typography.fontFamily;
const buttonSlug = buttonFont.match(/^var:preset\|font-family\|([\w-]+)$/)?.[1];
const fontStack = buttonSlug
  ? theme.settings.typography.fontFamilies.find(({ slug }) => slug === buttonSlug)?.fontFamily
  : buttonFont;

const rows = [
  ['colors.secondary', theme.settings.color.palette.find(({ slug }) => slug === 'secondary')?.color],
  ['colors.tertiary', theme.settings.color.palette.find(({ slug }) => slug === 'tertiary')?.color],
  ['typography.h1.fontWeight', elements.h1.typography.fontWeight],
  ['typography.h2.fontWeight', elements.h2.typography.fontWeight],
  ['typography.button.fontFamily', fontStack?.split(',')[0].trim().replace(/^["']|["']$/g, '')],
  ['components.button.rounded', cssValue(elements.button.border.radius)],
  ['rounded.full', css.get('--cr-radius-full')],
  ['typography.body-md.fontSize', cssValue(typography.fontSize)],
];

let failures = 0;
for (const [path, actual] of rows) {
  const expected = canon.get(path);
  const passed = expected !== undefined && actual !== undefined && expected === String(actual);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${path}: DESIGN.md ${expected ?? '(missing)'}, child theme ${actual ?? '(missing)'}`);
  if (!passed) failures++;
}
if (failures) process.exitCode = 1;
