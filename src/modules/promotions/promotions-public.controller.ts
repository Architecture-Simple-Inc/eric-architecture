import { Controller, Get, NotFoundException, Param } from '@nestjs/common';
import { PromotionsService } from './promotions.service';

/** No sign-in: the homepage space and the "View Offer Details" page. */
@Controller('public/promotions')
export class PromotionsPublicController {
  constructor(private readonly promotions: PromotionsService) {}

  @Get('featured')
  async featured() {
    return { success: true, data: await this.promotions.getFeaturedPublic() };
  }

  @Get(':code')
  async byCode(@Param('code') code: string) {
    if (!/^[A-Za-z0-9-]{2,24}$/.test(code)) {
      throw new NotFoundException('This offer could not be found.');
    }
    return { success: true, data: await this.promotions.getPublicByCode(code) };
  }
}
