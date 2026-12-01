import { Module } from '@nestjs/common';
import { CloudinaryStrategy } from 'src/upload/strategies/cloudinary.strategy';
import { FileOptimizerService } from 'src/utils/optimizer/file-optimizer.service';
import { MailerModule } from 'src/utils/email/email.module';
import { PromotionsModule } from '../promotions/promotions.module';
import { PaymentModule } from '../payment/payment.module';
import { ProductsController } from './products.controller';
import { ProductsService } from './products.service';
import { StudioVideosController } from './studio-videos.controller';
import { StudioVideosService } from './studio-videos.service';
import { CatalogUploadsController } from './catalog-uploads.controller';
import { DiscountCodesController, ShopController } from './shop.controller';
import { ShopCheckoutService } from './shop-checkout.service';
import { ShopOrdersService } from './shop-orders.service';
import { ShopEmailsService } from './shop-emails.service';
import { DiscountCodesService } from './discount-codes.service';
import { ShopAdminController } from './shop-admin.controller';
import { ShopAdminService } from './shop-admin.service';

/**
 * The Catalog: Shop products and From the Studio videos, plus the Shop's
 * checkout and orders. Stripe payments arrive through PaymentModule's webhook
 * and are handed back here (see ShopCheckoutService.onModuleInit).
 */
@Module({
  // PromotionsModule: Shop promotions price items and hold their units.
  imports: [PaymentModule, MailerModule, PromotionsModule],
  controllers: [
    ProductsController,
    StudioVideosController,
    CatalogUploadsController,
    ShopController,
    DiscountCodesController,
    ShopAdminController,
  ],
  providers: [
    ProductsService,
    StudioVideosService,
    ShopCheckoutService,
    ShopOrdersService,
    ShopEmailsService,
    DiscountCodesService,
    ShopAdminService,
    CloudinaryStrategy,
    FileOptimizerService,
  ],
  exports: [ProductsService, StudioVideosService, ShopOrdersService],
})
export class CatalogModule {}
