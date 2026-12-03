// Takes the screenshot on each Game's page (src/assets/screenshots/<slug>.png): plays the
// Game in a real browser until the screen shows more than the opening one.
//
// Not part of `node --test`: start `mise run site:dev` and `mise run rooms:dev` (hunt's is of
// a room with two players), then run this function with the Playwright MCP's browser_run_code
// (the filename option). The Games are random: look at the screenshots, and rerun the ones you
// don't like with ONLY. It overwrites them and returns, for each Game, whether it got one and
// the screen's text.
async (page) => {
  const BASE = 'http://localhost:4321';
  // This checkout's site/src/assets/screenshots: the browser saves the files.
  const OUT = '/home/tonyo/prog/docker-in-browser/playterminal/site/src/assets/screenshots';
  const ONLY = null; // e.g. ['robots'] to take only those

  // The emulator's iframe builds its terminal from the class the page gives it: keep the
  // instance, to read the screen.
  await page.context().addInitScript(() => {
    if (window === window.top) return;
    document.addEventListener('DOMContentLoaded', () => {
      const proto = window.V86?.prototype;
      if (!proto || proto.keepTerm) return;
      proto.keepTerm = true;
      const set = proto.set_serial_container_xtermjs;
      proto.set_serial_container_xtermjs = function (el, Term) {
        return set.call(
          this,
          el,
          class extends Term {
            constructor(options) {
              super(options);
              window.top.screenshotTerm = this;
            }
          },
        );
      };
    });
  });

  const wait = (ms) => page.waitForTimeout(ms);
  const screen = (p = page) =>
    p.evaluate(() => {
      const term = window.screenshotTerm;
      const b = term.buffer.active;
      const lines = [];
      for (let i = 0; i < term.rows; i++)
        lines.push(b.getLine(b.viewportY + i).translateToString(true));
      return lines;
    });
  const text = async (p = page) => (await screen(p)).join('\n');
  async function until(cond, ms = 15000, p = page) {
    const start = Date.now();
    while (Date.now() - start < ms) {
      if (cond(await text(p))) return true;
      await wait(200);
    }
    return false;
  }
  async function keys(seq, gap = 120, p = page) {
    for (const k of seq) {
      await p.keyboard.press({ ' ': 'Space', '\n': 'Enter', '\x1b': 'Escape' }[k] ?? k);
      await wait(gap);
    }
  }
  async function line(s) {
    await page.keyboard.type(s, { delay: 40 });
    await page.keyboard.press('Enter');
  }

  // Each Game in a fresh page: leaving one with a Game running would ask first.
  async function open(slug) {
    const old = page;
    page = await old.context().newPage();
    await old.close({ runBeforeUnload: false });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.goto(`${BASE}/game/${slug}/`, { waitUntil: 'networkidle' });
    if (slug === 'hunt') return;
    // A click before the page's script runs does nothing: click until the window opens.
    for (let i = 0; i < 10; i++) {
      await page.click('#open-terminal-btn');
      try {
        await page.waitForFunction(() => window.screenshotTerm, null, { timeout: 30000 });
        break;
      } catch {}
    }
    await page.click('.window .screen');
  }

  // Walk at random, mostly keeping on in one direction.
  async function wander(dirs, steps, gap, p = page) {
    let dir = dirs[0];
    for (let i = 0; i < steps; i++) {
      if (Math.random() < 0.15) dir = dirs[Math.floor(Math.random() * dirs.length)];
      await keys(dir, gap, p);
    }
  }

  // Robots: step where no robot can reach, so that they crash into each other.
  async function robots() {
    await until((t) => t.includes('@'));
    const moves = { h: [0, -1], l: [0, 1], k: [-1, 0], j: [1, 0], y: [-1, -1], u: [-1, 1], b: [1, -1], n: [1, 1], ' ': [0, 0] };
    for (let turn = 0; turn < 200; turn++) {
      const rows = (await screen()).map((l) => l.slice(0, 60));
      const at = (r, c) => rows[r]?.[c] ?? '│';
      let me = null;
      const bots = [];
      let heaps = 0;
      rows.forEach((l, r) =>
        [...l].forEach((ch, c) => {
          if (ch === '@') me = [r, c];
          if (ch === '+') bots.push([r, c]);
          if (ch === '*') heaps++;
        }),
      );
      if (!me) return false;
      if (heaps >= 4 && bots.length >= 4) return true;
      if (!bots.length) return heaps >= 3;
      let best = null;
      for (const [key, [dr, dc]] of Object.entries(moves)) {
        const [r, c] = [me[0] + dr, me[1] + dc];
        if (key !== ' ' && at(r, c) !== ' ') continue;
        const landed = new Map();
        let safe = true;
        for (const [br, bc] of bots) {
          const nr = br + Math.sign(r - br);
          const nc = bc + Math.sign(c - bc);
          if (nr === r && nc === c) safe = false;
          const k = `${nr},${nc}`;
          landed.set(k, (landed.get(k) ?? 0) + 1 + (at(nr, nc) === '*' ? 1 : 0));
        }
        if (!safe) continue;
        const crashes = [...landed.values()].filter((n) => n > 1).length;
        const near = Math.min(...bots.map(([br, bc]) => Math.max(Math.abs(br - r), Math.abs(bc - c))));
        const score = crashes * 100 - near;
        if (!best || score > best.score) best = { key, score };
      }
      // robots refuses a move it calls fatal, and some of those look safe from here: teleport.
      const before = rows.join('\n');
      await keys(best ? best.key : 't', 250);
      if ((await screen()).map((l) => l.slice(0, 60)).join('\n') === before) await keys('t', 250);
    }
    return false;
  }

  // Greed: take the move that eats the most, while there's one.
  async function greed() {
    await until((t) => t.includes('@'));
    const dirs = { h: [0, -1], l: [0, 1], k: [-1, 0], j: [1, 0], y: [-1, -1], u: [-1, 1], b: [1, -1], n: [1, 1] };
    for (let turn = 0; turn < 30; turn++) {
      const rows = (await screen()).slice(0, 22);
      let me = null;
      rows.forEach((l, r) => {
        const c = l.indexOf('@');
        if (c >= 0) me = [r, c];
      });
      if (!me) return false;
      let best = null;
      for (const [key, [dr, dc]] of Object.entries(dirs)) {
        const n = Number(rows[me[0] + dr]?.[me[1] + dc]);
        if (!n) continue;
        let ok = true;
        for (let i = 1; i <= n && ok; i++) {
          const ch = rows[me[0] + dr * i]?.[me[1] + dc * i];
          ok = ch !== undefined && /[1-9]/.test(ch);
        }
        // Prefer middling moves: the board keeps more of its numbers.
        if (ok && (!best || Math.abs(n - 4) < Math.abs(best.n - 4))) best = { key, n };
      }
      if (!best) return turn > 15;
      await keys(best.key, 300);
    }
    await keys('p', 300); // show the possible moves
    return true;
  }

  // Hangman: the common letters, until the gallows has a few pieces.
  async function hangman() {
    await until((t) => t.includes('Guess:'));
    for (const letter of 'etaoinsrhl') {
      await keys(letter, 400);
      const t = await text();
      const misses = t.match(/Errors: (\d+)/)?.[1];
      if (Number(misses) >= 3) return true;
    }
    return true;
  }

  // Tetris: drop pieces at spread-out columns.
  async function tetris() {
    await wait(1500);
    const plan = ['jjj', 'lll', '', 'jj', 'kll', 'kjjjj', 'llll', 'kj', 'kkl', 'jjjj', 'lllll', 'k'];
    for (const moves of plan) {
      await keys(moves, 60);
      await keys(' ', 600);
    }
    await wait(300);
    return !/game over/i.test(await text());
  }

  // NetHack: let it pick a character, then explore the first level.
  async function nethack() {
    await until((t) => /\[yn/.test(t));
    // Yes to "Shall I pick?" and "Is this ok?", then past the intro's --More--s.
    for (let i = 0; i < 12 && !/Dlvl/.test(await text()); i++) {
      const t = await text();
      await keys(/\[yn/.test(t) ? 'y' : /--More--/.test(t) ? '\n' : '', 0);
      await wait(800);
    }
    // Explore: walk to the nearest floor next to the unknown that we haven't stood on.
    const steps = { h: [0, -1], l: [0, 1], k: [-1, 0], j: [1, 0] };
    const visited = new Set();
    for (let turn = 0; turn < 250; turn++) {
      let rows = await screen();
      if (/--More--|\[yn/.test(rows.join('\n'))) {
        await keys('\x1b', 300);
        continue;
      }
      rows = rows.slice(0, 22);
      let me = null;
      rows.forEach((l, r) => {
        const c = l.indexOf('@');
        if (r > 0 && c >= 0) me = [r, c];
      });
      if (!me) break;
      visited.add(me.join());
      const at = (r, c) => (r < 1 || r > 21 ? '' : (rows[r][c] ?? ' '));
      const walkable = (ch) => ch && !' -|'.includes(ch);
      const frontier = (r, c) =>
        !visited.has(`${r},${c}`) && Object.values(steps).some(([dr, dc]) => at(r + dr, c + dc) === ' ');
      // Breadth-first, remembering each cell's first step.
      const seen = new Map([[me.join(), null]]);
      let queue = [me];
      let first = null;
      while (queue.length && !first) {
        const next = [];
        for (const [r, c] of queue) {
          for (const [key, [dr, dc]] of Object.entries(steps)) {
            const [nr, nc] = [r + dr, c + dc];
            if (seen.has(`${nr},${nc}`) || !walkable(at(nr, nc))) continue;
            const step = seen.get(`${r},${c}`) ?? key;
            seen.set(`${nr},${nc}`, step);
            if (frontier(nr, nc)) first ??= step;
            next.push([nr, nc]);
          }
        }
        queue = next;
      }
      await keys(first ?? 'hjkl'[turn % 4], 120);
    }
    for (let i = 0; i < 5 && /--More--|\[yn/.test(await text()); i++) await keys('\x1b', 300);
    return /Dlvl/.test(await text());
  }

  // Adventure: a few turns of conversation.
  async function adventure() {
    await until((t) => /brick building/.test(t));
    for (const cmd of ['building', 'take lamp', 'take keys', 'take food', 'out', 'south', 'south', 'south']) {
      await line(cmd);
      await wait(800);
    }
    return true;
  }

  // Hunt: alice creates a room, bob joins it from a second page, and both run around the
  // maze firing. The screenshot is alice's. Needs `mise run rooms:dev`.
  async function hunt() {
    const enter = async (p, name) => {
      await p.fill('#room-name', name);
      await p.dispatchEvent('#room-name', 'change');
    };
    await enter(page, 'alice');
    await page.click('[data-action="create"]');
    await page.waitForSelector('#room-in:not([hidden])', { timeout: 20000 });
    const link = await page.evaluate(() => document.getElementById('room-link').textContent);
    const bob = await page.context().newPage();
    try {
      await bob.goto(link, { waitUntil: 'networkidle' });
      await enter(bob, 'bob');
      await bob.click('[data-action="join"]');
      for (const p of [page, bob]) {
        await p.waitForFunction(() => window.screenshotTerm, null, { timeout: 120000 });
        await until((t) => t.includes('alice') && t.includes('bob'), 90000, p);
      }
      await page.click('.window .screen');
      await bob.click('.window .screen');
      await Promise.all([
        wander('hjklf', 220, 90, page),
        wander('hjklf', 220, 90, bob),
      ]);
      await wait(800);
      const t = await text();
      // Exactly the two players, by their own names.
      return /\balice\n/.test(t) && /\bbob\n/.test(t) && !/alicealice|bob-/.test(t);
    } finally {
      await bob.close({ runBeforeUnload: false });
    }
  }

  const games = { robots, greed, hangman, tetris, nethack, adventure, hunt };
  const results = {};
  for (const [slug, play] of Object.entries(games)) {
    if (ONLY && !ONLY.includes(slug)) continue;
    let ok = false;
    const errors = [];
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      try {
        await open(slug);
        ok = await play();
      } catch (err) {
        errors.push(String(err).split('\n')[0]);
      }
    }
    await wait(500);
    if (ok) {
      // xterm.js shows its scrollbar once there's scrollback: not part of the Game.
      await page.addStyleTag({ content: '.window .scrollbar { visibility: hidden !important; }' });
      // The screen alone, without the window's bar: a picture, not a window to click. Whole
      // pixels inside it, or an edge of the window's frame can show.
      const box = await page.locator('.window .screen').boundingBox();
      const [x, y] = [Math.ceil(box.x), Math.ceil(box.y)];
      const clip = {
        x,
        y,
        width: Math.floor(box.x + box.width) - x,
        height: Math.floor(box.y + box.height) - y,
      };
      await page.screenshot({ path: `${OUT}/${slug}.png`, clip });
    }
    results[slug] = { ok, errors, screen: await text().catch(() => '') };
  }
  return results;
}
