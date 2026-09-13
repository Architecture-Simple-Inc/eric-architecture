import { ArrayNotEmpty, IsArray, IsUUID } from 'class-validator';

export class ReorderMediaAssetsDto {
  /**
   * Every asset on the media, in the order the gallery should read — first to
   * last. The service rejects a list that misses one or names one twice, since
   * a partial list would renumber some assets against stale positions and
   * leave two of them claiming the same place.
   */
  @IsArray()
  @ArrayNotEmpty()
  @IsUUID('4', { each: true })
  assetIds: string[];
}
