// src/app.module.ts
import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { DatabaseModule } from './database/database.module';
import { EmployeesModule } from './employees/employees.module';
import { LocationsModule } from './locations/locations.module';
import { LeaveBalancesModule } from './leave-balances/leave-balances.module';
import { TimeOffRequestsModule } from './time-off-requests/time-off-requests.module';
import { SyncModule } from './sync/sync.module';
import { HcmModule } from './hcm/hcm.module';

@Module({
  imports: [
    ConfigModule.forRoot({ isGlobal: true }),
    DatabaseModule,
    HcmModule,
    EmployeesModule,
    LocationsModule,
    LeaveBalancesModule,
    TimeOffRequestsModule,
    SyncModule,
  ],
})
export class AppModule {}
