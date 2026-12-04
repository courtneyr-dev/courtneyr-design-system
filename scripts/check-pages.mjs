import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { AxeBuilder } from '@axe-core/playwright';
import { LinkChecker } from 'linkinator';
import { chromium } from 'playwright-core';
import { WCAG_TAGS } from '../.storybook/a11y-rules.js';
import { composed } from '../.storybook/composed.js';
import { checkManagerNavigation, checkZoomWithoutSidebar } from './lib/composed-a11y.mjs';
import { serve } from './lib/static-storybook.mjs';

const DIST = fileURLToPath(new URL('../dist', import.meta.url));
const HOSTED = process.argv.includes('--hosted');
const REVIEW_INCOMPLETE = process.argv.includes('--review-incomplete');
const REVIEW_CONTRAST = process.argv.includes('--review-contrast');
const PUBLIC_URL = 'https://storybook.courtneyr.dev';
const SCHEMES = ['light', 'dark'];

let failures = 0;
const fail = (message) => {
  failures += 1;
  console.log(`FAIL  ${message}`);
};

const settled = (id) => {
  const render = window.__STORYBOOK_PREVIEW__?.currentRender;
  return render?.id === id && ['finished', 'errored', 'aborted'].includes(render.phase);
};
const outcome = () => {
  const render = window.__STORYBOOK_PREVIEW__.currentRender;
  return {
    phase: render.phase,
    errorDisplay: document.body.classList.contains('sb-show-errordisplay'),
    skippedRules: (render.story?.parameters?.a11y?.config?.rules ?? []).filter((r) => r.enabled === false).map((r) => r.id),
  };
};

async function storiesIn(base) {
  const response = await fetch(new URL('index.json', base));
  if (!response.ok) throw new Error(`${base}index.json returned ${response.status}`);
  const stories = Object.values((await response.json()).entries).filter((entry) => entry.type === 'story');
  assert.ok(stories.length > 0, `${base} has no stories`);
  assert.equal(new Set(stories.map(({ id }) => id)).size, stories.length, `${base} contains duplicate story IDs`);
  return stories;
}

async function checkComposition(context, url, id, base, stories) {
  const page = await context.newPage();
  await page.goto(`${url}/`);
  await page.waitForSelector(`[data-ref-id="${id}"][data-nodetype="root"], [data-ref-id="${id}"][data-nodetype="component"]`);
  for (const button of await page.locator(`[data-ref-id="${id}"] [data-action="expand-all"]`).all()) await button.click();
  const shown = await page.locator(`[data-ref-id="${id}"][data-nodetype="story"]`).count();
  if (shown === stories.length) console.log(`pass  ${id}: host sidebar lists ${shown} stories, ${base}index.json has ${stories.length}`);
  else fail(`${id}: host sidebar lists ${shown} stories, ${base}index.json has ${stories.length}`);

  let rendered = 0;
  for (const story of stories) {
    await page.locator(`[data-ref-id="${id}"][data-nodetype="story"][data-item-id="${story.id}"]`).click();
    const refFrame = await (await page.waitForSelector(`#storybook-ref-${id}`)).contentFrame();
    try {
      await refFrame.waitForFunction(settled, story.id, { timeout: 30_000 });
      const { phase, errorDisplay } = await refFrame.evaluate(outcome);
      if (phase === 'finished' && !errorDisplay) rendered += 1;
      else fail(`${id}: ${story.id} ended in phase ${phase}${errorDisplay ? ' with the error display' : ''} inside the host`);
    } catch {
      fail(`${id}: ${story.id} did not finish rendering inside the host within 30 s`);
    }
  }
  console.log(`${rendered === stories.length ? 'pass' : 'FAIL'}  ${id}: ${rendered} of ${stories.length} stories rendered inside the host`);
  await page.close();
}

async function reportLabelNodes(page, source, nodes) {
  if (!HOSTED) return;
  for (const { target, html } of nodes) {
    const evidence = { source, target, html: html.slice(0, 800) };
    if (target.length === 1 && typeof target[0] === 'string') {
      const control = page.locator(target[0]);
      if (await control.count() === 1) {
        const rendered = await control.evaluate((element) => ({
          text: element.innerText ?? '',
          labels: Array.from(element.labels ?? [], (label) => label.innerText),
        }));
        evidence.text = rendered.text;
        evidence.labels = rendered.labels;
        evidence.aria = await control.ariaSnapshot({ depth: 1, timeout: 3000 });
      }
    }
    console.log(`label-review ${JSON.stringify(evidence)}`);
  }
}

async function reportContrastNodes(page, catalog, story, scheme, nodes) {
  const paint = await page.evaluate((targets) => targets.map((target) => {
    if (target.length !== 1 || typeof target[0] !== 'string') return null;
    let matches;
    try {
      matches = document.querySelectorAll(target[0]);
    } catch {
      return null;
    }
    if (matches.length !== 1) return null;
    const element = matches[0];
    const style = getComputedStyle(element);
    const layers = [];
    for (let node = element; node; node = node.parentElement) {
      const { backgroundColor, backgroundImage, opacity, mixBlendMode } = getComputedStyle(node);
      if (backgroundColor !== 'rgba(0, 0, 0, 0)' || backgroundImage !== 'none' || opacity !== '1' || mixBlendMode !== 'normal') {
        layers.push({ backgroundColor, hasImage: backgroundImage !== 'none', opacity, mixBlendMode });
      }
    }
    return {
      text: element.textContent?.trim().slice(0, 96),
      color: style.color,
      fontSize: style.fontSize,
      fontWeight: style.fontWeight,
      layers,
    };
  }), nodes.map(({ target }) => target));
  for (const [index, node] of nodes.entries()) {
    const checks = [...node.any, ...node.all, ...node.none]
      .map(({ id: check, message, data }) => ({ check, message, data }));
    console.log(`contrast-review ${JSON.stringify({
      catalog, story, scheme, target: node.target, checks, paint: paint[index],
    })}`);
  }
}

async function checkAxe(context, id, base, stories) {
  let clean = 0;
  const skips = new Set();
  const incompleteRules = new Map();
  for (const scheme of SCHEMES) {
    for (const story of stories) {
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (error) => pageErrors.push(error.message));
      await page.emulateMedia({ colorScheme: scheme });
      await page.goto(`${base}iframe.html?id=${story.id}&viewMode=story`);
      const finished = await page.waitForFunction(settled, story.id, { timeout: 30_000 }).then(
        () => true,
        () => false,
      );
      const { phase, errorDisplay, skippedRules = [] } = finished
        ? await page.evaluate(outcome)
        : { phase: 'unfinished after 30 s' };
      for (const rule of skippedRules) skips.add(`${story.id} ${rule}`);
      await page.evaluate(() => document.fonts.ready);
      const { violations, incomplete } = await new AxeBuilder({ page })
        .include('#storybook-root')
        .withTags(WCAG_TAGS)
        .disableRules(skippedRules)
        .analyze();
      for (const { id: rule, nodes } of incomplete) {
        incompleteRules.set(rule, (incompleteRules.get(rule) ?? 0) + nodes.length);
        if (REVIEW_INCOMPLETE && ['target-size', 'aria-valid-attr-value'].includes(rule)) {
          for (const node of nodes) {
            const control = node.target.length === 1 && typeof node.target[0] === 'string'
              ? page.locator(node.target[0])
              : null;
            const bounds = control && await control.count() === 1
              ? await control.boundingBox()
              : null;
            const checks = [...node.any, ...node.all, ...node.none]
              .map(({ id: check, message, data }) => ({ check, message, data }));
            console.log(`manual-review ${JSON.stringify({
              catalog: id, story: story.id, scheme, rule, target: node.target, html: node.html,
              bounds, checks,
            })}`);
          }
        }
        if (REVIEW_CONTRAST && rule === 'color-contrast') await reportContrastNodes(page, id, story.id, scheme, nodes);
        if (!REVIEW_INCOMPLETE && !REVIEW_CONTRAST && rule === 'label-content-name-mismatch') await reportLabelNodes(page, { catalog: id, story: story.id, scheme }, nodes);
      }
      await page.close();

      const problems = [
        ...(phase === 'finished' && !errorDisplay
          ? []
          : [`render ended in phase ${phase}${errorDisplay ? ' with the error display' : ''}`]),
        ...pageErrors.map((message) => `page error: ${message}`),
        ...violations.flatMap((v) => v.nodes.map((node) => `${v.id}: ${node.target.join(' ')}  ${v.help}`)),
      ];
      if (problems.length === 0) clean += 1;
      else fail(`axe ${scheme.padEnd(5)} ${id}: ${story.id}\n        ${problems.join('\n        ')}`);
    }
  }
  for (const [rule, nodes] of incompleteRules) {
    console.log(`review axe ${id}: ${rule} (${nodes} nodes across both schemes)`);
  }
  for (const key of skips) console.log(`skip  axe ${id}: ${key}, declared in the story's parameters.a11y.config.rules`);
  const renders = stories.length * SCHEMES.length;
  console.log(
    `${clean === renders ? 'pass' : 'FAIL'}  axe ${id}: ${clean} of ${renders} renders clean (${stories.length} stories x ${SCHEMES.length} color schemes, tags: ${WCAG_TAGS.join(', ')}, ${skips.size} story-declared rule skips)`,
  );
}

async function checkStorybookUi(context, url, refIds) {
  let findings = 0;
  for (const scheme of SCHEMES) {
    const page = await context.newPage();
    await page.emulateMedia({ colorScheme: scheme });
    await page.goto(`${url}/`);
    for (const id of refIds) {
      await page.waitForSelector(`[data-ref-id="${id}"]`);
      for (const button of await page.locator(`[data-ref-id="${id}"] [data-action="expand-all"]`).all()) await button.click();
    }
    const { violations, incomplete } = await new AxeBuilder({ page }).exclude('iframe').withTags(WCAG_TAGS).analyze();
    for (const v of violations) {
      for (const node of v.nodes) {
        const target = node.target.join(' ');
        findings += 1;
        fail(`axe ${scheme.padEnd(5)} Storybook UI: ${v.id}: ${target}  ${v.help}`);
      }
    }
    for (const { id, nodes } of incomplete) {
      console.log(`review axe ${scheme.padEnd(5)} Storybook UI: ${id} (${nodes.length} nodes)`);
      if (id === 'label-content-name-mismatch') await reportLabelNodes(page, { catalog: 'manager', scheme }, nodes);
    }
    await page.close();
  }
  console.log(`${findings ? 'FAIL' : 'pass'}  axe Storybook UI: host page with every ref expanded, ${SCHEMES.length} color schemes, ${findings} violations`);
}

async function checkLinks(url, roots) {
  const seeds = roots.flatMap((root) => [`${url}${root}`, `${url}${root}iframe.html`]);
  const result = await new LinkChecker().check({ path: seeds, recurse: true, checkCss: true });
  const broken = result.links.filter((link) => link.state === 'BROKEN');
  for (const link of broken) fail(`link ${link.status} ${link.url}  (on ${link.parent})`);
  console.log(`${broken.length ? 'FAIL' : 'pass'}  linkinator: ${result.links.length} links from ${seeds.length} seed pages, ${broken.length} broken`);
}

if (!existsSync(join(DIST, 'index.html'))) throw new Error('dist/index.html is missing. Run `npm run build:pages` first.');

async function checkDeployment() {
  for (const alias of ['http://storybook.courtneyr.dev/', 'https://courtneyr-dev.github.io/courtneyr-design-system/']) {
    const response = await fetch(alias);
    assert.ok(response.ok, `${alias} returned ${response.status}`);
    assert.equal(response.url, `${PUBLIC_URL}/`);
    await response.body.cancel();
    console.log(`pass  ${alias} resolves to ${response.url}`);
  }

  const roots = ['', ...composed.filter(({ build }) => build).map(({ path }) => path.slice(1))];
  for (const root of roots) {
    const files = ['index.json', 'index.html', 'iframe.html'];
    if (root === '') files.push('sb-addons/storybook-2/manager-bundle.js');
    for (const file of files) {
      const target = `${PUBLIC_URL}/${root}${file}`;
      const response = await fetch(target, { redirect: 'error' });
      assert.ok(response.ok, `${target} returned ${response.status}`);
      const deployed = Buffer.from(await response.arrayBuffer());
      assert.ok(deployed.equals(readFileSync(join(DIST, root, file))), `${target} differs from the final deployment artifact`);
      console.log(`pass  ${target} matches the final deployment artifact (${deployed.length} bytes)`);
    }
  }
}

if ((REVIEW_INCOMPLETE || REVIEW_CONTRAST) && !HOSTED) throw new Error('Review modes require --hosted');
if (HOSTED) await checkDeployment();
const { server, url } = HOSTED ? { url: PUBLIC_URL } : await serve(DIST, '/courtneyr-design-system');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 4000 } });
  const page = await context.newPage();
  await page.goto(`${url}/`);
  const refs = await page.evaluate(() => window.REFS ?? {});
  await page.close();

  if (REVIEW_CONTRAST) {
    assert.deepEqual(Object.keys(refs).sort(), composed.filter(({ planned }) => !planned).map(({ id }) => id).sort());
    await checkAxe(context, 'hub', `${url}/`, await storiesIn(`${url}/`));
    for (const [id, ref] of Object.entries(refs)) {
      const base = new URL(`${ref.url}/`, `${url}/`).href;
      await checkAxe(context, id, base, await storiesIn(base));
    }
  } else if (REVIEW_INCOMPLETE) {
    for (const id of ['post-kinds', 'outpost']) {
      const ref = refs[id];
      assert.ok(ref, `Missing live catalog ${id}`);
      const base = new URL(`${ref.url}/`, `${url}/`).href;
      await checkAxe(context, id, base, await storiesIn(base));
    }
  } else {
    if (HOSTED) {
      assert.deepEqual(Object.keys(refs).sort(), composed.filter(({ planned }) => !planned).map(({ id }) => id).sort());
      await checkAxe(context, 'hub', `${url}/`, await storiesIn(`${url}/`));
    }

    for (const [id, ref] of Object.entries(refs)) {
      const base = new URL(`${ref.url}/`, `${url}/`).href;
      const stories = await storiesIn(base);
      await checkComposition(context, url, id, base, stories);
      if (HOSTED) {
        const entry = composed.find((catalog) => catalog.id === id);
        const expected = new URL(entry.build ? entry.path.slice(1) : entry.url, `${url}/`).href;
        assert.equal(base, expected);
        const response = await fetch(base, { redirect: 'error' });
        assert.ok(response.ok, `${base} returned ${response.status}`);
        await response.body.cancel();
        console.log(`pass  ${base} serves ${stories.length} stories over HTTPS`);
      }
      if (HOSTED || base.startsWith(url)) await checkAxe(context, id, base, stories);
      else console.log(`note  axe ${id}: served from ${base}, so its own repo's checks cover it`);
    }

    await checkStorybookUi(context, url, Object.keys(refs));
    for (const scheme of SCHEMES) {
      try {
        const result = await checkManagerNavigation(context, `${url}/`, scheme);
        console.log(`pass  composed manager keyboard and outage (${scheme}): ${JSON.stringify(result)}`);
      } catch (error) {
        fail(`composed manager keyboard and outage (${scheme}): ${error.message}`);
      }
      for (const layout of ['narrow', 'desktop-hidden']) {
        try {
          await checkZoomWithoutSidebar(context, `${url}/`, scheme, layout);
          console.log(`pass  manager zoom without sidebar (${scheme}, ${layout})`);
        } catch (error) {
          fail(`manager zoom without sidebar (${scheme}, ${layout}): ${error.message}`);
        }
      }
    }

    for (const { id, url: planned } of composed.filter((entry) => entry.planned)) {
      const live = await fetch(new URL('index.json', planned)).then((r) => r.ok, () => false);
      console.log(
        live
          ? `note  ${id}: ${planned} now serves index.json. Remove "planned" from its composed.json entry to compose it.`
          : `note  ${id}: planned, ${planned} doesn't serve a Storybook yet, so the host leaves it out`,
      );
    }

    await checkLinks(url, ['/', ...composed.filter((entry) => entry.build).map((entry) => entry.path)]);
  }
} finally {
  await browser.close();
  server?.close();
}

console.log(`\n${failures} failures`);
if (failures > 0) process.exitCode = 1;
