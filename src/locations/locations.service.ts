import {
  Injectable,
  Inject,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import Database from 'better-sqlite3';
import { DATABASE_TOKEN } from '../database/database.module';
import { v4 as uuidv4 } from 'uuid';

export interface Location {
  id: string;
  name: string;
  code: string;
  created_at: string;
}

export interface CreateLocationDto {
  name: string;
  code: string;
}

@Injectable()
export class LocationsService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: Database.Database) {}

  create(dto: CreateLocationDto): Location {
    const existing = this.db
      .prepare('SELECT id FROM locations WHERE code = ?')
      .get(dto.code.toUpperCase());

    if (existing) {
      throw new ConflictException(
        `Location with code ${dto.code} already exists`,
      );
    }

    const id = uuidv4();
    this.db
      .prepare('INSERT INTO locations (id, name, code) VALUES (?, ?, ?)')
      .run(id, dto.name, dto.code.toUpperCase());

    return this.findById(id);
  }

  findById(id: string): Location {
    const location = this.db
      .prepare('SELECT * FROM locations WHERE id = ?')
      .get(id) as Location;

    if (!location) {
      throw new NotFoundException(`Location ${id} not found`);
    }
    return location;
  }

  findByCode(code: string): Location | null {
    return this.db
      .prepare('SELECT * FROM locations WHERE code = ?')
      .get(code.toUpperCase()) as Location | null;
  }

  findAll(): Location[] {
    return this.db
      .prepare('SELECT * FROM locations ORDER BY name')
      .all() as Location[];
  }
}
