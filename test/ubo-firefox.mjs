// Verify the actual Firefox extension recognizes and injects the resource. No addInitScript here.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { firefox } from 'playwright';

const id = 'uBlock0@raymondhill.net';
const response = await fetch('https://addons.mozilla.org/firefox/downloads/file/5316374/ublock_origin-1.77.4.xpi', {
  signal: AbortSignal.timeout(30000),
});
assert.ok(response.ok, `uBO download returned HTTP ${response.status}`);
const xpi = Buffer.from(await response.arrayBuffer());
assert.equal(createHash('sha256').update(xpi).digest('hex'), '5ffd52b863d5a02a639423e90252f7a7f8866c5599e360970f4d1f69dfc4b74a');

const resource = await readFile('twitch-adblock.js');
const server = createServer((req, res) => res.writeHead(200, { 'Content-Type': 'text/plain' }).end(resource));
await mkdir('test/results', { recursive: true });
const profile = await mkdtemp(resolve('test/results/firefox-'));
let context;
try {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}/twitch-adblock.js`;
  const settings = {
    advancedSettings: [['userResourcesLocation', url]],
    toOverwrite: { filters: ['twitch.tv##+js(set-constant, __uboTestReady, true)', 'twitch.tv##+js(twitch-adblock)'] },
  };
  const policies = join(profile, 'policies.json');
  await writeFile(policies, JSON.stringify({ policies: { '3rdparty': { Extensions: { [id]: settings } } } }));
  await mkdir(join(profile, 'extensions'));
  await writeFile(join(profile, 'extensions', `${id}.xpi`), xpi);
  context = await firefox.launchPersistentContext(profile, {
    env: { ...process.env, PLAYWRIGHT_FIREFOX_POLICIES_JSON: policies },
    firefoxUserPrefs: { 'extensions.autoDisableScopes': 0 },
  });

  // Use a local fixture at the matching origin; retry navigation only until uBO's built-in control runs.
  const page = await context.newPage();
  const target = 'https://www.twitch.tv/ubo-test';
  await page.route(target, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>uBO test</title>' }));
  const deadline = Date.now() + 15000;
  do {
    await page.goto(target);
    if (await page.evaluate(() => window.__uboTestReady)) break;
    await page.waitForTimeout(250);
  } while (Date.now() < deadline);
  assert.equal(await page.evaluate(() => window.__uboTestReady), true, 'uBO did not start');
  assert.equal(await page.evaluate(() => window.__twitchAdblockLoaded), true, 'uBO did not inject twitch-adblock');
  console.log('OK: Firefox + uBO 1.77.4 loaded twitch-adblock through userResourcesLocation');
} finally {
  server.close();
  await context?.close();
  await rm(profile, { recursive: true });
}
