import { readFileSync } from 'node:fs';
import { AxeBuilder } from '@axe-core/playwright';
import { WCAG_TAGS } from '../.storybook/a11y-rules.js';
import { AA_NORMAL, contrastRatio } from '../stories/lib/contrast.js';
import { withStorybook } from './lib/static-storybook.mjs';

const SCHEMES = ['light', 'dark'];

// axe can't read a background through a gradient and leaves contrast
// unmeasured. Fiber and halftone are texture over a solid surface, so remove
// them. The light-mode .cr-highlight swipe puts each letter half on the
// surface and half on the yellow band; text that passes on the band is dark
// enough to pass on any lighter surface, so fill the swipe solid and measure
// there. An unmeasured contrast check anywhere else fails the run.
const TEXTURE_OFF = `
  body, .cr-hero, .cr-halftone { background-image: none !important; }
  .cr-highlight { background: var(--cr-highlight) !important; }`;

const KNOWN = [];

const known = (story, scheme, rule, target) =>
  KNOWN.find((k) => k.story === story && k.scheme === scheme && k.rule === rule && k.target.test(target));

const hex = (rgb) => '#' + rgb.slice(4, -1)
  .split(', ')
  .map((value) => Number(value).toString(16).padStart(2, '0'))
  .join('');

async function checkSolidChips(page) {
  const css = ['../.pages-work/site-tokens.css', '../components/components.css']
    .map((path) => readFileSync(new URL(path, import.meta.url), 'utf8')).join('\n');
  const roles = ['blog', 'link', 'quote', 'video', 'audio'];
  const modes = [
    { colorScheme: 'light', theme: 'light' },
    { colorScheme: 'dark', theme: null },
    { colorScheme: 'dark', theme: 'system' },
    { colorScheme: 'light', theme: 'dark' },
    { colorScheme: 'dark', theme: 'light' },
  ];
  let failures = 0;
  await page.setContent(`<style>${css}</style>${roles.map((role) =>
    `<span class="cr-chip cr-chip--${role} cr-chip--solid">${role}</span>`).join('')}`);
  for (const { colorScheme, theme } of modes) {
    await page.emulateMedia({ colorScheme });
    await page.evaluate((value) => {
      if (value === null) delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = value;
    }, theme);
    const pairs = await page.locator('.cr-chip--solid').evaluateAll((chips) =>
      chips.map((chip) => {
        const { color, backgroundColor } = getComputedStyle(chip);
        return { role: chip.textContent, color, backgroundColor };
      }));
    for (const { role, color, backgroundColor } of pairs) {
      const ratio = contrastRatio(hex(color), hex(backgroundColor));
      const pass = Number.isFinite(ratio) && ratio >= AA_NORMAL;
      if (!pass) failures += 1;
      console.log(`${pass ? 'pass' : 'FAIL'}  solid chip ${role} OS ${colorScheme}, theme ${theme ?? '(unset)'}: ${ratio.toFixed(2)}:1`);
    }
  }
  return failures;
}

async function wordmarkContrast(page) {
  const wordmark = page.getByRole('img', { name: 'courtneyr.dev wordmark' });
  const { background, fills } = await wordmark.evaluate((svg) => ({
    background: getComputedStyle(document.body).backgroundColor,
    fills: [...new Set([...svg.querySelectorAll('path')].map((path) => getComputedStyle(path).fill))],
  }));
  const ratio = Math.min(...fills.map((fill) => contrastRatio(hex(fill), hex(background))));
  if (Number.isFinite(ratio) && ratio >= AA_NORMAL) return [];
  return [{
    id: 'wordmark-contrast',
    target: '.fd-wordmark svg',
    help: `Lowest fill contrast: ${ratio.toFixed(2)}:1 against ${background}, expected at least ${AA_NORMAL}:1`,
  }];
}

let failures = 0;
const seenKnown = new Set();

await withStorybook(async ({ context, index, openStory }) => {
  const chipPage = await context.newPage();
  failures += await checkSolidChips(chipPage);
  await chipPage.close();

  const stories = Object.values(index.entries).filter((e) => e.type === 'story');
  for (const scheme of SCHEMES) {
    for (const story of stories) {
      const page = await context.newPage();
      await openStory(page, story.id, scheme);
      const wordmark = story.id === 'foundations-brand--wordmark' ? await wordmarkContrast(page) : [];
      await page.addStyleTag({ content: TEXTURE_OFF });
      const { violations, incomplete } = await new AxeBuilder({ page })
        .include('#storybook-root')
        .withTags(WCAG_TAGS)
        .analyze();
      await page.close();

      const unmeasured = (incomplete.find((i) => i.id === 'color-contrast')?.nodes ?? [])
        .filter((node) => !node.any.some((check) => check.data?.messageKey === 'nonBmp'))
        .map((node) => ({ id: 'color-contrast-unmeasured', target: node.target.join(' '), help: node.any[0]?.message }));
      const found = [
        ...wordmark,
        ...violations.flatMap((v) => v.nodes.map((node) => ({ id: v.id, target: node.target.join(' '), help: v.help }))),
        ...unmeasured,
      ];

      const fresh = [];
      for (const f of found) {
        const match = known(story.id, scheme, f.id, f.target);
        if (match) seenKnown.add(match);
        else fresh.push(`${f.id}: ${f.target}  ${f.help}`);
      }
      failures += fresh.length;
      console.log(`${fresh.length ? 'FAIL' : 'pass'}  ${scheme.padEnd(5)}  ${story.id}`);
      for (const line of fresh) console.log(`        ${line}`);
    }
  }

  for (const k of KNOWN) {
    if (seenKnown.has(k)) console.log(`known ${k.scheme.padEnd(5)}  ${k.story} ${k.rule} ${k.target.source}  ${k.issue}`);
    else {
      failures += 1;
      console.log(`FAIL  known violation no longer occurs, remove it from KNOWN: ${k.scheme} ${k.story} ${k.target.source}`);
    }
  }
  console.log(
    `\n${stories.length} stories x ${SCHEMES.length} color schemes, ${failures} failures, ${seenKnown.size} known (axe tags: ${WCAG_TAGS.join(', ')})`,
  );
});

if (failures > 0) process.exitCode = 1;
