import { Module, Global } from '@nestjs/common';
import Database from 'better-sqlite3';
import { createDatabase } from './database';

export const DATABASE_TOKEN = 'DATABASE';

@Global()
@Module({
  providers: [
    {
      provide: DATABASE_TOKEN,
      useFactory: () => createDatabase(),
    },
  ],
  exports: [DATABASE_TOKEN],
})
export class DatabaseModule {}
