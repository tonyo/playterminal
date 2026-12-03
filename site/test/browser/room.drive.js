// The room flow (src/scripts/room-page.js) in a real browser, against `mise run rooms:dev`:
// two pages of one browser play hunt in one room over real WebRTC.
//
// Not part of `node --test`: start `mise run site:dev` and `mise run rooms:dev`, then run this
// function with the Playwright MCP's browser_run_code. It checks:
//   1. alice creates a room, bob opens its link and joins: each sees the other connected;
//   2. bob reloads: he's back as player 2 without asking, and connected again;
//   3. bob leaves (confirming): alice sees "bob left." and an empty row;
//   4. bob opens the link again and joins: both connected once more.
// Screenshots of both pages go to SHOTS. It returns { ok, steps }.
async (page) => {
  const BASE = 'http://localhost:4321';
  const SHOTS = '/tmp/claude-1000/room-drive';
  const ctx = page.context();
  // Fresh pages: an old one still in a room would ask before leaving it.
  const old = ctx.pages();
  const steps = [];
  const check = (name, ok, detail) => steps.push({ name, ok, ...detail });
  const rowsOf = (p) =>
    p.evaluate(() => [...document.querySelectorAll('#room-rows li')].map((li) => li.textContent));
  const message = (p) => p.evaluate(() => document.getElementById('room-message').textContent);
  // Wait until every row in `want` (substrings) is on the page's list.
  async function rowsHave(p, want, timeout = 90000) {
    try {
      await p.waitForFunction(
        (want) => {
          const rows = [...document.querySelectorAll('#room-rows li')].map((li) => li.textContent);
          return want.every((w) => rows.some((r) => r.includes(w)));
        },
        want,
        { timeout },
      );
      return true;
    } catch {
      return false;
    }
  }
  async function enter(p, name, url) {
    await p.goto(url);
    await p.fill('#room-name', name);
    await p.dispatchEvent('#room-name', 'change');
  }

  const a = await ctx.newPage();
  const b = await ctx.newPage();
  for (const p of old) await p.close({ runBeforeUnload: false });
  b.on('dialog', (d) => d.accept());
  a.on('dialog', (d) => d.accept());

  // 1.
  await enter(a, 'alice', `${BASE}/game/hunt/`);
  await a.click('[data-action="create"]');
  await a.waitForSelector('#room-in:not([hidden])', { timeout: 20000 });
  const link = await a.evaluate(() => document.getElementById('room-link').textContent);
  await enter(b, 'bob', link);
  const joinText = await b.textContent('[data-action="join"]');
  await b.click('[data-action="join"]');
  const one =
    (await rowsHave(a, ['alice (you)', 'bob' + 'connected'])) &&
    (await rowsHave(b, ['bob (you)', 'alice' + 'connected']));
  await a.waitForTimeout(20000); // hunt starts once the links are up
  await a.screenshot({ path: `${SHOTS}-1a.png` });
  await b.screenshot({ path: `${SHOTS}-1b.png` });
  check('1. create, join by link, both connected', one, {
    link,
    joinText,
    a: await rowsOf(a),
    b: await rowsOf(b),
  });

  // 2.
  await b.reload();
  const back =
    (await rowsHave(b, ['player 2: bob (you)', 'alice' + 'connected'])) &&
    (await rowsHave(a, ['bob' + 'connected']));
  await a.waitForTimeout(15000);
  await a.screenshot({ path: `${SHOTS}-2a.png` });
  await b.screenshot({ path: `${SHOTS}-2b.png` });
  check('2. a reload gets player 2 back, connected', back, {
    a: await rowsOf(a),
    b: await rowsOf(b),
    aMessage: await message(a),
  });

  // 3.
  await b.click('[data-action="leave"]');
  let left = false;
  try {
    await a.waitForFunction(
      () => document.getElementById('room-message').textContent === 'bob left.',
      null,
      { timeout: 10000 },
    );
    left = (await rowsOf(a)).some((r) => r.includes('player 2: empty'));
  } catch {}
  check('3. bob leaves: alice sees it', left, {
    a: await rowsOf(a),
    bMessage: await message(b),
    bStartShown: await b.isVisible('#room-start'),
  });

  // 4.
  await b.goto(link);
  await b.click('[data-action="join"]');
  const again =
    (await rowsHave(a, ['bob' + 'connected'])) && (await rowsHave(b, ['alice' + 'connected']));
  await a.waitForTimeout(20000);
  await a.screenshot({ path: `${SHOTS}-4a.png` });
  await b.screenshot({ path: `${SHOTS}-4b.png` });
  check('4. bob joins again', again, { a: await rowsOf(a), b: await rowsOf(b) });

  return { ok: steps.every((s) => s.ok), steps };
}
