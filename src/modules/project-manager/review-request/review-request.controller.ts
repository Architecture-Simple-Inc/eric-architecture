import {
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  UseGuards,
} from '@nestjs/common';
import * as client from '@prisma/client';
import { JwtAuthGuard } from 'src/common/guards/auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { Roles } from 'src/common/decorators/roles.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { ReviewRequestService } from './review-request.service';

@Controller('review-requests')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(
  client.UserRole.SUPER_ADMIN,
  client.UserRole.ADMIN,
  client.UserRole.PROJECT_MANAGER,
)
export class ReviewRequestController {
  constructor(private readonly reviewRequests: ReviewRequestService) {}

  @Get(':projectRequestId')
  async get(@Param('projectRequestId', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.reviewRequests.get(id) };
  }

  @Get(':projectRequestId/preview')
  async preview(@Param('projectRequestId', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.reviewRequests.preview(id) };
  }

  @Post(':projectRequestId/send')
  @HttpCode(HttpStatus.OK)
  async send(
    @Param('projectRequestId', ParseUUIDPipe) id: string,
    @CurrentUser() user: client.User,
  ) {
    const data = await this.reviewRequests.resend(id, user.id);
    return { success: true, message: 'Review request sent.', data };
  }
}
