// The rooms Worker (../rooms/) that a multiplayer Game's page finds the other players with.
// PUBLIC_ROOMS_URL overrides it at build or dev time; `astro dev` defaults to `mise run
// rooms:dev` on port 8788 of whatever host serves the page ('{host}', filled in by the page).
const env = import.meta.env ?? {};
export const ROOMS_URL =
  env.PUBLIC_ROOMS_URL ??
  (env.DEV ? 'http://{host}:8788' : 'https://playterminal-rooms.capybarus.workers.dev');
