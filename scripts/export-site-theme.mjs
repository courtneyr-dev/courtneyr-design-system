import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import postcss from 'postcss';
import { composed } from '../.storybook/composed.js';
import { ROOT, WORK, checkout, run } from './lib/pages-checkout.mjs';

const source = composed.find(({ id }) => id === 'site')?.build;
if (!source) throw new Error('The composed site needs a pinned build to export theme tokens.');

const site = join(WORK, 'site');
checkout(source, site);
console.log('Checking the composed site tokens at ' + source.sha);
const checkedValues = join(WORK, 'checked-site-tokens.json');
run(process.execPath, [
  'scripts/check-canon-tokens.mjs',
  site,
  join(ROOT, 'DESIGN.md'),
  checkedValues,
], ROOT);
const { values, fontStack } = JSON.parse(readFileSync(checkedValues, 'utf8'));
const tokens = postcss.parse(readFileSync(join(ROOT, 'tokens/tokens.css'), 'utf8'));
const shared = {
  '--cr-cerulean': values['colors.secondary'],
  '--cr-ut-orange': values['colors.tertiary'],
  '--cr-weight-black': values['typography.h1.fontWeight'],
  '--cr-weight-extrabold': values['typography.h2.fontWeight'],
  '--cr-font-accent': fontStack,
  '--cr-text-base': values['typography.body-md.fontSize'],
  '--cr-radius-full': values['rounded.full'],
};
for (const [name, value] of Object.entries(shared)) {
  const declarations = [];
  tokens.walkDecls(name, (declaration) => {
    declarations.push(declaration);
  });
  if (declarations.length !== 1 || declarations[0].parent.selector !== ':root'
      || declarations[0].parent.parent.type !== 'root' || /[;{}<>]/.test(String(value))) {
    throw new Error('Cannot apply checked site token ' + name);
  }
  declarations[0].value = String(value);
}
const radius = String(values['components.button.rounded']);
if (/[;{}<>]/.test(radius)) throw new Error('Cannot apply checked button radius');
tokens.append({ selector: '.cr-button, .cr-cta', nodes: [{ prop: 'border-radius', value: radius }] });
writeFileSync(join(WORK, 'site-tokens.css'), tokens.toString());

run(process.execPath, [
  'tests/parity/coverage/generate.mjs',
  '--storybook-out',
  join(WORK, 'theme-tokens-and-variations.json'),
], site);
