import { OmitType, PartialType } from '@nestjs/mapped-types';
import { IsEnum, IsOptional } from 'class-validator';
import { CreateProjectRequestDto } from './project-request.dto';
import { RequestStatus } from '@prisma/client';

// A promotion is claimed once, at submission, under its row lock. Editing a
// request afterwards must never attach, swap or re-accept one.
export class UpdateProjectRequestDto extends PartialType(
  OmitType(CreateProjectRequestDto, [
    'promotionCode',
    'promotionTermsVersion',
    'promotionTermsAccepted',
  ] as const),
) {
  @IsOptional()
  @IsEnum(RequestStatus)
  status?: RequestStatus;
    email: any;
    appointmentDate: any;
}
