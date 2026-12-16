import { int, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core';
import games from './games';
import users from './users';

const usersToGames = sqliteTable(
  'user_games',
  {
    userId: text('uid')
      .notNull()
      .references(() => users.id),
    gameId: text('gid')
      .notNull()
      .references(() => games.id),
    score: int('score').notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.gameId, table.userId] })],
);

export default usersToGames;
export type UserToGames = typeof usersToGames.$inferSelect;
export type NewUserToGames = typeof usersToGames.$inferInsert;
