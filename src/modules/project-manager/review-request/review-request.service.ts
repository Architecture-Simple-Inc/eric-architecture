import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, RequestStatus, ReviewRequestStatus } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { MailerService } from 'src/utils/email/email.service';
import { SiteSettingsService } from 'src/modules/site-settings/site-settings.service';

const NO_LINK_ERROR =
  'No Google review link is set. Add it in Settings → Google Reviews, then resend.';

/**
 * Google review invitations for completed projects.
 *
 * One row per project (unique projectRequestId). The automatic send claims
 * that row before mailing, so a project can never get a second automatic
 * email — not from a double click, a retry, or the project being completed
 * again later. Manual resends reuse the same row and count up.
 */
@Injectable()
export class ReviewRequestService {
  private readonly logger = new Logger(ReviewRequestService.name);

  constructor(
    private prisma: PrismaService,
    private mailer: MailerService,
    private settings: SiteSettingsService,
  ) {}

  /**
   * Called when the architect marks a project COMPLETED. Never throws: a
   * failed email must not undo or block the status change; the outcome is
   * recorded on the row for the dashboard instead.
   */
  async sendAutomatic(projectRequestId: string): Promise<void> {
    try {
      const { autoSend, googleReviewUrl } =
        await this.settings.getReviewRequestSettings();
      if (!autoSend) return;

      const request = await this.prisma.projectRequest.findUnique({
        where: { id: projectRequestId },
        select: {
          status: true,
          email: true,
          clientFirstName: true,
          promotionId: true,
        },
      });
      if (!request || request.status !== RequestStatus.COMPLETED) return;

      // Claim the one automatic send. A unique-constraint failure means a
      // request already exists for this project, so there is nothing to do.
      try {
        await this.prisma.reviewRequest.create({
          data: {
            projectRequestId,
            recipientEmail: request.email,
            recipientName: request.clientFirstName,
            promotionId: request.promotionId,
            status: ReviewRequestStatus.SENDING,
          },
        });
      } catch (err) {
        if (
          err instanceof Prisma.PrismaClientKnownRequestError &&
          err.code === 'P2002'
        ) {
          return;
        }
        throw err;
      }

      await this.deliver(projectRequestId, request, googleReviewUrl, null);
    } catch (err) {
      this.logger.error(
        `Automatic review request for project ${projectRequestId} failed`,
        err as Error,
      );
    }
  }

  /** Manual send or resend from the dashboard. Errors are returned to the caller. */
  async resend(projectRequestId: string, userId: string) {
    const request = await this.prisma.projectRequest.findUnique({
      where: { id: projectRequestId, deletedAt: null },
      select: { status: true, email: true, clientFirstName: true },
    });
    if (!request) throw new NotFoundException('Project not found');
    if (request.status !== RequestStatus.COMPLETED) {
      throw new BadRequestException(
        'Review requests can only be sent for completed projects.',
      );
    }

    const { googleReviewUrl } = await this.settings.getReviewRequestSettings();
    if (!googleReviewUrl) throw new BadRequestException(NO_LINK_ERROR);

    const existing = await this.prisma.reviewRequest.findUnique({
      where: { projectRequestId },
    });
    if (existing) {
      await this.prisma.reviewRequest.update({
        where: { projectRequestId },
        data: {
          recipientEmail: request.email,
          recipientName: request.clientFirstName,
          status: ReviewRequestStatus.SENDING,
        },
      });
    } else {
      await this.prisma.reviewRequest.create({
        data: {
          projectRequestId,
          recipientEmail: request.email,
          recipientName: request.clientFirstName,
          status: ReviewRequestStatus.SENDING,
        },
      });
    }

    const row = await this.deliver(
      projectRequestId,
      request,
      googleReviewUrl,
      userId,
    );
    if (row.status === ReviewRequestStatus.FAILED) {
      throw new BadRequestException(
        `The email could not be sent: ${row.error ?? 'unknown error'}`,
      );
    }
    return row;
  }

  async get(projectRequestId: string) {
    const [row, settings] = await Promise.all([
      this.prisma.reviewRequest.findUnique({ where: { projectRequestId } }),
      this.settings.getReviewRequestSettings(),
    ]);
    return {
      reviewRequest: row,
      linkConfigured: !!settings.googleReviewUrl,
      autoSend: settings.autoSend,
    };
  }

  /** Exactly what the client would receive, for the dashboard preview. */
  async preview(projectRequestId: string) {
    const request = await this.prisma.projectRequest.findUnique({
      where: { id: projectRequestId },
      select: { email: true, clientFirstName: true },
    });
    if (!request) throw new NotFoundException('Project not found');

    const { googleReviewUrl } = await this.settings.getReviewRequestSettings();
    const email = this.mailer.buildReviewRequestEmail(
      request.clientFirstName,
      googleReviewUrl || 'https://g.page/r/your-review-link',
    );
    return { to: request.email, linkConfigured: !!googleReviewUrl, ...email };
  }

  /** Send to the claimed row and record the outcome on it. */
  private async deliver(
    projectRequestId: string,
    request: { email: string; clientFirstName: string },
    reviewUrl: string,
    sentById: string | null,
  ) {
    if (!reviewUrl) {
      return this.prisma.reviewRequest.update({
        where: { projectRequestId },
        data: { status: ReviewRequestStatus.FAILED, error: NO_LINK_ERROR },
      });
    }

    try {
      await this.mailer.sendReviewRequest(
        request.email,
        request.clientFirstName,
        reviewUrl,
      );
    } catch (err) {
      return this.prisma.reviewRequest.update({
        where: { projectRequestId },
        data: {
          status: ReviewRequestStatus.FAILED,
          error: (err as Error)?.message?.slice(0, 500) ?? 'Send failed',
          reviewUrl,
          lastSentById: sentById,
        },
      });
    }

    const now = new Date();
    const current = await this.prisma.reviewRequest.findUnique({
      where: { projectRequestId },
      select: { firstSentAt: true },
    });
    return this.prisma.reviewRequest.update({
      where: { projectRequestId },
      data: {
        status: ReviewRequestStatus.SENT,
        error: null,
        reviewUrl,
        firstSentAt: current?.firstSentAt ?? now,
        lastSentAt: now,
        lastSentById: sentById,
        // Only a repeat counts as a resend; the first successful email,
        // automatic or manual, does not.
        ...(current?.firstSentAt ? { resendCount: { increment: 1 } } : {}),
      },
    });
  }
}
