import {
  Injectable,
  Inject,
  NotFoundException,
  ConflictException,
} from '@nestjs/common';
import Database from 'better-sqlite3';
import { DATABASE_TOKEN } from '../database/database.module';
import { v4 as uuidv4 } from 'uuid';

export interface Employee {
  id: string;
  name: string;
  email: string;
  hcm_id: string;
  created_at: string;
  updated_at: string;
}

export interface CreateEmployeeDto {
  name: string;
  email: string;
  hcmId: string;
}

@Injectable()
export class EmployeesService {
  constructor(@Inject(DATABASE_TOKEN) private readonly db: Database.Database) {}

  create(dto: CreateEmployeeDto): Employee {
    const existing = this.db
      .prepare('SELECT id FROM employees WHERE email = ? OR hcm_id = ?')
      .get(dto.email, dto.hcmId);

    if (existing) {
      throw new ConflictException(
        'Employee with this email or HCM ID already exists',
      );
    }

    const id = uuidv4();
    this.db
      .prepare(
        'INSERT INTO employees (id, name, email, hcm_id) VALUES (?, ?, ?, ?)',
      )
      .run(id, dto.name, dto.email, dto.hcmId);

    return this.findById(id);
  }

  findById(id: string): Employee {
    const employee = this.db
      .prepare('SELECT * FROM employees WHERE id = ?')
      .get(id) as Employee;

    if (!employee) {
      throw new NotFoundException(`Employee ${id} not found`);
    }
    return employee;
  }

  findAll(): Employee[] {
    return this.db
      .prepare('SELECT * FROM employees ORDER BY name')
      .all() as Employee[];
  }

  findByHcmId(hcmId: string): Employee | null {
    return this.db
      .prepare('SELECT * FROM employees WHERE hcm_id = ?')
      .get(hcmId) as Employee | null;
  }
}
