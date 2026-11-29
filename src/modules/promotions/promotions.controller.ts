import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UploadedFile,
  UseGuards,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import * as client from '@prisma/client';
import { JwtAuthGuard } from 'src/common/guards/auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { Roles } from 'src/common/decorators/roles.decorator';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { PromotionsService } from './promotions.service';
import { PromotionSubmissionsService } from './promotion-submissions.service';
import { ShopPromotionsService } from './shop-promotions.service';
import {
  CreatePromotionDto,
  ListPromotionsQueryDto,
  PromotionImageCropDto,
  ReviewCompleteDto,
  SetFeaturedPromotionDto,
  UpdatePromotionDto,
} from './dto/promotion.dto';

const IMAGE_MIME = /^image\/(jpeg|png|webp|gif)$/;

/**
 * Media → Homepage → Promotions. Promotions set prices, so changing them is
 * kept to the studio's owners (SUPER_ADMIN, ADMIN). Media managers and
 * project managers can see them, since they field the resulting traffic.
 */
const Writers = () => Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN);

@Controller('promotions')
@UseGuards(JwtAuthGuard, RolesGuard)
@Roles(
  client.UserRole.SUPER_ADMIN,
  client.UserRole.ADMIN,
  client.UserRole.MEDIA_MANAGER,
  client.UserRole.PROJECT_MANAGER,
)
export class PromotionsController {
  constructor(
    private readonly promotions: PromotionsService,
    private readonly submissions: PromotionSubmissionsService,
    private readonly shopPromotions: ShopPromotionsService,
  ) {}

  /**
   * Fill in the Pending and Results columns: submissions awaiting review and
   * signed contracts for architectural promotions, completed sales for Shop.
   */
  private async withCounts<
    T extends {
      id: string;
      type: client.PromotionType;
      pendingCount: number | null;
      resultsCount: number | null;
    },
  >(rows: T[]): Promise<T[]> {
    const ids = (type: client.PromotionType) =>
      rows.filter((r) => r.type === type).map((r) => r.id);
    const [arch, shop] = await Promise.all([
      this.submissions.countsFor(ids(client.PromotionType.ARCHITECTURAL)),
      this.shopPromotions.salesCountsFor(ids(client.PromotionType.SHOP)),
    ]);
    return rows.map((r) => {
      const a = arch.get(r.id);
      if (a) return { ...r, pendingCount: a.pending, resultsCount: a.signed };
      const sold = shop.get(r.id);
      return sold !== undefined ? { ...r, resultsCount: sold } : r;
    });
  }

  @Get()
  async list(@Query() query: ListPromotionsQueryDto) {
    const [rows, featuredPromotionId] = await Promise.all([
      this.promotions.list(query.archived === 'true'),
      this.promotions.getFeaturedId(),
    ]);
    const data = await this.withCounts(rows);
    return { success: true, data, featuredPromotionId };
  }

  @Get('defaults')
  defaults() {
    return { success: true, data: this.promotions.defaults() };
  }

  @Put('featured')
  @Writers()
  async setFeatured(@Body() dto: SetFeaturedPromotionDto) {
    return {
      success: true,
      data: await this.promotions.setFeatured(dto.promotionId ?? null),
    };
  }

  @Get(':id')
  async get(@Param('id', ParseUUIDPipe) id: string) {
    const [data] = await this.withCounts([await this.promotions.get(id)]);
    return { success: true, data };
  }

  /** Orders bought at a Shop promotion's price. */
  @Get(':id/orders')
  async listOrders(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.shopPromotions.ordersFor(id) };
  }

  /** Submissions (pending, accepted, declined) and their contracts. */
  @Get(':id/submissions')
  async listSubmissions(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.submissions.submissions(id) };
  }

  @Post()
  @Writers()
  async create(
    @Body() dto: CreatePromotionDto,
    @CurrentUser() user: client.User,
  ) {
    return { success: true, data: await this.promotions.create(dto, user.id) };
  }

  @Patch(':id')
  @Writers()
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdatePromotionDto,
  ) {
    return { success: true, data: await this.promotions.update(id, dto) };
  }

  @Delete(':id')
  @Writers()
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.promotions.remove(id) };
  }

  @Post(':id/publish')
  @Writers()
  @HttpCode(HttpStatus.OK)
  async publish(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.promotions.publish(id) };
  }

  @Post(':id/unpublish')
  @Writers()
  @HttpCode(HttpStatus.OK)
  async unpublish(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.promotions.unpublish(id) };
  }

  @Post(':id/end')
  @Writers()
  @HttpCode(HttpStatus.OK)
  async end(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.promotions.end(id) };
  }

  @Post(':id/archive')
  @Writers()
  @HttpCode(HttpStatus.OK)
  async archive(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.promotions.archive(id) };
  }

  @Post(':id/unarchive')
  @Writers()
  @HttpCode(HttpStatus.OK)
  async unarchive(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.promotions.unarchive(id) };
  }

  @Post(':id/duplicate')
  @Writers()
  async duplicate(
    @Param('id', ParseUUIDPipe) id: string,
    @CurrentUser() user: client.User,
  ) {
    return {
      success: true,
      data: await this.promotions.duplicate(id, user.id),
    };
  }

  @Patch(':id/review-complete')
  @Writers()
  async reviewComplete(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReviewCompleteDto,
  ) {
    return {
      success: true,
      data: await this.promotions.setReviewComplete(id, dto.reviewComplete),
    };
  }

  @Post(':id/image')
  @Writers()
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }),
  )
  async uploadImage(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Choose an image.');
    if (!IMAGE_MIME.test(file.mimetype)) {
      throw new BadRequestException('Use a JPEG, PNG, WebP or GIF image.');
    }
    return { success: true, data: await this.promotions.uploadImage(id, file) };
  }

  @Patch(':id/image-crop')
  @Writers()
  async setImageCrop(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: PromotionImageCropDto,
  ) {
    return {
      success: true,
      data: await this.promotions.setImageCrop(id, dto.crop),
    };
  }

  @Delete(':id/image')
  @Writers()
  async removeImage(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.promotions.removeImage(id) };
  }
}
