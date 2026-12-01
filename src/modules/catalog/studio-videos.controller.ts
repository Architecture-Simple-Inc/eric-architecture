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
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import * as client from '@prisma/client';
import { CurrentUser } from 'src/common/decorators/current-user.decorator';
import { StudioVideosService } from './studio-videos.service';
import {
  CreateStudioVideoDto,
  FeatureStudioVideoDto,
  StudioVideoQueryDto,
  UpdateStudioVideoDto,
} from './dto/studio-video.dto';
import { ReorderIdsDto } from './dto/product.dto';
import { CatalogManager, CatalogViewer } from './catalog.guards';

const IMAGE_MIME = /^image\/(jpeg|png|webp|gif)$/;

@Controller('catalog/studio-videos')
export class StudioVideosController {
  constructor(private readonly videos: StudioVideosService) {}

  /** Published videos for the From the Studio page. */
  @Get()
  async list(@Query() query: StudioVideoQueryDto) {
    return { success: true, data: await this.videos.listPublic(query) };
  }

  /** The video on the home page hero, or null. Public. */
  @Get('home')
  async homeFeature() {
    return { success: true, data: await this.videos.homeFeature() };
  }

  @Get('admin/all')
  @CatalogViewer()
  async listAdmin(@Query() query: StudioVideoQueryDto) {
    return { success: true, data: await this.videos.listAdmin(query) };
  }

  @Post()
  @CatalogManager()
  async create(
    @Body() dto: CreateStudioVideoDto,
    @CurrentUser() user: client.User,
  ) {
    return { success: true, data: await this.videos.create(dto, user.id) };
  }

  // Before ':id' so "reorder" is never read as an id.
  @Patch('reorder')
  @CatalogManager()
  async reorder(@Body() dto: ReorderIdsDto) {
    return { success: true, data: await this.videos.reorder(dto.ids) };
  }

  @Patch(':id')
  @CatalogManager()
  async update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateStudioVideoDto,
  ) {
    return { success: true, data: await this.videos.update(id, dto) };
  }

  /** Puts the video on the home page with the chosen frame. */
  @Put(':id/home')
  @CatalogManager()
  async featureOnHome(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: FeatureStudioVideoDto,
  ) {
    return { success: true, data: await this.videos.featureOnHome(id, dto) };
  }

  @Delete(':id/home')
  @CatalogManager()
  async removeFromHome(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.videos.removeFromHome(id) };
  }

  @Delete(':id')
  @CatalogManager()
  async remove(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.videos.remove(id) };
  }

  @Post(':id/thumbnail')
  @CatalogManager()
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }),
  )
  async setThumbnail(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Choose a thumbnail image.');
    if (!IMAGE_MIME.test(file.mimetype)) {
      throw new BadRequestException('Thumbnail must be a JPEG, PNG, WebP or GIF image.');
    }
    return { success: true, data: await this.videos.setThumbnail(id, file) };
  }

  @Delete(':id/thumbnail')
  @CatalogManager()
  async clearThumbnail(@Param('id', ParseUUIDPipe) id: string) {
    return { success: true, data: await this.videos.clearThumbnail(id) };
  }
}
