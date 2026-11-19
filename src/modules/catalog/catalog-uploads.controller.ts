import { Body, Controller, Post } from '@nestjs/common';
import { CloudinaryStrategy } from 'src/upload/strategies/cloudinary.strategy';
import { SignUploadDto } from './dto/studio-video.dto';
import { CATALOG_FOLDERS } from './catalog.constants';
import { CatalogManager } from './catalog.guards';

/**
 * Signatures for uploading large files straight from the browser to
 * Cloudinary. The resulting public ID is then sent to the product or video
 * endpoint, which checks it before recording it.
 */
@Controller('catalog/uploads')
export class CatalogUploadsController {
  constructor(private readonly cloudinary: CloudinaryStrategy) {}

  @Post('sign')
  @CatalogManager()
  sign(@Body() dto: SignUploadDto) {
    const data =
      dto.kind === 'studio-video'
        ? this.cloudinary.signDirectUpload({
            folder: CATALOG_FOLDERS.studioVideos,
            resourceType: 'video',
            type: 'upload',
          })
        : // Paid downloads: "authenticated" means Cloudinary serves them only
          // through a signed, expiring link issued after purchase.
          this.cloudinary.signDirectUpload({
            folder: CATALOG_FOLDERS.productFiles,
            resourceType: 'auto',
            type: 'authenticated',
          });
    return { success: true, data };
  }
}
