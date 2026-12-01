import { forwardRef, Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { CloudinaryStrategy } from 'src/upload/strategies/cloudinary.strategy';
import { FileOptimizerService } from 'src/utils/optimizer/file-optimizer.service';
import { SiteSettingsModule } from 'src/modules/site-settings/site-settings.module';
import { NotificationModule } from 'src/modules/notification/notification.module';
import { PromotionsService } from './promotions.service';
import { PromotionsController } from './promotions.controller';
import { PromotionsPublicController } from './promotions-public.controller';
import { PromotionsScheduler } from './promotions.scheduler';
import { PromotionSubmissionsService } from './promotion-submissions.service';
import { ShopPromotionsService } from './shop-promotions.service';

/**
 * Homepage promotions: the single promotional space, architectural and Shop
 * offers, their terms and limits. Later phases import PromotionsService to
 * tie New Project submissions and Shop orders to a promotion.
 */
@Module({
  imports: [
    PrismaModule,
    SiteSettingsModule,
    // NotificationModule's accept/reject endpoints decide promotional
    // submissions, so the two modules reference each other.
    forwardRef(() => NotificationModule),
  ],
  controllers: [PromotionsController, PromotionsPublicController],
  providers: [
    PromotionsService,
    PromotionSubmissionsService,
    ShopPromotionsService,
    PromotionsScheduler,
    CloudinaryStrategy,
    FileOptimizerService,
  ],
  exports: [
    PromotionsService,
    PromotionSubmissionsService,
    ShopPromotionsService,
  ],
})
export class PromotionsModule {}
