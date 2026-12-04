import {
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import * as client from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { ShopAdminService } from './shop-admin.service';
import {
  ApproveRefundDto,
  CreateShopExpenseDto,
  IssueRefundDto,
  MarkShippedDto,
  OrderListQueryDto,
  OrderRangeQueryDto,
  RejectRefundDto,
  UpdateShopExpenseDto,
} from './dto/shop-admin.dto';
import { ShopOrderManager } from './catalog.guards';

/** The Catalog's Orders panel: orders, fulfilment, refunds, expenses and reports. */
@Controller('catalog/orders')
@ShopOrderManager()
export class ShopAdminController {
  constructor(private readonly admin: ShopAdminService) {}

  @Get()
  async list(@Query() q: OrderListQueryDto) {
    return { success: true, data: await this.admin.list(q) };
  }

  @Get('years')
  async years() {
    return { success: true, data: await this.admin.years() };
  }

  @Get('summary')
  async summary(@Query() q: OrderRangeQueryDto) {
    return { success: true, data: await this.admin.summary(q) };
  }

  @Get('report')
  async report(@Query() q: OrderRangeQueryDto) {
    return { success: true, data: await this.admin.report(q) };
  }

  @Get('expenses')
  async expenses(@Query() q: OrderRangeQueryDto) {
    return { success: true, data: await this.admin.listExpenses(q) };
  }

  @Post('expenses')
  async createExpense(
    @Body() dto: CreateShopExpenseDto,
    @CurrentUser() user: client.User,
  ) {
    return { success: true, data: await this.admin.createExpense(dto, user.id) };
  }

  @Patch('expenses/:expenseId')
  async updateExpense(
    @Param('expenseId', ParseUUIDPipe) id: string,
    @Body() dto: UpdateShopExpenseDto,
  ) {
    return { success: true, data: await this.admin.updateExpense(id, dto) };
  }

  @Delete('expenses/:expenseId')
  async deleteExpense(@Param('expenseId', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.admin.deleteExpense(id) };
  }

  @Post('refund-requests/:requestId/approve')
  async approve(
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Body() dto: ApproveRefundDto,
    @CurrentUser() user: client.User,
  ) {
    return {
      success: true,
      message: 'Refund issued',
      data: await this.admin.approveRefund(requestId, dto, user.id),
    };
  }

  @Post('refund-requests/:requestId/reject')
  async reject(
    @Param('requestId', ParseUUIDPipe) requestId: string,
    @Body() dto: RejectRefundDto,
    @CurrentUser() user: client.User,
  ) {
    return {
      success: true,
      data: await this.admin.rejectRefund(requestId, dto.note, user.id),
    };
  }

  // ':id' routes last, after every fixed path above.
  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.admin.get(id) };
  }

  @Patch(':id/ship')
  async ship(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: MarkShippedDto,
  ) {
    return { success: true, data: await this.admin.markShipped(id, dto) };
  }

  @Post(':id/refunds')
  async issueRefund(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: IssueRefundDto,
    @CurrentUser() user: client.User,
  ) {
    return {
      success: true,
      message: 'Refund issued',
      data: await this.admin.issueRefund(id, dto, user.id),
    };
  }
}
