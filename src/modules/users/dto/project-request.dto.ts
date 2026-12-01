import {
  IsString,
  IsEmail,
  IsEnum,
  IsBoolean,
  IsDateString,
  MaxLength,
  MinLength,
  IsNotEmpty,
  IsOptional,
  IsInt,
  Matches,
  Min,
} from 'class-validator';
import { Transform } from 'class-transformer';
import { ServiceType, ProjectCategory } from '@prisma/client';

export class CreateProjectRequestDto {
  // Required client info
  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(50)
  clientFirstName!: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(2)
  @MaxLength(50)
  clientLastName!: string;

  @IsEmail()
  @IsNotEmpty()
  email!: string;

  @IsString()
  @IsNotEmpty()
  @MinLength(3)
  @MaxLength(200)
  projectName!: string;

  @IsEnum(ServiceType)
  @IsNotEmpty()
  serviceType!: ServiceType;

  @IsString()
  @IsNotEmpty()
  paymentIntentId!: string;

  // Optional fields. Every one of these needs @IsOptional(): the client omits
  // empty fields from the multipart body, and without it class-validator fails
  // an absent property against @IsString().
  @IsString()
  @IsOptional()
  @MaxLength(50)
  clientMiddleName?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  companyName?: string;

  @IsString()
  @IsOptional()
  @MaxLength(20)
  phone?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  country?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  state?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  city?: string;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  streetAddress?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  aptSuiteUnit?: string;

  @IsString()
  @IsOptional()
  @MaxLength(20)
  zipCode?: string;

  @IsString()
  @IsOptional()
  additionalComments?: string;

  // Multipart sends booleans as strings. enableImplicitConversion runs Boolean("false")
  // before this transform, so read the untouched value off `obj` rather than `value`.
  @Transform(({ obj }) => {
    const raw = obj?.projectLocationSameAsClient;
    if (raw === undefined || raw === null || raw === '') return undefined;
    return raw === true || raw === 'true';
  })
  @IsBoolean()
  @IsOptional()
  projectLocationSameAsClient?: boolean;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  projectCountry?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  projectState?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  projectCity?: string;

  @IsString()
  @IsOptional()
  @MaxLength(255)
  projectStreetAddress?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  projectAptSuiteUnit?: string;

  @IsString()
  @IsOptional()
  @MaxLength(20)
  projectZipCode?: string;

  // Free text captured when the client picks "Other" for service / project type
  @IsString()
  @IsOptional()
  @MaxLength(200)
  serviceTypeOther?: string;

  @IsEnum(ProjectCategory)
  @IsOptional()
  projectCategory?: ProjectCategory;

  @IsString()
  @IsOptional()
  @MaxLength(200)
  projectCategoryOther?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  projectSize?: string;

  @IsString()
  @IsOptional()
  projectTimeline?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  budgetRange?: string;

  @IsString()
  @IsOptional()
  preferredArchitecturalStyle?: string;

  @IsString()
  @IsOptional()
  siteConstraints?: string;

  @IsString()
  @IsOptional()
  sustainabilityGoals?: string;

  @IsString()
  @IsOptional()
  specialRequirements?: string;

  @IsDateString()
  @IsOptional()
  appointmentDate?: string;

  @IsString()
  @IsOptional()
  appointmentTime?: string;

  @IsString()
  @IsOptional()
  appointmentType?: string;

  // ── In-person meeting address ────────────────────────────────────────────
  // Only sent for in-person appointments. The client sends the parts; the
  // service composes `meetingLocation` from them, so it is not accepted here.
  @IsString()
  @IsOptional()
  @MaxLength(255)
  meetingStreetAddress?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  meetingAptSuiteUnit?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  meetingCity?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  meetingState?: string;

  @IsString()
  @IsOptional()
  @MaxLength(20)
  meetingZipCode?: string;

  @IsString()
  @IsOptional()
  @MaxLength(100)
  meetingCountry?: string;

  @IsString()
  @IsOptional()
  additionalNotes?: string;

  // ── Promotion (architectural specials) ─────────────────────────────────
  // Sent when the visitor arrived through /new-project?promo=CODE. The server
  // re-checks that the promotion is still open and that the terms version is
  // the current one; see PromotionSubmissionsService.resolveClaim.

  @IsString()
  @IsOptional()
  @Matches(/^[A-Za-z0-9-]{2,24}$/)
  promotionCode?: string;

  @Transform(({ obj }) => {
    const raw = obj?.promotionTermsVersion;
    if (raw === undefined || raw === null || raw === '') return undefined;
    return Number(raw);
  })
  @IsInt()
  @Min(1)
  @IsOptional()
  promotionTermsVersion?: number;

  @Transform(({ obj }) => {
    const raw = obj?.promotionTermsAccepted;
    if (raw === undefined || raw === null || raw === '') return undefined;
    return raw === true || raw === 'true';
  })
  @IsBoolean()
  @IsOptional()
  promotionTermsAccepted?: boolean;
}
