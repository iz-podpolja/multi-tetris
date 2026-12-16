import { sql } from 'drizzle-orm';
import { sqliteTable, text } from 'drizzle-orm/sqlite-core';

const users = sqliteTable(
  'users',
  {
    id: text('id')
      .notNull()
      .$defaultFn(() => crypto.randomUUID())
      .primaryKey(),
    name: text('name'),
    createdAt: text('createdAt').notNull().default(sql`CURRENT_TIMESTAMP`),
  },
  () => [],
);

export default users;
export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
