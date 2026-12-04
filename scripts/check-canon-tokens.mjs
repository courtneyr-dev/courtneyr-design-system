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
if (theme.styles?.css) css.append(postcss.parse(theme.styles.css));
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

// Resolve a single var() expression. A second function or shorthand component
// after its closing parenthesis must remain part of the value being compared.
function singleVariable(value) {
  const variable = value.match(/^var\(\s*(--[\w-]+)\s*(?:,\s*([\s\S]+))?\)$/);
  if (!variable) return null;
  let depth = 0;
  for (const match of value.matchAll(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[()]/g)) {
    if (match[0] === '(') depth++;
    if (match[0] === ')' && --depth === 0) return match.index === value.length - 1 ? variable : null;
  }
  return null;
}

function cssValue(value, seen = new Set()) {
  if (typeof value !== 'string') return value;
  const literal = value.trim();
  const variable = singleVariable(literal);
  const reference = literal.match(/^var:preset\|([\w-]+)\|([\w-]+)$/);
  if (!variable && !reference) return literal;
  const wpPreset = variable?.[1].match(/^--wp--preset--([\w-]+?)--([\w-]+)$/);
  const [, type, slug] = wpPreset ?? reference ?? [];
  const key = type ? type + '|' + slug : variable[1];
  if (seen.has(key)) return null;
  seen.add(key);
  if (type) {
    const source = presetTypes[type];
    if (!source) return null;
    const declared = rootToken('--wp--preset--' + type + '--' + slug);
    if (declared !== undefined) return null;
    return cssValue(preset(source[0], slug, source[1]), seen);
  }
  const [, name, fallback] = variable;
  const declared = rootToken(name);
  return cssValue(declared === undefined ? fallback : declared, seen);
}

function comparable(value) {
  const literal = String(value);
  if (/^#[\da-f]+$/i.test(literal)) return literal.toLowerCase();
  const dimension = literal.match(/^([+-]?(?:\d+(?:\.\d+)?|\.\d+))([a-z]+|%)?$/i);
  if (!dimension) return literal;
  const number = Number(dimension[1]);
  if (!Number.isFinite(number)) return literal;
  const unit = dimension[2]?.toLowerCase() ?? '';
  const zeroLength = /^(?:%|px|cm|mm|q|in|pc|pt|em|rem|ex|rex|ch|rch|cap|rcap|ic|ric|lh|rlh|(?:[sld]?v)(?:w|h|i|b|min|max)|cq(?:w|h|i|b|min|max))?$/;
  return number === 0 && zeroLength.test(unit) ? '0' : String(number) + unit;
}

function fontFamily(value) {
  const stack = cssValue(value);
  if (typeof stack !== 'string') return stack;
  const name = /-?[_a-zA-Z\u0080-\uffff][\w\u0080-\uffff-]*/.source;
  const quoted = /"(?:\\.|[^"\\])+"|'(?:\\.|[^'\\])+'/.source;
  const family = quoted + '|' + name + '(?:\\s+' + name + ')*';
  if (!new RegExp('^(?:' + family + ')(?:\\s*,\\s*(?:' + family + '))*$').test(stack)) return null;
  const families = stack.match(new RegExp(family, 'g'));
  if (families.some((item) => /^(?:inherit|initial|unset|revert|revert-layer|default)$/i.test(item))) return null;
  return families[0].replace(/^["']|["']$/g, '').replace(/\s+/g, ' ');
}

function ruleValues(property, selectors) {
  const defaults = new Map();
  const conditional = [];
  css.walkDecls(property, (declaration) => {
    const { parent, value } = declaration;
    if (parent.type !== 'rule') return;
    for (const selector of parent.selectors) {
      if (!selectors.includes(selector)) continue;
      if (parent.parent.type !== 'root') {
        conditional.push(value);
        continue;
      }
      const previous = defaults.get(selector);
      if (!previous?.important || declaration.important) defaults.set(selector, declaration);
    }
  });
  return [...Array.from(defaults.values(), ({ value }) => value), ...conditional];
}

const elements = theme.styles?.elements;
const buttonBlock = theme.styles?.blocks?.['core/button'];
const buttons = [buttonBlock, ...Object.values(buttonBlock?.variations ?? {})];
const buttonSelectors = ['button', '.wp-element-button', '.wp-block-button__link'];
const buttonValues = (section, property, cssProperty) => [
  ...buttons.map((item) => item?.[section]?.[property]).filter((value) => value !== undefined),
  ...ruleValues(cssProperty, buttonSelectors),
];
const headingValues = (tag) => [
  elements?.[tag]?.typography?.fontWeight ?? elements?.heading?.typography?.fontWeight,
  ...ruleValues('font-weight', [tag]),
].map((value) => cssValue(value));
const fontStack = cssValue(elements?.button?.typography?.fontFamily);

const rows = [
  ['colors.secondary', cssValue(preset(theme.settings?.color?.palette, 'secondary', 'color'))],
  ['colors.tertiary', cssValue(preset(theme.settings?.color?.palette, 'tertiary', 'color'))],
  ['typography.h1.fontWeight', ...headingValues('h1')],
  ['typography.h2.fontWeight', ...headingValues('h2')],
  ['typography.button.fontFamily', fontFamily(fontStack), ...buttonValues('typography', 'fontFamily', 'font-family').map(fontFamily)],
  ['components.button.rounded', ...[elements?.button?.border?.radius, ...buttonValues('border', 'radius', 'border-radius')].map((value) => cssValue(value))],
  ['rounded.full', cssValue('var(--cr-radius-full)'), cssValue(preset(theme.settings?.border?.radiusSizes, 'full', 'size'))],
  ['typography.body-md.fontSize', cssValue(theme.styles?.typography?.fontSize), ...ruleValues('font-size', ['body']).map((value) => cssValue(value))],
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
  values['components.button.rounded'] = comparable(values['components.button.rounded']);
  writeFileSync(valuesFile, JSON.stringify({ values, fontStack }, null, 2) + '\n');
}
