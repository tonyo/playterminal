// The Games and Playgrounds: one TOML file each in ../games/ and ../playgrounds/ (see their
// READMEs). The file name is the slug. A file that doesn't match the schema fails the build.
import { defineCollection } from 'astro:content';
import { glob } from 'astro/loaders';
import { z } from 'astro/zod';

const tomlFiles = (base) =>
  glob({
    pattern: '*.toml',
    base,
    // Keep the file name as it is (the default loader slugifies it).
    generateId: ({ entry }) => entry.replace(/\.toml$/, ''),
  });

const games = defineCollection({
  loader: tomlFiles('../games'),
  schema: z
    .object({
      name: z.string().min(1),
      command: z.string().min(1),
      description: z.string().min(1),
      displayed: z.boolean().default(false),
      genre: z.string().min(1).optional(),
      summary: z.string().min(1).optional(),
      refresh_code: z.number().int().optional(),
      players: z.number().int().min(2).max(4).optional(),
    })
    .strict()
    // The games page shows each displayed Game's genre and summary.
    .refine((game) => !game.displayed || (game.genre && game.summary), {
      message: 'a displayed Game needs a genre and a summary',
    }),
});

const playgrounds = defineCollection({
  loader: tomlFiles('../playgrounds'),
  schema: z
    .object({
      name: z.string().min(1),
      command: z.string().min(1),
      // The playgrounds page shows the summary and the sample session.
      summary: z.string().min(1),
      sample: z.string().min(1),
      description: z.string().min(1),
      network: z.enum(['fetch']).optional(),
    })
    .strict(),
});

export const collections = { games, playgrounds };
