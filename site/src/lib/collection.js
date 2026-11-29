// The Games and Playgrounds from the content collections, by name, with the slugs checked.
import { getCollection } from 'astro:content';
import { byName, checkSlugs } from './games.js';

export async function allGames() {
  return byName(checkSlugs(await getCollection('games')));
}

export async function allPlaygrounds() {
  return byName(checkSlugs(await getCollection('playgrounds')));
}
