import {
  IsBoolean,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
} from 'class-validator';

/**
 * Set one device's homepage image. Send exactly one of:
 * - `assetId`: use another of the project's photos (its own crop applies);
 * - `publicId`: an image uploaded straight to Cloudinary for the home page;
 * - `reset: true`: go back to the cover photo.
 */
export class SetHomeImageDto {
  @IsOptional()
  @IsUUID()
  assetId?: string;

  @IsOptional()
  @IsString()
  @Matches(/^architecture-simple\/media\/home\/[\w\-./]+$/, {
    message: 'publicId must be an image uploaded for the home page',
  })
  publicId?: string;

  @IsOptional()
  @IsBoolean()
  reset?: boolean;
}
