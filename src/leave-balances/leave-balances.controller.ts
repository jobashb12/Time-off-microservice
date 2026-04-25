import { Controller, Get, Param, Query } from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { LeaveBalancesService } from './leave-balances.service';

@ApiTags('leave-balances')
@Controller('employees/:employeeId/balances')
export class LeaveBalancesController {
  constructor(private readonly leaveBalancesService: LeaveBalancesService) {}

  @Get()
  @ApiOperation({ summary: 'Get all leave balances for an employee' })
  getAll(@Param('employeeId') employeeId: string) {
    return this.leaveBalancesService.getEmployeeBalances(employeeId);
  }

  @Get(':locationId')
  @ApiOperation({
    summary: 'Get leave balance for employee at a specific location',
  })
  @ApiQuery({ name: 'leaveType', required: false, example: 'ANNUAL' })
  getOne(
    @Param('employeeId') employeeId: string,
    @Param('locationId') locationId: string,
    @Query('leaveType') leaveType?: string,
  ) {
    return this.leaveBalancesService.getBalance(
      employeeId,
      locationId,
      leaveType || 'ANNUAL',
    );
  }
}
