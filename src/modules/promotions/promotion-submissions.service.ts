import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  Prisma,
  PromotionLimitType,
  PromotionStatus,
  PromotionSubmissionStatus,
  PromotionType,
  ProposalStatus,
  ProposalType,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { PromotionsService } from './promotions.service';
import { LIVE_STATUSES, promotionIdentifier } from './promotions.constants';
import { pricingSummary } from './promotion-pricing';

export interface PromotionClaim {
  promotionCode?: string | null;
  /** The terms version the applicant was shown. */
  promotionTermsVersion?: number | null;
  promotionTermsAccepted?: boolean | null;
}

/** What to write onto the new ProjectRequest for an accepted claim. */
export interface ResolvedPromotionClaim {
  promotionId: string;
  promotionTermsVersionId: string;
  promotionTermsAcceptedAt: Date;
  promotionStatus: PromotionSubmissionStatus;
}

export interface SubmissionDecision {
  decision: 'ACCEPTED' | 'DECLINED';
  identifier: string | null;
  promotionName: string;
  limitReached: boolean;
}

/**
 * Architectural promotions on the project side: who came in through one,
 * which terms they agreed to, and the architect's decision.
 */
@Injectable()
export class PromotionSubmissionsService {
  private readonly logger = new Logger(PromotionSubmissionsService.name);

  constructor(
    private prisma: PrismaService,
    private promotions: PromotionsService,
  ) {}

  /**
   * Check a New Project submission's promotion claim inside the transaction
   * that creates the request. The promotion row is locked first, so an
   * acceptance that closes the promotion and a submission arriving at the
   * same moment cannot both win: either the submission commits before the
   * close, or it sees the promotion closed.
   *
   * Returns null when no promotion was claimed. Throws when one was claimed
   * but cannot be honoured — the visitor is told, rather than silently
   * submitted without it.
   */
  async resolveClaim(
    tx: Prisma.TransactionClient,
    claim: PromotionClaim,
  ): Promise<ResolvedPromotionClaim | null> {
    const code = claim.promotionCode?.trim().toUpperCase();
    if (!code) return null;

    const locked = await tx.$queryRaw<{ id: string }[]>`
      SELECT id FROM promotions WHERE code = ${code} FOR UPDATE`;
    if (!locked.length) {
      throw new BadRequestException('This promotion could not be found.');
    }

    const promotion = await tx.promotion.findUniqueOrThrow({
      where: { id: locked[0].id },
    });
    const now = new Date();
    const open =
      promotion.type === PromotionType.ARCHITECTURAL &&
      promotion.status === PromotionStatus.ACTIVE &&
      !promotion.archivedAt &&
      // The scheduler runs once a minute; the deadline is the deadline.
      !(
        promotion.limitType === PromotionLimitType.DATE_RANGE &&
        promotion.endsAt &&
        promotion.endsAt <= now
      );
    if (!open) {
      throw new BadRequestException(
        'This promotion has closed and is no longer accepting submissions. You can still submit your project without it.',
      );
    }

    if (claim.promotionTermsAccepted !== true) {
      throw new BadRequestException(
        'Please read and accept the promotion terms to submit under this offer.',
      );
    }

    const current = await tx.promotionTermsVersion.findFirst({
      where: { promotionId: promotion.id },
      orderBy: { version: 'desc' },
    });
    if (!current) {
      throw new BadRequestException('This promotion has no published terms.');
    }
    if (
      claim.promotionTermsVersion != null &&
      claim.promotionTermsVersion !== current.version
    ) {
      throw new BadRequestException(
        'The promotion terms were updated while you were filling in the form. Please review and accept the current terms.',
      );
    }

    return {
      promotionId: promotion.id,
      promotionTermsVersionId: current.id,
      promotionTermsAcceptedAt: now,
      promotionStatus: PromotionSubmissionStatus.PENDING_REVIEW,
    };
  }

  /**
   * The architect's decision on a promotional submission.
   *
   * Acceptance claims the request, takes the next number from the promotion
   * and counts it — all in one transaction, with the promotion row locked by
   * the increment, so two acceptances at once can never share a number or
   * miscount. Reaching the target closes the promotion to new submissions in
   * the same transaction; already-submitted projects can still be accepted
   * afterwards (and are numbered past the target), as the brief requires.
   *
   * Returns null when the request is not a pending promotional submission,
   * which makes calling it from every accept/decline path safe.
   */
  async decide(
    projectRequestId: string,
    decision: 'ACCEPT' | 'DECLINE',
    staffId: string,
  ): Promise<SubmissionDecision | null> {
    const result = await this.prisma.$transaction(async (tx) => {
      const status =
        decision === 'ACCEPT'
          ? PromotionSubmissionStatus.ACCEPTED
          : PromotionSubmissionStatus.DECLINED;
      const claimed = await tx.projectRequest.updateMany({
        where: {
          id: projectRequestId,
          promotionStatus: PromotionSubmissionStatus.PENDING_REVIEW,
        },
        data: {
          promotionStatus: status,
          promotionDecidedAt: new Date(),
          promotionDecidedById: staffId,
        },
      });
      if (!claimed.count) return null;

      const request = await tx.projectRequest.findUniqueOrThrow({
        where: { id: projectRequestId },
        select: { promotionId: true },
      });
      if (!request.promotionId) return null;

      if (decision === 'DECLINE') {
        const promo = await tx.promotion.findUniqueOrThrow({
          where: { id: request.promotionId },
          select: { name: true },
        });
        return {
          decision: 'DECLINED' as const,
          identifier: null,
          promotionName: promo.name,
          limitReached: false,
          promotionId: request.promotionId,
        };
      }

      const promo = await tx.promotion.update({
        where: { id: request.promotionId },
        data: {
          acceptedCount: { increment: 1 },
          nextSequence: { increment: 1 },
        },
      });
      const sequence = promo.nextSequence - 1;
      const identifier = promotionIdentifier(promo.code, sequence);
      await tx.projectRequest.update({
        where: { id: projectRequestId },
        data: { promotionSequence: sequence, promotionIdentifier: identifier },
      });

      let limitReached = false;
      if (
        promo.limitType === PromotionLimitType.QUANTITY &&
        promo.quantityLimit &&
        promo.acceptedCount >= promo.quantityLimit
      ) {
        const closed = await tx.promotion.updateMany({
          where: { id: promo.id, status: { in: LIVE_STATUSES } },
          data: {
            status: PromotionStatus.CLOSED,
            closedAt: new Date(),
            closedReason: 'LIMIT_REACHED',
          },
        });
        limitReached = closed.count > 0;
      }

      return {
        decision: 'ACCEPTED' as const,
        identifier,
        promotionName: promo.name,
        limitReached,
        promotionId: promo.id,
        quantityLimit: promo.quantityLimit,
      };
    });

    if (!result) return null;

    if (result.limitReached) {
      await this.promotions.afterClosed(result.promotionId);
      await this.promotions.notify(
        result.promotionId,
        'Promotion target reached',
        `"${result.promotionName}" reached its target of ${'quantityLimit' in result ? result.quantityLimit : ''} accepted projects and is closed to new submissions. Projects already submitted can still be reviewed.`,
      );
    }
    this.logger.log(
      `Promotional submission ${projectRequestId} ${result.decision}${result.identifier ? ` as ${result.identifier}` : ''}`,
    );
    return {
      decision: result.decision,
      identifier: result.identifier,
      promotionName: result.promotionName,
      limitReached: result.limitReached,
    };
  }

  /** Everyone who came in through a promotion, and where each one stands. */
  async submissions(promotionId: string) {
    const exists = await this.prisma.promotion.count({
      where: { id: promotionId },
    });
    if (!exists) throw new NotFoundException('Promotion not found');

    const rows = await this.prisma.projectRequest.findMany({
      where: { promotionId },
      orderBy: [{ promotionSequence: 'asc' }, { createdAt: 'asc' }],
      select: {
        id: true,
        projectName: true,
        clientFirstName: true,
        clientLastName: true,
        email: true,
        createdAt: true,
        deletedAt: true,
        status: true,
        inquiryStatus: true,
        promotionStatus: true,
        promotionIdentifier: true,
        promotionDecidedAt: true,
        promotionTermsAcceptedAt: true,
        promotionTermsVersion: { select: { version: true } },
        proposals: {
          where: { proposalType: ProposalType.NORMAL },
          orderBy: { createdAt: 'desc' },
          take: 1,
          select: {
            id: true,
            proposalNumber: true,
            status: true,
            totalAmount: true,
            promotionDiscount: true,
            clientContractSignedAt: true,
          },
        },
      },
    });

    return rows.map((r) => {
      const contract = r.proposals[0] ?? null;
      return {
        id: r.id,
        projectName: r.projectName,
        clientName: `${r.clientFirstName} ${r.clientLastName}`.trim(),
        email: r.email,
        submittedAt: r.createdAt,
        removed: !!r.deletedAt,
        status: r.status,
        inquiryStatus: r.inquiryStatus,
        promotionStatus: r.promotionStatus,
        identifier: r.promotionIdentifier,
        decidedAt: r.promotionDecidedAt,
        termsAcceptedAt: r.promotionTermsAcceptedAt,
        termsVersion: r.promotionTermsVersion?.version ?? null,
        contract: contract
          ? {
              id: contract.id,
              proposalNumber: contract.proposalNumber,
              status: contract.status,
              signed: contract.status === ProposalStatus.ACCEPTED,
              totalAmount: Number(contract.totalAmount),
              promotionDiscount:
                contract.promotionDiscount === null
                  ? null
                  : Number(contract.promotionDiscount),
            }
          : null,
      };
    });
  }

  /**
   * Pending reviews and signed contracts per promotion, for the dashboard's
   * Pending and Results columns.
   */
  async countsFor(promotionIds: string[]) {
    if (!promotionIds.length)
      return new Map<string, { pending: number; signed: number }>();
    const [pending, signed] = await Promise.all([
      this.prisma.projectRequest.groupBy({
        by: ['promotionId'],
        where: {
          promotionId: { in: promotionIds },
          promotionStatus: PromotionSubmissionStatus.PENDING_REVIEW,
          deletedAt: null,
        },
        _count: { _all: true },
      }),
      this.prisma.proposal.groupBy({
        by: ['promotionId'],
        where: {
          promotionId: { in: promotionIds },
          proposalType: ProposalType.NORMAL,
          status: ProposalStatus.ACCEPTED,
        },
        _count: { _all: true },
      }),
    ]);
    const map = new Map<string, { pending: number; signed: number }>();
    for (const id of promotionIds) map.set(id, { pending: 0, signed: 0 });
    for (const row of pending)
      if (row.promotionId) map.get(row.promotionId)!.pending = row._count._all;
    for (const row of signed)
      if (row.promotionId) map.get(row.promotionId)!.signed = row._count._all;
    return map;
  }

  /**
   * The promotion facts the project and contract screens show, or null.
   * `suggestedDiscount` is what the offer works out to on a given services
   * fee; the architect may apply it as is or adjust it.
   */
  async forProject(projectRequestId: string) {
    const request = await this.prisma.projectRequest.findUnique({
      where: { id: projectRequestId },
      select: {
        promotionStatus: true,
        promotionIdentifier: true,
        promotionTermsAcceptedAt: true,
        promotionDecidedAt: true,
        promotionTermsVersion: {
          select: { version: true, text: true, createdAt: true },
        },
        promotion: {
          select: {
            id: true,
            code: true,
            name: true,
            title: true,
            type: true,
            status: true,
            pricingType: true,
            pricingValue: true,
            summaryText: true,
          },
        },
      },
    });
    if (!request?.promotion) return null;
    const p = request.promotion;
    return {
      promotionId: p.id,
      code: p.code,
      name: p.name,
      title: p.title,
      promotionState: p.status,
      pricingType: p.pricingType,
      pricingValue: Number(p.pricingValue),
      summary: pricingSummary(
        p.type,
        p.pricingType,
        Number(p.pricingValue),
        p.summaryText,
      ),
      status: request.promotionStatus,
      identifier: request.promotionIdentifier,
      termsAcceptedAt: request.promotionTermsAcceptedAt,
      decidedAt: request.promotionDecidedAt,
      terms: request.promotionTermsVersion
        ? {
            version: request.promotionTermsVersion.version,
            text: request.promotionTermsVersion.text,
          }
        : null,
    };
  }
}
