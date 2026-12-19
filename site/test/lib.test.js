// The plain functions behind the pages, with made-up Games.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  byName,
  checkSlugs,
  displayedGames,
  gameConfig,
  gameKind,
  gameUrl,
  playgroundKind,
  playgroundUrl,
} from '../src/lib/games.js';
import { jsonScript } from '../src/lib/json-script.js';
import { renderMarkdown } from '../src/lib/markdown.js';

const game = (id, data) => ({ id, data: { displayed: false, ...data } });
const robots = game('robots', { name: 'Robots', command: 'robots', displayed: true });
const tetris = game('tetris', { name: 'Tetris', command: 'tetris-bsd' });
const adventure = game('adventure', { name: 'adventure', command: 'adventure', displayed: true });

test('the games page lists only displayed Games, by name ignoring case', () => {
  assert.deepEqual(
    displayedGames([robots, tetris, adventure]).map((g) => g.id),
    ['adventure', 'robots'],
  );
});

test("a Game's kind is its genre, and the most players for a multiplayer Game", () => {
  assert.equal(gameKind(game('robots', { genre: 'strategy' })), 'strategy');
  assert.equal(gameKind(game('hunt', { genre: 'action', players: 4 })), 'action, up to 4 players');
});

test("a Playground's kind is what its network does", () => {
  assert.equal(playgroundKind({ id: 'linux', data: {} }), 'no network');
  assert.equal(
    playgroundKind({ id: 'linux-http', data: { network: 'fetch' } }),
    'network: HTTP and HTTPS',
  );
});

test('byName keeps every Game', () => {
  assert.deepEqual(
    byName([tetris, robots]).map((g) => g.id),
    ['robots', 'tetris'],
  );
});

test('a Game file name must be a slug', () => {
  assert.doesNotThrow(() => checkSlugs([robots, game('micro-tetris2', { name: 'x' })]));
  for (const id of ['Robots', 'my game', 'a_b', '']) {
    assert.throws(() => checkSlugs([game(id, { name: 'x' })]), /not a slug/);
  }
});

test('the game page URL is /game/<slug>/', () => {
  assert.equal(gameUrl(robots), '/game/robots/');
});

test('the playground page URL is /playground/<slug>/', () => {
  assert.equal(
    playgroundUrl({ id: 'linux', data: { name: 'Alpine Linux' } }),
    '/playground/linux/',
  );
});

test('the JS config has the name, command, refresh code, network and VM base', () => {
  assert.deepEqual(gameConfig(game('x', { name: 'X', command: 'x', refresh_code: 12 }), '/vm/'), {
    name: 'X',
    command: 'x',
    refreshCode: 12,
    network: null,
    v86Base: '/vm/',
  });
  assert.equal(
    gameConfig(game('n', { name: 'N', command: 'sh', network: 'fetch' }), '/').network,
    'fetch',
  );
  assert.equal(gameConfig(robots, '/v86/').refreshCode, null);
});

test('a multiplayer Game gets its player count and the rooms URL; others get neither', () => {
  const hunt = game('hunt', { name: 'Hunt', command: 'hunt -n {name}', players: 4 });
  assert.deepEqual(gameConfig(hunt, '/v86/', 'https://rooms.example'), {
    name: 'Hunt',
    command: 'hunt -n {name}',
    refreshCode: null,
    network: null,
    v86Base: '/v86/',
    players: 4,
    roomsUrl: 'https://rooms.example',
  });
  const config = gameConfig(robots, '/v86/', 'https://rooms.example');
  assert.ok(!('players' in config) && !('roomsUrl' in config));
});

test('jsonScript escapes what could close the script element', () => {
  const json = jsonScript({ command: '</script><script>alert(1)&' });
  assert.ok(!json.includes('</script>'));
  assert.equal(json, '{"command":"\\u003C/script\\u003E\\u003Cscript\\u003Ealert(1)\\u0026"}');
  assert.deepEqual(JSON.parse(json), { command: '</script><script>alert(1)&' });
});

test('descriptions render Markdown', () => {
  const html = renderMarkdown('Press `q` to *quit*.\n\n- one\n- two');
  assert.ok(html.includes('<p>Press <code>q</code> to <em>quit</em>.</p>'));
  assert.ok(html.includes('<li>one</li>'));
});

for (const [markdown, unsafe] of [
  ['<script>alert(1)</script>', '<script>alert'],
  ['<img src=x onerror="alert(1)">', '<img src=x'],
  ['[click](javascript:alert(1))', 'href="javascript:'],
  ['![x](data:text/html;base64,PHNjcmlwdD4=)', 'src="data:text/html'],
]) {
  test(`description Markdown is safe: ${markdown}`, () => {
    assert.ok(!renderMarkdown(markdown).includes(unsafe));
  });
}
