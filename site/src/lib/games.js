// Plain functions over Game and Playground entries ({ id, data }), so node:test can test them
// without Astro.

// A slug is the file name and the page URL: /game/<slug>/ or /playground/<slug>/.
export const SLUG_PATTERN = /^[a-z0-9-]+$/;

export function checkSlugs(games) {
  for (const game of games) {
    if (!SLUG_PATTERN.test(game.id)) {
      throw new Error(`File name ${JSON.stringify(game.id)} is not a slug (a-z, 0-9, -)`);
    }
  }
  return games;
}

// By name, ignoring case (code point order, not locale order, so the build is the same everywhere).
export function byName(games) {
  const key = (game) => game.data.name.toLowerCase();
  return [...games].sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
}

// The Games listed on the games page, by name.
export function displayedGames(games) {
  return byName(games.filter((game) => game.data.displayed));
}

// The kind of game, as the games page shows it: "strategy", "action, up to 4 players".
export function gameKind(game) {
  const { genre, players } = game.data;
  return players ? `${genre}, up to ${players} players` : genre;
}

export function gameUrl(game) {
  return `/game/${game.id}/`;
}

// What a Playground's network does, as the playgrounds page shows it.
export function playgroundKind(playground) {
  return playground.data.network === 'fetch' ? 'network: HTTP and HTTPS' : 'no network';
}

export function playgroundUrl(playground) {
  return `/playground/${playground.id}/`;
}

// The config a Game's or Playground's page passes to scripts/game.js. A multiplayer Game (one
// with `players`) also gets the rooms Worker's URL.
export function gameConfig(game, v86Base, roomsUrl) {
  const config = {
    name: game.data.name,
    command: game.data.command,
    refreshCode: game.data.refresh_code ?? null,
    network: game.data.network ?? null,
    v86Base,
  };
  if (game.data.players) Object.assign(config, { players: game.data.players, roomsUrl });
  return config;
}
