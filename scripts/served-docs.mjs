import { chromium } from 'playwright-core';
import { AxeBuilder } from '@axe-core/playwright';
import { WCAG_TAGS } from '../.storybook/a11y-rules.js';

const paths = [
  'post-kinds-for-indieweb/settings/',
  'post-kinds-for-indieweb/works-together/',
  'post-kinds-for-indieweb/games-collector/',
  'outpost/games/',
  'post-formats-for-block-themes/works-together/',
  'link-extension-for-xfn/works-together/',
  'rss-chat-routing/reference/compatibility/',
];
const base = 'https://courtneyr-dev.github.io/';
const urls = new Set();
const browser = await chromium.launch({ channel: 'chrome' });
let failures = 0;
const fail = (message) => { console.error('FAIL', message); failures++; };
try {
  for (const path of paths) {
    for (const width of [320, 1280]) {
      for (const colorScheme of ['light', 'dark']) {
        const context = await browser.newContext({ viewport: { width, height: 850 }, colorScheme });
        const page = await context.newPage();
        const label = [path, width, colorScheme].join(' ');
        try {
          const response = await page.goto(base + path);
          if (response?.status() !== 200 || page.url() !== base + path) throw Error('unexpected page ' + page.url());
          await page.locator('main h1').first().waitFor({ timeout: 5000 });
          await page.evaluate(() => document.fonts.ready);
          await page.keyboard.press('Tab');
          const skip = await page.evaluate(() => {
            const a = document.activeElement;
            const id = a.hash?.slice(1);
            const target = id && document.getElementById(decodeURIComponent(id));
            return { text: a.innerText?.slice(0, 45), hash: a.hash, valid: !!target?.closest('main') };
          });
          if (!skip.valid) fail([label, 'skip target', skip]);
          await page.keyboard.press('Enter');
          await page.keyboard.press('Tab');
          const result = await page.evaluate(async () => {
            const focused = document.activeElement;
            const focus = { inMain: !!focused.closest('main'), tag: focused.tagName,
              href: focused.getAttribute('href'), text: focused.innerText?.slice(0, 55) };
            const images = Array.from(document.images);
            const broken = [];
            for (const img of images) {
              img.loading = 'eager';
              try { await img.decode(); } catch { broken.push(img.currentSrc || img.src); }
            }
            return { focus, images: images.length, broken,
              overflow: document.documentElement.scrollWidth - innerWidth,
              theme: document.documentElement.dataset.theme, hash: location.hash,
              links: [...document.links].map(a => a.href) };
          });
          const { links, ...summary } = result;
          console.log(label, JSON.stringify({ skip, ...summary }));
          if (!result.focus.inMain || result.hash !== skip.hash || result.overflow > 0 ||
              result.broken.length || !links.length || result.theme !== colorScheme) fail(label);
          for (const link of links) {
            if (link.startsWith(base + path.split('/')[0] + '/')) urls.add(link.split('#')[0]);
          }
          if (path === 'post-kinds-for-indieweb/settings/' || path === 'post-formats-for-block-themes/works-together/') {
            const paragraph = await page.locator('main p').filter({ hasText: 'check the kind after the first save' }).innerText();
            if (!paragraph.includes('keeps Photo') || !paragraph.includes('none')) fail([label, paragraph]);
            console.log('First save', label, paragraph);
          }
          const axe = await new AxeBuilder({ page }).withTags(WCAG_TAGS).analyze();
          for (const rule of axe.violations) fail([label, rule.id, rule.nodes.length, rule.nodes[0].target, rule.helpUrl]);
          for (const rule of axe.incomplete) {
            for (const node of rule.nodes) {
              const checks = [...node.any, ...node.all, ...node.none].map(({ id, data, message }) => ({ id, data, message }));
              console.log('Review', label, JSON.stringify({ id: rule.id, target: node.target, checks }));
            }
          }
          console.log(label, 'axe', axe.violations.length, 'incomplete', axe.incomplete.map(r => r.id));
        } catch (err) { fail([label, err.message]); }
        finally { await context.close(); }
      }
    }
  }
  if (urls.size < paths.length) fail('missing navigation links');
  const context = await browser.newContext();
  for (const url of urls) {
    try {
      const r = await context.request.get(url, { timeout: 10000 });
      if (!r.ok() || !r.url().startsWith(base)) fail([url, r.status(), r.url()]);
      await r.dispose();
    } catch (err) { fail([url, err.message]); }
  }
  console.log('Unique internal URLs', urls.size, 'failures', failures);
  await context.close();
} finally { await browser.close(); }
if (failures) process.exitCode = 1;
