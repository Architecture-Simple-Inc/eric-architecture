import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  Param,
  ParseUUIDPipe,
  Patch,
  Post,
  Put,
  Query,
  UploadedFiles,
  UseInterceptors,
} from '@nestjs/common';
import { FilesInterceptor } from '@nestjs/platform-express';
import * as client from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { ProductsService } from './products.service';
import {
  CreateProductDto,
  PlanLicenseDto,
  ProductQueryDto,
  RecordProductFileDto,
  ReorderIdsDto,
  UpdateProductDto,
} from './dto/product.dto';
import { CatalogManager, CatalogViewer } from './catalog.guards';

const IMAGE_MIME = /^image\/(jpeg|png|webp|gif)$/;

@Controller('catalog/products')
export class ProductsController {
  constructor(private readonly products: ProductsService) {}

  // ── Storefront (public) ──────────────────────────────────────────

  @Get()
  async list(@Query() query: ProductQueryDto) {
    return { success: true, data: await this.products.listPublic(query) };
  }

  // ── Admin ────────────────────────────────────────────────────────
  // Declared before ':slugOrId' so "admin" is never read as a slug.

  @Get('admin/all')
  @CatalogViewer()
  async listAdmin(@Query() query: ProductQueryDto) {
    return { success: true, data: await this.products.listAdmin(query) };
  }

  /** The plan agreement new plans start from. */
  @Get('admin/plan-license')
  @CatalogViewer()
  async planLicense() {
    return { success: true, data: await this.products.planLicenseDefault() };
  }

  /** Saves an edited agreement as the default for plans from now on. */
  @Put('admin/plan-license')
  @CatalogManager()
  async savePlanLicense(@Body() dto: PlanLicenseDto) {
    return {
      success: true,
      message: 'Saved. New plans will start with this agreement.',
      data: await this.products.savePlanLicenseDefault(dto.text),
    };
  }

  /** Shop expenses a product's stock can be linked to. */
  @Get('admin/stock-expenses')
  @CatalogManager()
  async stockExpenses() {
    return { success: true, data: await this.products.stockExpenseOptions() };
  }

  @Get('admin/:id')
  @CatalogViewer()
  async getAdmin(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.products.getAdmin(id) };
  }

  @Get(':slugOrId')
  async get(@Param('slugOrId') slugOrId: string) {
    return { success: true, data: await this.products.getPublic(slugOrId) };
  }

  @Post()
  @CatalogManager()
  async create(
    @Body() dto: CreateProductDto,
    @CurrentUser() user: client.User,
  ) {
    return {
      success: true,
      message: 'Product saved as a draft',
      data: await this.products.create(dto, user.id),
    };
  }

  @Patch(':id')
  @CatalogManager()
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateProductDto,
  ) {
    return { success: true, data: await this.products.update(id, dto) };
  }

  @Delete(':id')
  @CatalogManager()
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    return {
      success: true,
      message: 'Product removed. Past orders keep their records.',
      data: await this.products.remove(id),
    };
  }

  @Post(':id/images')
  @CatalogManager()
  @UseInterceptors(
    FilesInterceptor('files', 10, { limits: { fileSize: 10 * 1024 * 1024 } }),
  )
  async addImages(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFiles() files: Express.Multer.File[],
  ) {
    if (!files?.length) throw new BadRequestException('Choose at least one image.');
    const bad = files.find((f) => !IMAGE_MIME.test(f.mimetype));
    if (bad) {
      throw new BadRequestException(
        `${bad.originalname} is not a JPEG, PNG, WebP or GIF image.`,
      );
    }
    return { success: true, data: await this.products.addImages(id, files) };
  }

  @Patch(':id/images/reorder')
  @CatalogManager()
  async reorderImages(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReorderIdsDto,
  ) {
    return {
      success: true,
      data: await this.products.reorderImages(id, dto.ids),
    };
  }

  @Delete(':id/images/:imageId')
  @CatalogManager()
  async removeImage(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('imageId', ParseUUIDPipe) imageId: string,
  ) {
    return { success: true, data: await this.products.removeImage(id, imageId) };
  }

  @Post(':id/files')
  @CatalogManager()
  async recordFile(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: RecordProductFileDto,
  ) {
    return { success: true, data: await this.products.recordFile(id, dto) };
  }

  @Delete(':id/files/:fileId')
  @CatalogManager()
  async removeFile(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('fileId', ParseUUIDPipe) fileId: string,
  ) {
    return { success: true, data: await this.products.removeFile(id, fileId) };
  }
}
