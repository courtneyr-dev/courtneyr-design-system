import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { visit } from 'jsonc-parser';
import postcss from 'postcss';
import { parse as parseYaml } from 'yaml';

const [themeDir, designFile = new URL('../DESIGN.md', import.meta.url)] = process.argv.slice(2);
if (!themeDir) {
  console.error('Usage: npm run check:canon -- <child-theme-directory> [DESIGN.md]');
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
  if (declarations.length !== 1 || declaration.parent.type !== 'rule'
      || declaration.parent.selector !== ':root' || declaration.parent.parent.type !== 'root') {
    return undefined;
  }
  return declaration.value;
}

function cssValue(value) {
  const name = typeof value === 'string' && value.match(/^var\((--[\w-]+)\)$/)?.[1];
  return name ? rootToken(name) : value;
}

function preset(entries, slug, property) {
  const matches = entries?.filter((entry) => entry.slug === slug);
  return matches?.length === 1 ? matches[0][property] : undefined;
}

const elements = theme.styles?.elements;
const buttonFont = elements?.button?.typography?.fontFamily;
const buttonSlug = buttonFont?.match(/^var:preset\|font-family\|([\w-]+)$/)?.[1];
const fontStack = buttonSlug
  ? preset(theme.settings?.typography?.fontFamilies, buttonSlug, 'fontFamily')
  : buttonFont;

const rows = [
  ['colors.secondary', preset(theme.settings?.color?.palette, 'secondary', 'color')],
  ['colors.tertiary', preset(theme.settings?.color?.palette, 'tertiary', 'color')],
  ['typography.h1.fontWeight', elements?.h1?.typography?.fontWeight],
  ['typography.h2.fontWeight', elements?.h2?.typography?.fontWeight],
  ['typography.button.fontFamily', fontStack?.split(',')[0].trim().replace(/^["']|["']$/g, '')],
  ['components.button.rounded', cssValue(elements?.button?.border?.radius)],
  ['rounded.full', rootToken('--cr-radius-full')],
  ['typography.body-md.fontSize', cssValue(theme.styles?.typography?.fontSize)],
];

for (const [path, actual] of rows) {
  const expected = path.split('.').reduce((node, key) => node?.[key], canon);
  const passed = ['string', 'number'].includes(typeof expected)
    && ['string', 'number'].includes(typeof actual) && String(expected) === String(actual);
  console.log(`${passed ? 'PASS' : 'FAIL'} ${path}: DESIGN.md ${expected ?? '(missing)'}, child theme ${actual ?? '(missing or ambiguous)'}`);
  if (!passed) process.exitCode = 1;
}
