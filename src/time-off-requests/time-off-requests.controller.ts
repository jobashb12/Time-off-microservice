import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiQuery } from '@nestjs/swagger';
import { TimeOffRequestsService } from './time-off-requests.service';
import type {
  CreateTimeOffRequestDto,
  ApproveRejectDto,
  RequestStatus,
} from './time-off-requests.service';

@ApiTags('time-off-requests')
@Controller('time-off-requests')
export class TimeOffRequestsController {
  constructor(private readonly service: TimeOffRequestsService) {}

  // ─── Employee: Submit new request ───
  @Post()
  @ApiOperation({ summary: 'Employee submits a new time-off request' })
  create(@Body() dto: CreateTimeOffRequestDto) {
    return this.service.createRequest(dto);
  }

  // ─── Manager: View all pending requests ───
  @Get('pending')
  @ApiOperation({ summary: 'Get all pending requests (for managers)' })
  getPending() {
    return this.service.findPending();
  }

  // ─── Get single request ───
  @Get(':id')
  @ApiOperation({ summary: 'Get a specific time-off request by ID' })
  findOne(@Param('id') id: string) {
    return this.service.findById(id);
  }

  // ─── Get requests by employee ───
  @Get('employee/:employeeId')
  @ApiOperation({ summary: 'Get all requests for a specific employee' })
  @ApiQuery({
    name: 'status',
    required: false,
    enum: ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED'],
  })
  findByEmployee(
    @Param('employeeId') employeeId: string,
    @Query('status') status?: RequestStatus,
  ) {
    return this.service.findByEmployee(employeeId, status);
  }

  // ─── Manager: Approve request ───
  @Patch(':id/approve')
  @ApiOperation({
    summary: 'Manager approves a time-off request',
    description:
      'Fetches fresh HCM balance before approving. Fails safely if HCM is unreachable.',
  })
  approve(@Param('id') id: string, @Body() dto: ApproveRejectDto) {
    return this.service.approveRequest(id, dto);
  }

  // ─── Manager: Reject request ───
  @Patch(':id/reject')
  @ApiOperation({ summary: 'Manager rejects a time-off request' })
  reject(@Param('id') id: string, @Body() dto: ApproveRejectDto) {
    return this.service.rejectRequest(id, dto);
  }

  // ─── Employee/Manager: Cancel request ───
  @Patch(':id/cancel')
  @ApiOperation({
    summary:
      'Cancel a pending or approved request (restores balance if approved)',
  })
  cancel(@Param('id') id: string) {
    return this.service.cancelRequest(id);
  }
}
