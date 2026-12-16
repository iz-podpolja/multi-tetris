import { sql } from 'drizzle-orm';
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export enum GameState {
  Created = 'CREATED',
  Started = 'STARTED',
  Completed = 'COMPLETED',
}

function valuesOf<T extends {}>(obj: T): [T[keyof T], ...T[keyof T][]] {
  return Object.values(obj) as [T[keyof T], ...T[keyof T][]];
}

const games = sqliteTable(
  'games',
  {
    id: text('id')
      .notNull()
      .$defaultFn(() => crypto.randomUUID())
      .primaryKey(),
    totalScore: integer('score').notNull(),
    createdAt: text('createdAt').notNull().default(sql`CURRENT_TIMESTAMP`),
    completedAt: text('completedAt'),
    state: text('state', { enum: valuesOf(GameState) }),
    score: integer('score').notNull().default(0),
  },
  () => [],
);

export default games;
export type Game = typeof games.$inferSelect;
export type NewGame = typeof games.$inferInsert;
