import { Module } from '@nestjs/common';
import { ConfigModule } from '@nestjs/config';
import { FinancialController } from './financial.controller';
import { FinancialService } from './financial.service';
import { FinancialLogService } from './financial-log.service';
import { MercuryService } from './mercury.service';
import { PrismaModule } from '../../prisma/prisma.module';
import { NotificationModule } from '../notification/notification.module';
import { InvoiceModule } from '../project-manager/invoice/invoice.module';
import { SiteSettingsModule } from '../site-settings/site-settings.module';
import { CloudinaryStrategy } from 'src/upload/strategies/cloudinary.strategy';
import { FileOptimizerService } from 'src/utils/optimizer/file-optimizer.service';

@Module({
  imports: [
    PrismaModule,
    ConfigModule,
    NotificationModule,
    InvoiceModule,
    SiteSettingsModule,
  ],
  controllers: [FinancialController],
  providers: [
    FinancialService,
    FinancialLogService,
    MercuryService,
    // Expense receipts are stored in Cloudinary.
    CloudinaryStrategy,
    FileOptimizerService,
  ],
  exports: [FinancialService, MercuryService],
})
export class FinancialModule {}
