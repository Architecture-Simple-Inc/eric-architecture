import {
  Controller,
  Get,
  Patch,
  Body,
  Query,
  UseGuards,
  BadRequestException,
} from '@nestjs/common';
import {
  SiteSettingsService,
  parseTimeToMinutes,
  normaliseWeekdays,
  isValidTimeZone,
} from './site-settings.service';
import { JwtAuthGuard } from 'src/common/guards/auth.guard';
import { RolesGuard } from 'src/common/guards/roles.guard';
import { Roles } from 'src/common/decorators/roles.decorator';
import * as client from '@prisma/client';

@Controller('site-settings')
export class SiteSettingsController {
  constructor(private readonly siteSettingsService: SiteSettingsService) {}

  // Public: the New Project wizard shows the fee before a visitor has an
  // account (account-less inquiry flow). It's just a price, not sensitive.
  @Get('consultation-fee')
  async getConsultationFee() {
    const feeUsd = await this.siteSettingsService.getConsultationFeeUsd();
    return { success: true, data: { feeUsd } };
  }

  @Patch('consultation-fee')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    client.UserRole.SUPER_ADMIN,
    client.UserRole.PROJECT_MANAGER,
    client.UserRole.FINANCE,
  )
  async updateConsultationFee(@Body('feeUsd') feeUsd: number) {
    if (typeof feeUsd !== 'number' || !Number.isFinite(feeUsd) || feeUsd <= 0) {
      throw new BadRequestException('feeUsd must be a positive number');
    }
    const updated = await this.siteSettingsService.setConsultationFeeUsd(feeUsd);
    return { success: true, data: { feeUsd: updated } };
  }

  // ── Office hours ───────────────────────────────────────────────────────
  // Public to read, for the same reason as the consultation fee above: the New
  // Project wizard offers appointment slots before a visitor has an account, so
  // a signed-in-only read left anonymous bookers with no times to choose from.
  // A daily opening window is not sensitive. Only a super admin can change it.

  @Get('office-hours')
  async getOfficeHours() {
    const hours = await this.siteSettingsService.getOfficeHours();
    return { success: true, data: hours };
  }

  /**
   * Time off and confirmed meetings on the consultation calendar, so the New
   * Project wizard can grey those days out. Public for the same reason office
   * hours are — the wizard runs before sign-up — and returns only start/end,
   * never a title or a client name.
   */
  @Get('consultation-availability')
  async getConsultationAvailability(
    @Query('from') from: string,
    @Query('to') to: string,
  ) {
    const fromDate = new Date(from);
    const toDate = new Date(to);

    if (Number.isNaN(fromDate.getTime()) || Number.isNaN(toDate.getTime())) {
      throw new BadRequestException('from and to must be ISO date strings');
    }
    if (toDate <= fromDate) {
      throw new BadRequestException('to must be after from');
    }

    const busy = await this.siteSettingsService.getConsultationBusy(
      fromDate,
      toDate,
    );
    return { success: true, data: busy };
  }

  @Patch('office-hours')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN)
  async updateOfficeHours(
    @Body('start') start: string,
    @Body('end') end: string,
    @Body('days') days?: unknown,
  ) {
    const startMinutes = parseTimeToMinutes(start);
    const endMinutes = parseTimeToMinutes(end);

    if (startMinutes === null || endMinutes === null) {
      throw new BadRequestException(
        'start and end must be times in HH:MM 24-hour format',
      );
    }

    if (endMinutes <= startMinutes) {
      throw new BadRequestException('Office hours must end after they start');
    }

    // Sent as 0 (Sunday) through 6 (Saturday). Anything outside that is
    // dropped rather than stored, so a bad value can't quietly close a day.
    if (days !== undefined && !Array.isArray(days)) {
      throw new BadRequestException(
        'days must be an array of weekday numbers, 0 (Sunday) to 6 (Saturday)',
      );
    }

    const normalisedDays = normaliseWeekdays(days);

    // Saving with nothing ticked would take the calendar offline entirely and
    // read, to a client, as though booking were broken. Refused here so the
    // mistake surfaces at the point it is made.
    if (normalisedDays.length === 0) {
      throw new BadRequestException(
        'Pick at least one day the office is open, otherwise no meeting can ever be booked',
      );
    }

    const hours = await this.siteSettingsService.setOfficeHours({
      start,
      end,
      days: normalisedDays,
    });
    return { success: true, data: hours };
  }

  // ── Business time zone ─────────────────────────────────────────────────
  // Public: offer pages show promotion end times in it.

  @Get('business-timezone')
  async getBusinessTimezone() {
    const timeZone = await this.siteSettingsService.getBusinessTimezone();
    return { success: true, data: { timeZone } };
  }

  @Patch('business-timezone')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN)
  async updateBusinessTimezone(@Body('timeZone') timeZone: string) {
    const zone = String(timeZone ?? '').trim();
    if (!isValidTimeZone(zone)) {
      throw new BadRequestException(
        'Choose a valid time zone, e.g. America/Los_Angeles.',
      );
    }
    const saved = await this.siteSettingsService.setBusinessTimezone(zone);
    return { success: true, data: { timeZone: saved } };
  }

  // ── Google review requests ─────────────────────────────────────────────

  @Get('review-requests')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    client.UserRole.SUPER_ADMIN,
    client.UserRole.ADMIN,
    client.UserRole.PROJECT_MANAGER,
  )
  async getReviewRequestSettings() {
    const data = await this.siteSettingsService.getReviewRequestSettings();
    return { success: true, data };
  }

  @Patch('review-requests')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN)
  async updateReviewRequestSettings(
    @Body('googleReviewUrl') googleReviewUrl?: string,
    @Body('autoSend') autoSend?: boolean,
  ) {
    if (googleReviewUrl !== undefined) {
      const trimmed = String(googleReviewUrl ?? '').trim();
      // Empty clears it; otherwise it must be a real https link, or every
      // review email would carry a dead button.
      if (trimmed && !/^https:\/\/[^\s]+$/i.test(trimmed)) {
        throw new BadRequestException(
          'Enter the full Google review link, starting with https://',
        );
      }
      googleReviewUrl = trimmed;
    }
    if (autoSend !== undefined && typeof autoSend !== 'boolean') {
      throw new BadRequestException('autoSend must be true or false');
    }
    const data = await this.siteSettingsService.setReviewRequestSettings({
      googleReviewUrl,
      autoSend,
    });
    return { success: true, data };
  }

  // ── YouTube channel ────────────────────────────────────────────────────

  @Get('youtube-channel')
  @UseGuards(JwtAuthGuard)
  async getYoutubeChannel() {
    const url = await this.siteSettingsService.getYoutubeChannelUrl();
    return { success: true, data: { url } };
  }

  @Patch('youtube-channel')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(
    client.UserRole.SUPER_ADMIN,
    client.UserRole.ADMIN,
    client.UserRole.MEDIA_MANAGER,
  )
  async updateYoutubeChannel(@Body('url') url: string) {
    const trimmed = String(url ?? '').trim();

    // An empty value clears the saved channel; anything else has to be a real
    // http(s) link, or the "Go to Channel" button would lead nowhere.
    if (trimmed && !/^https?:\/\/[^\s]+$/i.test(trimmed)) {
      throw new BadRequestException(
        'Enter a full channel URL, starting with http:// or https://',
      );
    }

    const saved = await this.siteSettingsService.setYoutubeChannelUrl(trimmed);
    return { success: true, data: { url: saved } };
  }
}
