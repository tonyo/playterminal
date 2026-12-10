// The built site in dist/ (run `npm run build` first), with the real Games and Playgrounds.
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, '../dist');
const library = path.join(here, '../../games');
const playgrounds = path.join(here, '../../playgrounds');

if (!existsSync(path.join(dist, 'index.html'))) {
  throw new Error('dist/ is missing: run `npm run build` first');
}

const page = (url) => readFileSync(path.join(dist, url, 'index.html'), 'utf8');
const htmlFiles = (dir = dist) =>
  readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter((e) => e.isFile() && e.name.endsWith('.html'))
    .map((e) => path.join(e.parentPath, e.name));

test('the games page lists the Games by name, linking their pages', () => {
  const html = page('games');
  const names = [...html.matchAll(/<a href="\/game\/[a-z0-9-]+\/">([^<]+)<\/a>/g)].map((m) => m[1]);
  assert.deepEqual(names, ['Adventure', 'Greed', 'Hangman', 'Hunt', 'NetHack', 'Robots', 'Tetris']);
  assert.ok(html.includes('href="/game/robots/"'));
});

test('every Game in the library has a page, listed or not', () => {
  for (const file of readdirSync(library).filter((f) => f.endsWith('.toml'))) {
    assert.ok(existsSync(path.join(dist, 'game', file.replace('.toml', ''), 'index.html')), file);
  }
});

test("every Game's page shows the Game in play, and no Playground's does", () => {
  for (const file of readdirSync(library).filter((f) => f.endsWith('.toml'))) {
    const html = page(`game/${file.replace('.toml', '')}`);
    assert.match(html, /<img [^>]*alt="[^"]+ in play, in the terminal"/, file);
    const src = html.match(/<img src="([^"]+)"[^>]*class="screenshot"/)?.[1];
    assert.ok(src && existsSync(path.join(dist, src)), `${file}: ${src}`);
  }
  assert.ok(!page('playground/linux').includes('class="screenshot"'));
});

test('the game page has the name, the Play button and the JS config', () => {
  const html = page('game/robots');
  assert.ok(html.includes('<h1>Robots</h1>'));
  assert.match(html, /<button id="open-terminal-btn"[^>]*>\s*Play\s*<\/button>/);
  const json = html.match(/<script id="game-config" type="application\/json">(.*?)<\/script>/)[1];
  assert.deepEqual(JSON.parse(json), {
    name: 'Robots',
    command: 'robots',
    refreshCode: null,
    network: null,
    v86Base: '/v86/',
  });
});

test("hunt's page has the room flow instead of the Play button, and its JS config", () => {
  const html = page('game/hunt');
  assert.ok(html.includes('<h1>Hunt</h1>'));
  assert.ok(!html.includes('open-terminal-btn'));
  for (const id of ['room-name', 'room-start', 'room-problem', 'room-in', 'room-notice']) {
    assert.ok(html.includes(`id="${id}"`), id);
  }
  assert.match(html, /data-action="create"[^>]*>\s*Create a room\s*</);
  assert.match(html, /data-action="solo"[^>]*>\s*Play alone\s*</);
  const json = html.match(/<script id="game-config" type="application\/json">(.*?)<\/script>/)[1];
  const config = JSON.parse(json);
  assert.equal(config.command, 'hunt -n {name}');
  assert.equal(config.players, 4);
  // The deployed Worker, unless PUBLIC_ROOMS_URL says otherwise.
  assert.equal(
    config.roomsUrl,
    process.env.PUBLIC_ROOMS_URL ?? 'https://playterminal-rooms.capybarus.workers.dev',
  );
});

test('the playgrounds page lists every Playground, linking its page', () => {
  const html = page('playgrounds');
  const names = [...html.matchAll(/<a href="\/playground\/[a-z0-9-]+\/">([^<]+)<\/a>/g)].map(
    (m) => m[1],
  );
  assert.deepEqual(names, ['Alpine Linux', 'Alpine Linux with HTTP', 'containerd']);
  for (const file of readdirSync(playgrounds).filter((f) => f.endsWith('.toml'))) {
    const slug = file.replace('.toml', '');
    assert.ok(html.includes(`href="/playground/${slug}/"`), file);
  }
});

test('the Alpine Linux page has the name, the Start button and the JS config', () => {
  const html = page('playground/linux');
  assert.ok(html.includes('<h1>Alpine Linux</h1>'));
  assert.match(html, /<button id="open-terminal-btn"[^>]*>\s*Start\s*<\/button>/);
  const json = html.match(/<script id="game-config" type="application\/json">(.*?)<\/script>/)[1];
  assert.deepEqual(JSON.parse(json), {
    name: 'Alpine Linux',
    command: 'env TERM=xterm-256color sh -l',
    refreshCode: null,
    network: null,
    v86Base: '/v86/',
  });
});

test('Alpine Linux with HTTP asks for the fetch network', () => {
  const html = page('playground/linux-http');
  const json = html.match(/<script id="game-config" type="application\/json">(.*?)<\/script>/)[1];
  const config = JSON.parse(json);
  assert.equal(config.network, 'fetch');
  assert.match(config.command, /^ip link set eth0 up; udhcpc /);
});

test('every page links the playgrounds page from the sidebar', () => {
  for (const url of ['', 'games', 'game/robots', 'playground/linux']) {
    assert.ok(page(url).includes('<a href="/playgrounds/">Playgrounds</a>'), url || '/');
  }
});

test('the licenses page links the VM third-party list and the license files', () => {
  const html = page('licenses');
  assert.ok(html.includes('href="/v86/THIRD-PARTY.txt"'));
  for (const name of ['xterm', 'xterm-addon-webgl', 'droid-sans-mono']) {
    assert.ok(html.includes(`href="/licenses/${name}.txt"`), name);
    assert.ok(existsSync(path.join(dist, 'licenses', `${name}.txt`)), name);
  }
});

test('the main and about pages render', () => {
  assert.ok(page('').includes('surfing alpaca'));
  assert.ok(page('about').includes('Created by'));
  assert.ok(existsSync(path.join(dist, '404.html')));
});

// A word right against an inline tag renders merged with it: "or a<a>surfing alpaca</a>" reads
// "or asurfing alpaca". Astro's compressHTML did that to text and a tag on separate lines.
test('no word touches a link or other inline tag', () => {
  const tag = '(?:a|b|i|em|strong|code|kbd)';
  const merged = new RegExp(`[\\w.,:;!?]<${tag}[\\s>]|</${tag}>[\\w(]`, 'g');
  for (const file of htmlFiles()) {
    const html = readFileSync(file, 'utf8');
    const hits = [...html.matchAll(merged)].map((m) => html.slice(m.index - 20, m.index + 20));
    assert.deepEqual(hits, [], path.relative(dist, file));
  }
});

test('pages load nothing from other sites, and every local link resolves', () => {
  for (const file of htmlFiles()) {
    const html = readFileSync(file, 'utf8');
    for (const [, attr, url] of html.matchAll(/\b(src|href)="([^"]*)"/g)) {
      if (attr === 'src' || html.includes(`<link rel="stylesheet" href="${url}"`)) {
        assert.ok(url.startsWith('/') && !url.startsWith('//'), `${file}: ${url}`);
      }
      if (!url.startsWith('/') || url.startsWith('//') || url.startsWith('/v86/')) continue;
      const target = path.join(dist, url);
      const ok = url.endsWith('/')
        ? existsSync(path.join(target, 'index.html'))
        : existsSync(target);
      assert.ok(ok, `${path.relative(dist, file)} links ${url}, which is not in dist/`);
    }
  }
});

test('robots.txt keeps crawlers out of the VM files', () => {
  const robots = readFileSync(path.join(dist, 'robots.txt'), 'utf8');
  assert.match(robots, /^User-agent: \*\nDisallow: \/v86\/$/m);
});
