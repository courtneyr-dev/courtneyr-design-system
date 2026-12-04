import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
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
const REVIEW_CUTOUT = process.argv.includes('--review-cutout');
const REVIEW_CUTOUT_EDGE = process.argv.includes('--review-cutout-edge');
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

async function checkCutoutPaint(context, base, stories) {
  const selected = REVIEW_CUTOUT_EDGE ? ['patterns-sections--field-notes'] : [
    'patterns-sections--field-notes',
    ...['desktop', 'desktop-dark', 'desktop-system', 'phone', 'phone-dark', 'phone-system']
      .map((variant) => `pages-kind-archive-read--${variant}`),
  ];
  const available = new Set(stories.map(({ id }) => id));
  for (const id of selected) assert.ok(available.has(id), `Missing served story ${id}`);
  const evidence = process.env.CUTOUT_PAINT_EVIDENCE_DIR;
  const page = await context.newPage();
  for (const scheme of SCHEMES) {
    await page.emulateMedia({ colorScheme: scheme });
    for (const id of selected) {
      await page.goto(`${base}iframe.html?id=${id}&viewMode=story`);
      await page.waitForFunction(settled, id);
      const { phase, errorDisplay } = await page.evaluate(outcome);
      assert.ok(phase === 'finished' && !errorDisplay, `${id} must render`);
      await page.evaluate(() => document.fonts.ready);
      const tiles = await page.locator('.cr-cutout__tile').all();
      assert.ok(tiles.length > 0, `${id} must render cutout tiles`);
      const captures = tiles.map((tile, index) => ({ index, tile, variant: 'original' }));
      if (REVIEW_CUTOUT_EDGE) {
        assert.equal(await tiles[7]?.textContent(), 't', 'The Field Notes edge control must target the diagnosed letter');
        captures.splice(0, captures.length, captures[7], { ...captures[7], variant: 'wider-paper' });
        await page.addStyleTag({
          content: '[data-cr-cutout-edge-control] > .cr-cutout__paper::before { transform: scaleX(1.12); }',
        });
      }
      for (const { index, tile, variant } of captures) {
        if (variant === 'wider-paper') await tile.evaluate((el) => el.setAttribute('data-cr-cutout-edge-control', ''));
        await tile.scrollIntoViewIfNeeded();
        const { clip, foreground, text, style } = await tile.evaluate((element) => {
          const bounds = element.getBoundingClientRect();
          const x = Math.max(0, Math.floor(bounds.left) - 12);
          const y = Math.max(0, Math.floor(bounds.top) - 12);
          const right = Math.min(innerWidth, Math.ceil(bounds.right) + 12);
          const bottom = Math.min(innerHeight, Math.ceil(bounds.bottom) + 12);
          return {
            clip: { x, y, width: right - x, height: bottom - y },
            foreground: getComputedStyle(element).webkitTextFillColor,
            text: element.textContent,
            style: element.getAttribute('style'),
          };
        });
        const frames = {};
        const capture = async (name) => {
          frames[name] = await tile.evaluate(async (element) => {
            await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return {
              tile: element.getBoundingClientRect().toJSON(),
              scroll: [scrollX, scrollY],
              viewport: [innerWidth, innerHeight, devicePixelRatio],
              fill: getComputedStyle(element).webkitTextFillColor,
            };
          });
          return page.screenshot({ clip, animations: 'disabled', caret: 'hide', scale: 'css' });
        };
        const fill = async (name, color) => {
          await tile.evaluate((element, value) => element.style.setProperty('-webkit-text-fill-color', value, 'important'), color);
          return capture(name);
        };
        const original = await capture('original');
        let hidden, white, black, hiddenAgain;
        try {
          hidden = await fill('hidden', 'transparent');
          white = await fill('white', 'white');
          black = await fill('black', 'black');
          hiddenAgain = await fill('hidden-again', 'transparent');
        } finally {
          await tile.evaluate((element, previous) => {
            if (previous === null) element.removeAttribute('style');
            else element.setAttribute('style', previous);
          }, style);
        }
        const restored = await capture('restored');
        const images = { original, hidden, white, black, 'hidden-again': hiddenAgain, restored };
        const { mask, ...proof } = await page.evaluate(async ({ images, ink, width, height, saveMask }) => {
          const read = async (bytes) => {
            const binary = Uint8Array.from(atob(bytes), (char) => char.charCodeAt(0));
            const image = await createImageBitmap(new Blob([binary], { type: 'image/png' }));
            const canvas = new OffscreenCanvas(image.width, image.height);
            const ctx = canvas.getContext('2d');
            ctx.drawImage(image, 0, 0);
            if (image.width !== width || image.height !== height) throw new Error('Cutout crop dimensions changed');
            return ctx.getImageData(0, 0, image.width, image.height).data;
          };
          const rgb = /^rgb\((\d+), (\d+), (\d+)\)$/.exec(ink);
          if (!rgb) throw new Error(`Expected opaque RGB ink, observed ${ink}`);
          const luma = (red, green, blue) => [red, green, blue].map((value) => value / 255)
            .map((value) => value <= 0.04045 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
            .reduce((sum, value, index) => sum + value * [0.2126, 0.7152, 0.0722][index], 0);
          const foreground = luma(...rgb.slice(1).map(Number));
          const [shown, paper, light, dark, paperAgain, after] = await Promise.all(images.map(read));
          const differs = (left, right, i) => left[i] !== right[i] || left[i + 1] !== right[i + 1] || left[i + 2] !== right[i + 2];
          let glyphPixels = 0;
          let changedUnderGlyph = 0;
          let changedOutsideGlyph = 0;
          let touchesCrop = false;
          let minimum = null;
          const maskCanvas = saveMask ? new OffscreenCanvas(width, height) : null;
          const maskContext = maskCanvas?.getContext('2d');
          const maskPixels = maskContext?.createImageData(width, height);
          for (let index = 0; index < shown.length; index += 4) {
            const unstable = differs(shown, after, index) || differs(paper, paperAgain, index);
            const glyph = differs(light, dark, index);
            if (maskPixels && (glyph || unstable)) {
              const color = glyph ? (unstable ? [255, 80, 80] : [255, 255, 255]) : [80, 180, 255];
              maskPixels.data.set([...color, 255], index);
            }
            if (!glyph) {
              if (unstable) changedOutsideGlyph += 1;
              continue;
            }
            if (unstable) changedUnderGlyph += 1;
            glyphPixels += 1;
            const pixel = index / 4;
            const x = pixel % width;
            const y = Math.floor(pixel / width);
            if (x === 0 || y === 0 || x === width - 1 || y === height - 1) touchesCrop = true;
            const background = luma(paper[index], paper[index + 1], paper[index + 2]);
            const ratio = (Math.max(foreground, background) + 0.05) / (Math.min(foreground, background) + 0.05);
            minimum = Math.min(minimum ?? ratio, ratio);
          }
          let mask = null;
          if (maskContext) {
            maskContext.putImageData(maskPixels, 0, 0);
            const bytes = new Uint8Array(await (await maskCanvas.convertToBlob()).arrayBuffer());
            mask = btoa(bytes.reduce((binary, byte) => binary + String.fromCharCode(byte), ''));
          }
          return { glyphPixels, changedUnderGlyph, changedOutsideGlyph, touchesCrop, minimum, mask };
        }, {
          images: Object.values(images).map((image) => image.toString('base64')),
          ink: foreground,
          width: clip.width,
          height: clip.height,
          saveMask: Boolean(evidence),
        });
        const result = { story: id, scheme, text, variant, foreground, ...proof };
        if (evidence) {
          const folder = join(evidence, id, scheme, String(index).padStart(2, '0'), variant);
          await mkdir(folder, { recursive: true });
          await Promise.all([
            ...Object.entries(images).map(([name, png]) => writeFile(join(folder, `${name}.png`), png)),
            writeFile(join(folder, 'mask.png'), Buffer.from(mask, 'base64')),
            writeFile(join(folder, 'measurement.json'), JSON.stringify({ ...result, clip, frames }, null, 2) + '\n'),
          ]);
        }
        console.log(`cutout-paint ${JSON.stringify(result)}`);
        if (proof.changedUnderGlyph || !proof.glyphPixels || proof.touchesCrop || proof.minimum < 4.5) fail(`${id} ${scheme}: cutout ${JSON.stringify(text)} needs review`);
      }
    }
  }
  await page.close();
}

if ((REVIEW_INCOMPLETE || REVIEW_CONTRAST || REVIEW_CUTOUT || REVIEW_CUTOUT_EDGE) && !HOSTED) throw new Error('Review modes require --hosted');
if (HOSTED) await checkDeployment();
const { server, url } = HOSTED ? { url: PUBLIC_URL } : await serve(DIST, '/courtneyr-design-system');
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const context = await browser.newContext({ viewport: { width: 1280, height: 4000 } });
  const page = await context.newPage();
  await page.goto(`${url}/`);
  const refs = await page.evaluate(() => window.REFS ?? {});
  await page.close();

  if (REVIEW_CUTOUT || REVIEW_CUTOUT_EDGE) {
    assert.ok(refs.site, 'Missing served child catalog');
    const base = new URL(`${refs.site.url}/`, `${url}/`).href;
    await checkCutoutPaint(context, base, await storiesIn(base));
  } else if (REVIEW_CONTRAST) {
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
