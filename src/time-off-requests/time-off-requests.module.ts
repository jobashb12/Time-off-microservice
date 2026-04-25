import { Module } from '@nestjs/common';
import { TimeOffRequestsController } from './time-off-requests.controller';
import { TimeOffRequestsService } from './time-off-requests.service';
import { LeaveBalancesModule } from '../leave-balances/leave-balances.module';
import { HcmModule } from '../hcm/hcm.module';
import { EmployeesModule } from '../employees/employees.module';
import { LocationsModule } from '../locations/locations.module';

@Module({
  imports: [LeaveBalancesModule, HcmModule, EmployeesModule, LocationsModule],
  controllers: [TimeOffRequestsController],
  providers: [TimeOffRequestsService],
  exports: [TimeOffRequestsService],
})
export class TimeOffRequestsModule {}
