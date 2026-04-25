import { Module } from '@nestjs/common';
import { SyncController } from './sync.controller';
import { SyncService } from './sync.service';
import { HcmModule } from '../hcm/hcm.module';
import { LeaveBalancesModule } from '../leave-balances/leave-balances.module';
import { EmployeesModule } from '../employees/employees.module';
import { LocationsModule } from '../locations/locations.module';

@Module({
  imports: [HcmModule, LeaveBalancesModule, EmployeesModule, LocationsModule],
  controllers: [SyncController],
  providers: [SyncService],
  exports: [SyncService],
})
export class SyncModule {}
