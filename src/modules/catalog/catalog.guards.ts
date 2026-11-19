import { applyDecorators, UseGuards } from '@nestjs/common';
import { UserRole } from '@prisma/client';
import { JwtAuthGuard } from 'src/common/guards/auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { SectionGuard } from 'src/common/guards/section.guard';
import { Roles } from 'src/common/decorators/roles.decorator';
import { Section } from 'src/common/decorators/section.decorator';
import { MediaRoles } from 'src/common/constant/roles.constant';

/**
 * Creating, editing, pricing and removing Catalog items. The same roles that
 * may change the media library — the Catalog lives in that dashboard tab.
 */
export const CatalogManager = () =>
  applyDecorators(UseGuards(JwtAuthGuard, RolesGuard), Roles(...MediaRoles));

/**
 * Reading the Catalog's admin lists, drafts included. Also open to employees
 * who have been granted the Media (Catalog) section, as the media library is.
 */
export const CatalogViewer = () =>
  applyDecorators(
    UseGuards(JwtAuthGuard, RolesGuard, SectionGuard),
    Roles(...MediaRoles, UserRole.EMPLOYEE),
    Section('media'),
  );

/**
 * Orders, refunds, shop expenses and reports: customers' personal details and
 * the Shop's money. The Catalog's managers plus Finance — and, unlike the
 * product lists, not employees, whatever sections they hold.
 */
export const ShopOrderManager = () =>
  applyDecorators(
    UseGuards(JwtAuthGuard, RolesGuard),
    Roles(UserRole.SUPER_ADMIN, UserRole.ADMIN, UserRole.MEDIA_MANAGER, UserRole.FINANCE),
  );
