import { Module } from '@nestjs/common';
import { PrismaModule } from 'src/prisma/prisma.module';
import { MailerModule } from 'src/utils/email/email.module';
import { SiteSettingsModule } from 'src/modules/site-settings/site-settings.module';
import { ReviewRequestService } from './review-request.service';
import { ReviewRequestController } from './review-request.controller';

@Module({
  imports: [PrismaModule, MailerModule, SiteSettingsModule],
  controllers: [ReviewRequestController],
  providers: [ReviewRequestService],
  exports: [ReviewRequestService],
})
export class ReviewRequestModule {}
