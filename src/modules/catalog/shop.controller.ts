import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  Req,
  Res,
  StreamableFile,
  UseGuards,
} from '@nestjs/common';
import type { Response } from 'express';
import * as client from '@prisma/client';
import { JwtAuthGuard } from 'src/common/guards/auth.guard';
import { JwtOptionalAuthGuard } from 'src/common/guards/optional-auth.guard';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { ShopCheckoutService } from './shop-checkout.service';
import { ShopOrdersService } from './shop-orders.service';
import { DiscountCodesService } from './discount-codes.service';
import {
  CheckoutDto,
  CreateDiscountCodeDto,
  OrderTokenQueryDto,
  QuoteDto,
  RefundRequestDto,
  UpdateDiscountCodeDto,
} from './dto/checkout.dto';
import { CatalogManager } from './catalog.guards';

/**
 * The storefront's checkout and order pages. Guests have no login, so an order
 * is reached with its secret token — the one in the receipt email's link.
 */
@Controller('shop')
export class ShopController {
  constructor(
    private readonly checkout: ShopCheckoutService,
    private readonly orders: ShopOrdersService,
  ) {}

  /** Price the bag for the cart page. Creates nothing. */
  @Post('quote')
  @HttpCode(200)
  async quote(@Body() dto: QuoteDto) {
    return { success: true, data: await this.checkout.quote(dto) };
  }

  /** Create the order and its PaymentIntent. Logged-in buyers get it on their account. */
  @Post('checkout')
  @UseGuards(JwtOptionalAuthGuard)
  async create(@Body() dto: CheckoutDto, @Req() req: { user?: client.User | null }) {
    return { success: true, data: await this.checkout.checkout(dto, req.user?.id ?? null) };
  }

  @Get('orders/mine')
  @UseGuards(JwtAuthGuard)
  async mine(@CurrentUser() user: client.User) {
    return { success: true, data: await this.orders.mine(user) };
  }

  @Get('orders/:id')
  async view(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: OrderTokenQueryDto,
  ) {
    return { success: true, data: await this.orders.view(id, q.token) };
  }

  /** The PDF receipt (also attached to the confirmation email). */
  @Get('orders/:id/receipt')
  async receipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: OrderTokenQueryDto,
    @Res({ passthrough: true }) res: Response,
  ) {
    const pdf = await this.orders.receiptPdf(id, q.token);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${pdf.filename}"`,
      'Cache-Control': 'private, no-store',
    });
    return new StreamableFile(pdf.content);
  }

  @Post('orders/:id/confirm')
  @HttpCode(200)
  async confirm(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: OrderTokenQueryDto,
  ) {
    return { success: true, data: await this.orders.confirm(id, q.token) };
  }

  /** The buyer closed the payment window; drop the unpaid order. */
  @Post('orders/:id/cancel')
  @HttpCode(200)
  async cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: OrderTokenQueryDto,
  ) {
    await this.checkout.cancelPendingOrder(id, q.token);
    return { success: true, data: { id } };
  }

  @Get('orders/:id/items/:itemId/files/:fileId')
  async download(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('itemId', ParseUUIDPipe) itemId: string,
    @Param('fileId', ParseUUIDPipe) fileId: string,
    @Query() q: OrderTokenQueryDto,
  ) {
    return {
      success: true,
      data: await this.orders.download(id, q.token, itemId, fileId),
    };
  }

  @Post('orders/:id/refund-requests')
  async requestRefund(
    @Param('id', ParseUUIDPipe) id: string,
    @Query() q: OrderTokenQueryDto,
    @Body() dto: RefundRequestDto,
  ) {
    return {
      success: true,
      message: 'Refund request received',
      data: await this.orders.requestRefund(id, q.token, dto.reason),
    };
  }
}

/** Discount codes, managed in the Catalog. */
@Controller('catalog/discount-codes')
export class DiscountCodesController {
  constructor(private readonly codes: DiscountCodesService) {}

  @Get()
  @CatalogManager()
  async list() {
    return { success: true, data: await this.codes.list() };
  }

  @Post()
  @CatalogManager()
  async create(@Body() dto: CreateDiscountCodeDto) {
    return { success: true, data: await this.codes.create(dto) };
  }

  @Patch(':id')
  @CatalogManager()
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDiscountCodeDto,
  ) {
    return { success: true, data: await this.codes.update(id, dto) };
  }

  @Delete(':id')
  @CatalogManager()
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.codes.remove(id) };
  }
}
