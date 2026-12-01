import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PromotionsService } from './promotions.service';

/** Starts scheduled promotions and expires date-range ones, once a minute. */
@Injectable()
export class PromotionsScheduler {
  private readonly logger = new Logger(PromotionsScheduler.name);
  private running = false;

  constructor(private readonly promotions: PromotionsService) {}

  @Cron(CronExpression.EVERY_MINUTE)
  async tick() {
    // A slow database must not stack up overlapping runs on this instance.
    if (this.running) return;
    this.running = true;
    try {
      await this.promotions.runSchedule();
    } catch (err) {
      this.logger.error('Promotion schedule run failed', err as Error);
    } finally {
      this.running = false;
    }
  }
}
