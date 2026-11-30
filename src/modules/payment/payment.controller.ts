import {
  Controller,
  Post,
  Body,
  UseGuards,
  Req,
  Get,
  Param,
  Headers,
  BadRequestException,
  InternalServerErrorException,
  Logger,
} from '@nestjs/common';
import { PaymentService } from './payment.service';
import { StripeService } from './stripe.service';
import { CreateCheckoutDto } from './dto/create-checkout.dto';
import { JwtAuthGuard } from 'src/common/guards/auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { Roles } from 'src/common/decorators/roles.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import * as client from '@prisma/client';
import { Request } from 'express';

@Controller('payments')
export class PaymentController {
  private readonly logger = new Logger(PaymentController.name);

  constructor(
    private readonly paymentService: PaymentService,
    private readonly stripeService: StripeService,
  ) {}

  /**
   * Starts paying a phase or a whole contract in the site's payment window
   * (card or bank). Replaced the hosted checkout page, which took cards only.
   */
  @Post('intent')
  @UseGuards(JwtAuthGuard)
  async createPaymentIntent(
    @Body() dto: CreateCheckoutDto,
    @CurrentUser() user: client.User,
  ) {
    const result = await this.paymentService.createPaymentIntent(dto, user);
    return { success: true, data: result };
  }

  @Post('create-consultation-intent')
  @UseGuards(JwtAuthGuard)
  async createConsultationIntent(@CurrentUser() user: client.User) {
    const result = await this.paymentService.createConsultationIntent(user);
    return { success: true, data: result };
  }

  /**
   * Consultation-fee intent for a visitor with no account (public New Project
   * flow). Deliberately unauthenticated — the intent is bound to the typed
   * email, and the project request that consumes it is checked separately.
   */
  @Post('create-consultation-intent/public')
  async createConsultationIntentPublic(@Body('email') email: string) {
    const result = await this.paymentService.createConsultationIntentPublic(email);
    return { success: true, data: result };
  }

  /**
   * Stripe's delivery contract is the status code: any 2xx means "handled, do
   * not send this again". So every failure here has to answer with a non-2xx,
   * or Stripe drops the event permanently and reports the delivery as a
   * success — a payment taken with nothing recorded against it, and no retry
   * and no failed-delivery alert to show for it.
   */
  @Post('webhook')
  async handleWebhook(
    @Req() req: any,
    @Headers('stripe-signature') signature: string,
  ) {
    if (!req.rawBody) {
      // Only reachable if `rawBody` is turned off in the bootstrap; a
      // configuration fault rather than anything Stripe can fix by retrying.
      this.logger.error(
        'Stripe webhook received without a raw body — check that NestFactory.create is passed rawBody: true.',
      );
      throw new InternalServerErrorException('Raw body not available');
    }

    // `constructWebhookEvent` is typed `any` in StripeService; kept consistent.
    let event: any;
    try {
      event = this.stripeService.constructWebhookEvent(req.rawBody, signature);
    } catch (err) {
      // A bad signature is never worth retrying: the payload is unverified and
      // may not be from Stripe at all.
      this.logger.warn(
        `Stripe webhook signature verification failed: ${(err as Error).message}`,
      );
      throw new BadRequestException('Invalid Stripe signature');
    }

    try {
      await this.paymentService.handleWebhookEvent(event);
      return { received: true };
    } catch (err) {
      // The signature was good, so this is our own failure — a 500 asks Stripe
      // to deliver it again rather than losing a real payment.
      this.logger.error(
        `Failed to handle Stripe webhook ${event?.type ?? 'unknown'}: ${(err as Error).message}`,
      );
      throw new InternalServerErrorException('Webhook handling failed');
    }
  }

  @Post(':id/confirm')
  @UseGuards(JwtAuthGuard)
  async confirmPayment(
    @Param('id') id: string,
    @CurrentUser() user: client.User,
  ) {
    const result = await this.paymentService.confirmPayment(id, user.id);
    return { success: true, data: result };
  }

  @Get('my')
  @UseGuards(JwtAuthGuard)
  async getMyPayments(@CurrentUser() user: client.User) {
    const data = await this.paymentService.getMyPayments(user.id);
    return { success: true, data };
  }

  @Get('status/:projectRequestId')
  @UseGuards(JwtAuthGuard)
  async getPaymentStatus(
    @Param('projectRequestId') projectRequestId: string,
    @CurrentUser() user: client.User,
  ) {
    const data = await this.paymentService.getPaymentStatus(projectRequestId, user);
    return { success: true, data };
  }

  @Get('project/:projectRequestId')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    client.UserRole.SUPER_ADMIN,
    client.UserRole.ADMIN,
    client.UserRole.FINANCE,
    client.UserRole.PROJECT_MANAGER,
  )
  async getProjectPayments(
    @Param('projectRequestId') projectRequestId: string,
  ) {
    const data = await this.paymentService.getProjectPayments(projectRequestId);
    return { success: true, data };
  }
}
