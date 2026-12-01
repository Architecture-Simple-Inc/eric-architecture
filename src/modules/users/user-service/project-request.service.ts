import {
  Injectable,
  NotFoundException,
  BadRequestException,
  ForbiddenException,
  HttpException,
  Logger,
} from '@nestjs/common';
import { UserRole, RequestStatus, Prisma } from '@prisma/client';
import { RequestStatus as StatusEnum } from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { CreateProjectRequestDto } from '../dto/project-request.dto';
import { QueryProjectRequestDto } from '../dto/query-project-request.dto';
import { UpdateProjectRequestDto } from '../dto/update-project-request.dto';
import { NotificationService } from '../../notification/notification.service';
import { Express } from 'express';
import { PaymentService } from '../../payment/payment.service';
import { staffProjectLink } from 'src/common/notification-links';
import { MailerService } from 'src/utils/email/email.service';
import { PromotionSubmissionsService } from 'src/modules/promotions/promotion-submissions.service';

/**
 * The meeting address columns for a create, derived from the submitted DTO.
 *
 * A video call has nowhere to meet, so every column is cleared rather than
 * left holding an address the client typed and then switched away from.
 * `meetingLocation` is composed here rather than accepted from the client:
 * it is the one-line rendering of the parts, kept so that rows written before
 * the address was split — and anything still reading that single column —
 * stay valid.
 */
function buildMeetingAddress(dto: CreateProjectRequestDto) {
  const isInPerson = dto.appointmentType?.toLowerCase().includes('in-person');

  if (!isInPerson) {
    return {
      meetingLocation: null,
      meetingStreetAddress: null,
      meetingAptSuiteUnit: null,
      meetingCity: null,
      meetingState: null,
      meetingZipCode: null,
      meetingCountry: null,
    };
  }

  const address = {
    meetingStreetAddress: dto.meetingStreetAddress?.trim() || null,
    meetingAptSuiteUnit: dto.meetingAptSuiteUnit?.trim() || null,
    meetingCity: dto.meetingCity?.trim() || null,
    meetingState: dto.meetingState?.trim() || null,
    meetingZipCode: dto.meetingZipCode?.trim() || null,
    meetingCountry: dto.meetingCountry?.trim() || null,
  };

  const meetingLocation =
    [
      address.meetingStreetAddress,
      address.meetingAptSuiteUnit,
      address.meetingCity,
      address.meetingState,
      address.meetingZipCode,
      address.meetingCountry,
    ]
      .filter(Boolean)
      .join(', ') || null;

  return { ...address, meetingLocation };
}

@Injectable()
export class ProjectRequestService {
  private readonly logger = new Logger(ProjectRequestService.name);

  constructor(
    private prisma: PrismaService,
    private notificationService: NotificationService,
    private paymentService: PaymentService,
    private mailer: MailerService,
    private promotionSubmissions: PromotionSubmissionsService,
  ) {}

  /**
   * Create the request and, when it came in through a promotion, record the
   * claim — in one transaction, holding the promotion's row lock, so a
   * promotion that closes at that instant cannot let one more submission in.
   */
  private async createWithPromotion(
    dto: CreateProjectRequestDto,
    data: Prisma.ProjectRequestUncheckedCreateInput,
  ) {
    return this.prisma.$transaction(async (tx) => {
      const claim = await this.promotionSubmissions.resolveClaim(tx, dto);
      return tx.projectRequest.create({
        data: { ...data, ...(claim ?? {}) },
        include: {
          user: { select: { id: true, name: true, email: true } },
          promotion: { select: { code: true, name: true } },
        },
      });
    });
  }

  /** " under the Founding 20 promotion" for notifications, or "". */
  private promotionNote(request: { promotion?: { name: string } | null }) {
    return request.promotion
      ? ` under the ${request.promotion.name} promotion`
      : '';
  }

  /**
   * Tells the studio mailbox a new inquiry has arrived.
   *
   * In-app notifications already reach admins and PMs, but nothing reached the
   * shared inbox — so an inquiry landing out of hours sat unseen until someone
   * happened to open the dashboard.
   *
   * Studio only, deliberately: this is the address the firm watches, and
   * copying every manager would duplicate a notification they already have.
   * Best effort — an inquiry that saved must not fail because mail did.
   */
  private async notifyStudioOfNewInquiry(request: {
    id: string;
    projectName: string;
    clientFirstName: string;
    clientLastName: string;
    email: string;
    phone?: string | null;
  }) {
    const studio = this.mailer.mailboxAddress('project');
    const clientName =
      `${request.clientFirstName} ${request.clientLastName}`.trim();

    try {
      await this.mailer.sendMail({
        to: studio,
        subject: `New Project Inquiry: ${request.projectName}`,
        html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #1a365d;">New Project Inquiry</h2>
            <p><strong>${clientName}</strong> has submitted a new project inquiry.</p>
            <div style="background: #f3f4f6; padding: 20px; border-radius: 8px; margin: 20px 0;">
              <p><strong>Project:</strong> ${request.projectName}</p>
              <p><strong>Client:</strong> ${clientName}</p>
              <p><strong>Email:</strong> ${request.email}</p>
              ${request.phone ? `<p><strong>Phone:</strong> ${request.phone}</p>` : ''}
            </div>
            <p>Open the dashboard to review and respond to it.</p>
          </div>
        `,
        text: `New project inquiry from ${clientName} — ${request.projectName} (${request.email})`,
      });
    } catch (error) {
      this.logger.error(
        `Failed to email the studio about inquiry ${request.id}`,
        error as Error,
      );
    }
  }

  private readonly allowedTransitions: Record<RequestStatus, RequestStatus[]> =
    {
      [StatusEnum.PENDING]: [StatusEnum.REVIEWED, StatusEnum.CANCELLED],
      [StatusEnum.REVIEWED]: [StatusEnum.SCHEDULED, StatusEnum.CANCELLED],
      [StatusEnum.SCHEDULED]: [StatusEnum.COMPLETED, StatusEnum.CANCELLED],
      [StatusEnum.COMPLETED]: [],
      [StatusEnum.CANCELLED]: [],
      [StatusEnum.ACTIVE]: [StatusEnum.COMPLETED, StatusEnum.CANCELLED],
    };

  private isStaff(userRole: UserRole): boolean {
    return userRole !== UserRole.USER;
  }

  async create(
    dto: CreateProjectRequestDto,
    files: Express.Multer.File[],
    userId: string,
  ) {
    try {
      // 1. Verify Consultation Fee Payment
      if (!dto.paymentIntentId) {
        throw new BadRequestException('Consultation fee payment is required');
      }

      // PROCESSING for a bank payment still clearing: the inquiry goes
      // ahead, and the webhook marks the fee PAID (or FAILED) once it settles.
      const consultationPaymentStatus =
        await this.paymentService.verifyConsultationPayment(dto.paymentIntentId, userId);
      
      const projectData = dto.projectLocationSameAsClient
        ? {
            projectCountry: dto.country || 'United States',
            projectState: dto.state,
            projectCity: dto.city,
            projectStreetAddress: dto.streetAddress,
            projectAptSuiteUnit: dto.aptSuiteUnit,
            projectZipCode: dto.zipCode?.trim(),
          }
        : {
            projectCountry: dto.projectCountry,
            projectState: dto.projectState,
            projectCity: dto.projectCity,
            projectStreetAddress: dto.projectStreetAddress,
            projectAptSuiteUnit: dto.projectAptSuiteUnit,
            projectZipCode: dto.projectZipCode?.trim(),
          };

      const request = await this.createWithPromotion(dto, {
          clientFirstName: dto.clientFirstName.trim(),
          clientMiddleName: dto.clientMiddleName?.trim(),
          clientLastName: dto.clientLastName.trim(),
          companyName: dto.companyName?.trim(),
          email: dto.email.toLowerCase().trim(),
          phone: dto.phone?.trim(),
          country: dto.country || 'United States',
          state: dto.state?.trim(),
          city: dto.city?.trim(),
          streetAddress: dto.streetAddress?.trim(),
          aptSuiteUnit: dto.aptSuiteUnit?.trim(),
          zipCode: dto.zipCode?.trim(),
          additionalComments: dto.additionalComments?.trim(),
          projectName: dto.projectName.trim(),
          projectLocationSameAsClient: dto.projectLocationSameAsClient ?? false,
          ...projectData,
          serviceType: dto.serviceType,
          serviceTypeOther: dto.serviceTypeOther?.trim(),
          projectCategory: dto.projectCategory,
          projectCategoryOther: dto.projectCategoryOther?.trim(),
          projectSize: dto.projectSize?.trim(),
          budgetRange: dto.budgetRange?.trim(),
          preferredArchitecturalStyle: dto.preferredArchitecturalStyle?.trim(),
          siteConstraints: dto.siteConstraints?.trim(),
          sustainabilityGoals: dto.sustainabilityGoals?.trim(),
          specialRequirements: dto.specialRequirements?.trim(),
          appointmentDate: dto.appointmentDate
            ? new Date(dto.appointmentDate)
            : null,
          appointmentTime: dto.appointmentTime?.trim(),
          appointmentType: dto.appointmentType?.trim(),
          // Location is meaningless for a video call, so only keep it for in-person
          ...buildMeetingAddress(dto),
          additionalNotes: dto.additionalNotes?.trim(),
          consultationPaymentId: dto.paymentIntentId,
          consultationPaymentStatus,
          userId: userId || null,
          status: StatusEnum.PENDING,
          isApproved: false, // Requires approval from PM/Admin
        });

      this.logger.log(
        `Project request created: ${request.id} by ${userId || 'anonymous'}`,
      );

      // Send notifications to all admins and project managers
      try {
        await this.notificationService.createNotificationsForAdminsAndPMs({
          type: 'NEW_PROJECT_REQUEST',
          title: 'New Project Request',
          message: `${dto.clientFirstName} ${dto.clientLastName} has requested a new project: ${dto.projectName}${this.promotionNote(request)}`,
          projectRequestId: request.id,
        });
      } catch (notifError) {
        this.logger.error('Failed to send notifications', notifError);
      }

      await this.notifyStudioOfNewInquiry(request);

      return request;
    } catch (error) {
      // Our own refusals (unpaid fee, a closed promotion…) carry a message the
      // client should see; only unexpected failures become the generic one.
      if (error instanceof HttpException) throw error;
      const err = error as Error;
      this.logger.error('Create project request failed', err.stack);
      throw new BadRequestException('Failed to create project request');
    }
  }

  /**
   * Public New Project submission — the visitor has NO account. They have
   * already paid the consultation fee against their typed email; we verify
   * that, then store an account-less project request that lands in the studio
   * as an inquiry AWAITING_DECISION.
   */
  async createPublic(
    dto: CreateProjectRequestDto,
    _files: Express.Multer.File[],
  ) {
    if (!dto.paymentIntentId) {
      throw new BadRequestException('Consultation fee payment is required');
    }
    if (!dto.email) {
      throw new BadRequestException('Email is required');
    }

    // Throws a descriptive BadRequestException on any problem (unpaid, wrong
    // amount, wrong email, or the intent already consumed by another request).
    const consultationPaymentStatus =
      await this.paymentService.verifyConsultationPaymentAnonymous(
        dto.paymentIntentId,
        dto.email,
      );

    const projectData = dto.projectLocationSameAsClient
      ? {
          projectCountry: dto.country || 'United States',
          projectState: dto.state,
          projectCity: dto.city,
          projectStreetAddress: dto.streetAddress,
          projectAptSuiteUnit: dto.aptSuiteUnit,
          projectZipCode: dto.zipCode?.trim(),
        }
      : {
          projectCountry: dto.projectCountry,
          projectState: dto.projectState,
          projectCity: dto.projectCity,
          projectStreetAddress: dto.projectStreetAddress,
          projectAptSuiteUnit: dto.projectAptSuiteUnit,
          projectZipCode: dto.projectZipCode?.trim(),
        };

    const request = await this.createWithPromotion(dto, {
        clientFirstName: dto.clientFirstName.trim(),
        clientMiddleName: dto.clientMiddleName?.trim(),
        clientLastName: dto.clientLastName.trim(),
        companyName: dto.companyName?.trim(),
        email: dto.email.toLowerCase().trim(),
        phone: dto.phone?.trim(),
        country: dto.country || 'United States',
        state: dto.state?.trim(),
        city: dto.city?.trim(),
        streetAddress: dto.streetAddress?.trim(),
        aptSuiteUnit: dto.aptSuiteUnit?.trim(),
        zipCode: dto.zipCode?.trim(),
        additionalComments: dto.additionalComments?.trim(),
        projectName: dto.projectName.trim(),
        projectLocationSameAsClient: dto.projectLocationSameAsClient ?? false,
        ...projectData,
        serviceType: dto.serviceType,
        serviceTypeOther: dto.serviceTypeOther?.trim(),
        projectCategory: dto.projectCategory,
        projectCategoryOther: dto.projectCategoryOther?.trim(),
        projectSize: dto.projectSize?.trim(),
        budgetRange: dto.budgetRange?.trim(),
        preferredArchitecturalStyle: dto.preferredArchitecturalStyle?.trim(),
        siteConstraints: dto.siteConstraints?.trim(),
        sustainabilityGoals: dto.sustainabilityGoals?.trim(),
        specialRequirements: dto.specialRequirements?.trim(),
        appointmentDate: dto.appointmentDate
          ? new Date(dto.appointmentDate)
          : null,
        appointmentTime: dto.appointmentTime?.trim(),
        appointmentType: dto.appointmentType?.trim(),
        ...buildMeetingAddress(dto),
        additionalNotes: dto.additionalNotes?.trim(),
        consultationPaymentId: dto.paymentIntentId,
        consultationPaymentStatus,
        // Account-less: no user yet, and it needs the studio's Accept/Decline.
        userId: null,
        inquiryStatus: 'AWAITING_DECISION',
        status: StatusEnum.PENDING,
        isApproved: false,
      });

    this.logger.log(
      `Public project request created: ${request.id} (${request.email}, no account)`,
    );

    try {
      // A distinct type — the notification popover's inline accept/reject is
      // only for account-linked NEW_PROJECT_REQUEST. This one deep-links to the
      // studio modal, where the account-less Accept/Decline gate lives.
      await this.notificationService.createNotificationsForAdminsAndPMs({
        type: 'NEW_INQUIRY_NO_ACCOUNT',
        title: 'New Inquiry (no account)',
        message: `${dto.clientFirstName} ${dto.clientLastName} submitted "${dto.projectName}"${this.promotionNote(request)} and paid the consultation fee. Awaiting your accept/decline.`,
        link: staffProjectLink(request.id, 'information'),
        projectRequestId: request.id,
      });
    } catch (notifError) {
      this.logger.error('Failed to send notifications', notifError);
    }

    await this.notifyStudioOfNewInquiry(request);

    return {
      success: true,
      message:
        'Your project inquiry has been submitted. Our team will review it and email you the next steps.',
      data: { id: request.id },
    };
  }

  async uploadFile(
    requestId: string,
    file: Express.Multer.File,
    userId: string,
    userRole: UserRole,
  ) {
    const request = await this.prisma.projectRequest.findUnique({
      where: { id: requestId, deletedAt: null },
    });

    if (!request) throw new NotFoundException('Request not found');

    if (!this.isStaff(userRole) && request.userId !== userId) {
      throw new ForbiddenException('You can only upload to your own requests');
    }

    const originalUrl = `https://example.com/uploads/${file.originalname}`;
    const cdnUrl = originalUrl; // replace with real CDN URL

    const asset = await this.prisma.projectAsset.create({
      data: {
        projectRequestId: requestId,
        type: 'DOCUMENT_1D', // determine based on mimeType
        originalUrl,
        cdnUrl,
        fileSize: file.size,
        mimeType: file.mimetype,
        title: file.originalname,
        uploadedById: userId,
      },
    });

    return { message: 'File uploaded successfully', asset };
  }

  async findAll(query: QueryProjectRequestDto, userRole: UserRole) {
    if (!this.isStaff(userRole)) {
      throw new ForbiddenException('Only staff can view all requests');
    }

    const { page = 1, limit = 10, status, serviceType, email } = query;

    const where: any = { deletedAt: null };

    if (status) where.status = status;
    if (serviceType) where.serviceType = serviceType;
    if (email) where.email = { contains: email.toLowerCase() };

    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.projectRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: { select: { id: true, name: true, email: true } },
          assets: {
            select: { id: true, type: true, title: true, cdnUrl: true },
          },
        },
      }),
      this.prisma.projectRequest.count({ where }),
    ]);

    return {
      success: true,
      message: `Found ${data.length} project requests (page ${page} of ${Math.ceil(total / limit)})`,
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findMyRequests(userId: string, query: QueryProjectRequestDto) {
    const { page = 1, limit = 10, status, serviceType } = query;

    const where: any = { userId, deletedAt: null };

    if (status) where.status = status;
    if (serviceType) where.serviceType = serviceType;

    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.projectRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          assets: {
            select: { id: true, title: true, cdnUrl: true, type: true },
          },
        },
      }),
      this.prisma.projectRequest.count({ where }),
    ]);

    return {
      success: true,
      message:
        data.length === 0
          ? 'No project requests found for your account'
          : `Found ${data.length} of your project requests`,
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: string, userId: string, userRole: UserRole) {
    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
      include: {
        user: { select: { id: true, name: true, email: true } },
        assets: true,
      },
    });

    if (!request) throw new NotFoundException('Project request not found');

    // Staff can view all, users can only view their own
    if (!this.isStaff(userRole) && request.userId !== userId) {
      throw new ForbiddenException('You can only view your own requests');
    }

    return {
      success: true,
      message: 'Here your single data of the project request',
      data: request,
    };
  }

  async update(
    id: string,
    dto: UpdateProjectRequestDto,
    userId: string,
    userRole: UserRole,
  ) {
    const existing = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
    });

    if (!existing) throw new NotFoundException('Project request not found');

    // Check permissions
    if (!this.isStaff(userRole) && existing.userId !== userId) {
      throw new ForbiddenException('You can only update your own requests');
    }

    // Status transition validation
    if (dto.status && existing.status !== dto.status) {
      // Only staff can change status
      if (!this.isStaff(userRole)) {
        throw new ForbiddenException('Only staff can change request status');
      }

      // Validate transition
      if (!this.allowedTransitions[existing.status].includes(dto.status)) {
        throw new BadRequestException(
          `Cannot change status from ${existing.status} to ${dto.status}`,
        );
      }
    }

    const updated = await this.prisma.projectRequest.update({
      where: { id },
      data: {
        ...dto,
        email: dto.email ? dto.email.toLowerCase().trim() : undefined,
        appointmentDate: dto.appointmentDate
          ? new Date(dto.appointmentDate)
          : undefined,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
        assets: true,
      },
    });

    this.logger.log(`Project request ${id} updated by ${userId}`);

    return updated;
  }

  async softDelete(id: string, userId: string, userRole: UserRole) {
    const existing = await this.prisma.projectRequest.findUnique({
      where: { id },
    });

    if (!existing || existing.deletedAt) {
      throw new NotFoundException('Request not found');
    }

    // Check permissions
    if (!this.isStaff(userRole) && existing.userId !== userId) {
      throw new ForbiddenException('You can only delete your own requests');
    }

    await this.prisma.projectRequest.update({
      where: { id },
      data: { deletedAt: new Date() },
    });

    this.logger.warn(`Project request ${id} soft-deleted by ${userId}`);

    return { message: 'Project request deleted successfully' };
  }

  async getStats(userRole: UserRole) {
    if (!this.isStaff(userRole)) {
      throw new ForbiddenException('Only staff can view statistics');
    }

    const [total, pending, reviewed, scheduled, completed, cancelled, active] =
      await Promise.all([
        this.prisma.projectRequest.count({ where: { deletedAt: null } }),
        this.prisma.projectRequest.count({
          where: { status: StatusEnum.PENDING, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { status: StatusEnum.REVIEWED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { status: StatusEnum.SCHEDULED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { status: StatusEnum.COMPLETED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { status: StatusEnum.CANCELLED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { status: StatusEnum.ACTIVE, deletedAt: null },
        }),
      ]);

    return {
      success: true,
      message:
        total === 0
          ? 'No project requests found for your account yet'
          : 'Your project request statistics retrieved successfully',
      data: {
        total,
        byStatus: {
          pending,
          reviewed,
          scheduled,
          completed,
          cancelled,
          active,
        },
      },
    };
  }

  async getMyStats(userId: string) {
    const [total, pending, reviewed, scheduled, completed, cancelled, active] =
      await Promise.all([
        this.prisma.projectRequest.count({
          where: { userId, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.PENDING, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.REVIEWED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.SCHEDULED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.COMPLETED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.CANCELLED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.ACTIVE, deletedAt: null },
        }),
      ]);

    return {
      success: true,
      message: 'Global project request statistics retrieved successfully',
      data: {
        total,
        byStatus: {
          pending,
          reviewed,
          scheduled,
          completed,
          cancelled,
          active,
        },
      },
    };
  }

  //======================make it for users======================

  async findAllForUser(userId: string, query: QueryProjectRequestDto) {
    const { page = 1, limit = 10, status, serviceType } = query;

    const where: any = {
      userId,
      deletedAt: null,
    };

    if (status) where.status = status;
    if (serviceType) where.serviceType = serviceType;

    const skip = (page - 1) * limit;

    const [data, total] = await Promise.all([
      this.prisma.projectRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          assets: {
            select: {
              id: true,
              title: true,
              cdnUrl: true,
              type: true,
            },
          },
        },
      }),
      this.prisma.projectRequest.count({ where }),
    ]);

    return {
      success: true,
      message:
        data.length === 0
          ? 'No project requests found for your account'
          : `Found ${data.length} of your project requests (page ${page})`,
      data,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOneForUser(id: string, userId: string) {
    const request = await this.prisma.projectRequest.findUnique({
      where: {
        id,
        deletedAt: null,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
        assets: true,
      },
    });

    if (!request) {
      throw new NotFoundException('Project request not found');
    }

    if (request.userId !== userId) {
      throw new ForbiddenException(
        'You can only view your own project requests',
      );
    }

    return {
      success: true,
      message: 'Your project request retrieved successfully',
      data: request,
    };
  }

  async updateForUser(
    id: string,
    dto: UpdateProjectRequestDto,
    userId: string,
  ) {
    const existing = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
    });

    if (!existing) {
      throw new NotFoundException('Project request not found');
    }

    if (existing.userId !== userId) {
      throw new ForbiddenException(
        'You can only update your own project requests',
      );
    }

    // Regular users usually cannot change status
    if (dto.status && existing.status !== dto.status) {
      throw new ForbiddenException('Only staff can change request status');
    }

    const updated = await this.prisma.projectRequest.update({
      where: { id },
      data: {
        ...dto,
        email: dto.email ? dto.email.toLowerCase().trim() : undefined,
        appointmentDate: dto.appointmentDate
          ? new Date(dto.appointmentDate)
          : undefined,
      },
      include: {
        user: { select: { id: true, name: true, email: true } },
        assets: true,
      },
    });

    this.logger.log(`Project request ${id} updated by user ${userId}`);

    return updated;
  }

  async getStatsForUser(userId: string) {
    const [total, pending, reviewed, scheduled, completed, cancelled, active] =
      await Promise.all([
        this.prisma.projectRequest.count({
          where: { userId, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.PENDING, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.REVIEWED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.SCHEDULED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.COMPLETED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.CANCELLED, deletedAt: null },
        }),
        this.prisma.projectRequest.count({
          where: { userId, status: StatusEnum.ACTIVE, deletedAt: null },
        }),
      ]);

    return {
      total,
      byStatus: {
        pending,
        reviewed,
        scheduled,
        completed,
        cancelled,
        active,
      },
    };
  }
}

// import {
//   Injectable,
//   NotFoundException,
//   BadRequestException,
//   ForbiddenException,
//   Logger,
// } from '@nestjs/common';

// import { UserRole, RequestStatus } from '@prisma/client';
// import { RequestStatus as StatusEnum } from '@prisma/client';
// import { PrismaService } from 'src/prisma/prisma.service';
// import { CreateProjectRequestDto } from '../dto/project-request.dto';
// import { QueryProjectRequestDto } from '../dto/query-project-request.dto';
// import { UpdateProjectRequestDto } from '../dto/update-project-request.dto';

// @Injectable()
// export class ProjectRequestService {
//   private readonly logger = new Logger(ProjectRequestService.name);

//   constructor(private prisma: PrismaService) {}

//   private readonly allowedTransitions: Record<RequestStatus, RequestStatus[]> = {
//     [StatusEnum.PENDING]: [StatusEnum.REVIEWED, StatusEnum.CANCELLED],
//     [StatusEnum.REVIEWED]: [StatusEnum.SCHEDULED, StatusEnum.CANCELLED],
//     [StatusEnum.SCHEDULED]: [StatusEnum.COMPLETED, StatusEnum.CANCELLED],
//     [StatusEnum.COMPLETED]: [],
//     [StatusEnum.CANCELLED]: [],
//     [StatusEnum.ACTIVE]: []

//   };

//   async create(dto: CreateProjectRequestDto, files: Express.Multer.File[], userId?: string) {
//     try {
//       const projectData = dto.projectLocationSameAsClient
//         ? {
//             projectCountry: dto.country || 'United States',
//             projectState: dto.state,
//             projectCity: dto.city,
//             projectStreetAddress: dto.streetAddress,
//           }
//         : {
//             projectCountry: dto.projectCountry,
//             projectState: dto.projectState,
//             projectCity: dto.projectCity,
//             projectStreetAddress: dto.projectStreetAddress,
//           };

//       const request = await this.prisma.projectRequest.create({
//         data: {
//           clientFirstName: dto.clientFirstName.trim(),
//           clientMiddleName: dto.clientMiddleName?.trim(),
//           clientLastName: dto.clientLastName.trim(),
//           companyName: dto.companyName?.trim(),
//           email: dto.email.toLowerCase().trim(),
//           phone: dto.phone?.trim(),
//           country: dto.country || 'United States',
//           state: dto.state?.trim(),
//           city: dto.city?.trim(),
//           streetAddress: dto.streetAddress?.trim(),
//           additionalComments: dto.additionalComments?.trim(),

//           projectName: dto.projectName.trim(),
//           projectLocationSameAsClient: dto.projectLocationSameAsClient ?? false,
//           ...projectData,
//           projectZipCode: dto.projectZipCode?.trim(),
//           serviceType: dto.serviceType,
//           projectCategory: dto.projectCategory,
//           projectSize: dto.projectSize?.trim(),
//           budgetRange: dto.budgetRange?.trim(),

//           preferredArchitecturalStyle: dto.preferredArchitecturalStyle?.trim(),
//           siteConstraints: dto.siteConstraints?.trim(),
//           sustainabilityGoals: dto.sustainabilityGoals?.trim(),
//           specialRequirements: dto.specialRequirements?.trim(),

//           appointmentDate: dto.appointmentDate ? new Date(dto.appointmentDate) : null,
//           appointmentTime: dto.appointmentTime?.trim(),
//           appointmentType: dto.appointmentType?.trim(),
//           additionalNotes: dto.additionalNotes?.trim(),

//           userId: userId || null,
//           status: StatusEnum.PENDING,
//         },
//         include: {
//           user: { select: { id: true, name: true, email: true } },
//         },
//       });

//       this.logger.log(`Project request created: ${request.id} by ${userId || 'anonymous'}`);
//       // TODO: Send notification to admin + confirmation to client

//       return request;
//     } catch (error) {
//       this.logger.error('Create project request failed', error.stack);
//       throw new BadRequestException('Failed to create project request');
//     }
//   }

//   async uploadFile(
//     requestId: string,
//     file: Express.Multer.File,
//     userId: string,
//     userRole: UserRole,
//   ) {
//     const request = await this.prisma.projectRequest.findUnique({
//       where: { id: requestId },
//     });

//     if (!request) throw new NotFoundException('Request not found');

//     // Only owner or staff can upload
//     const isStaff = userRole !== UserRole.USER;
//     if (!isStaff && request.userId !== userId) {
//       throw new ForbiddenException('You can only upload to your own requests');
//     }

//     // TODO: Upload file to storage (S3/Cloudinary/local) and get URLs
//     const originalUrl = `https://example.com/uploads/${file.originalname}`;
//     const cdnUrl = originalUrl; // replace with real CDN URL

//     const asset = await this.prisma.projectAsset.create({
//       data: {
//         projectRequestId: requestId,
//         type: 'DOCUMENT_1D', // determine based on mimeType
//         originalUrl,
//         cdnUrl,
//         fileSize: file.size,
//         mimeType: file.mimetype,
//         title: file.originalname,
//         uploadedById: userId,
//       },
//     });

//     return { message: 'File uploaded successfully', asset };
//   }

//   async findAll(query: QueryProjectRequestDto, userRole: UserRole) {
//     if (userRole === UserRole.USER) {
//       throw new ForbiddenException('Only staff can view all requests');
//     }

//     const { page = 1, limit = 10, status, serviceType, email } = query;

//     const where: any = { deletedAt: null };
//     if (status) where.status = status;
//     if (serviceType) where.serviceType = serviceType;
//     if (email) where.email = { contains: email.toLowerCase() };

//     const skip = (page - 1) * limit;

//     const [data, total] = await Promise.all([
//       this.prisma.projectRequest.findMany({
//         where,
//         skip,
//         take: limit,
//         orderBy: { createdAt: 'desc' },
//         include: {
//           user: { select: { id: true, name: true, email: true } },
//           assets: { select: { id: true, type: true, title: true, cdnUrl: true } },
//         },
//       }),
//       this.prisma.projectRequest.count({ where }),
//     ]);

//     return {
//       data,
//       meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
//     };
//   }

//   async findMyRequests(userId: string, query: QueryProjectRequestDto) {
//     const { page = 1, limit = 10, status, serviceType } = query;

//     const where: any = { userId, deletedAt: null };
//     if (status) where.status = status;
//     if (serviceType) where.serviceType = serviceType;

//     const skip = (page - 1) * limit;

//     const [data, total] = await Promise.all([
//       this.prisma.projectRequest.findMany({
//         where,
//         skip,
//         take: limit,
//         orderBy: { createdAt: 'desc' },
//         include: { assets: { select: { id: true, title: true, cdnUrl: true } } },
//       }),
//       this.prisma.projectRequest.count({ where }),
//     ]);

//     return {
//       data,
//       meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
//     };
//   }

//   async findOne(id: string, userId: string, userRole: UserRole) {
//     const request = await this.prisma.projectRequest.findUnique({
//       where: { id, deletedAt: null },
//       include: {
//         user: { select: { id: true, name: true, email: true } },
//         assets: true,
//       },
//     });

//     if (!request) throw new NotFoundException('Project request not found');

//     const isStaff = userRole !== UserRole.USER;
//     if (!isStaff && request.userId !== userId) {
//       throw new ForbiddenException('You can only view your own requests');
//     }

//     return request;
//   }

//   async update(
//     id: string,
//     dto: UpdateProjectRequestDto,
//     userId: string,
//     userRole: UserRole,
//   ) {
//     const existing = await this.prisma.projectRequest.findUnique({
//       where: { id, deletedAt: null },
//     });

//     if (!existing) throw new NotFoundException('Project request not found');

//     const isStaff = userRole !== UserRole.USER;

//     // Status transition validation
//     if (dto.status && existing.status !== dto.status) {
//       if (!this.allowedTransitions[existing.status].includes(dto.status)) {
//         throw new BadRequestException(
//           `Cannot change status from ${existing.status} to ${dto.status}`,
//         );
//       }
//     }

//     // Non-staff users can only update their own requests
//     if (!isStaff && existing.userId !== userId) {
//       throw new ForbiddenException('You can only update your own requests');
//     }

//     // Only staff can change status
//     if (dto.status && !isStaff) {
//       throw new ForbiddenException('Only staff can change request status');
//     }

//     const updated = await this.prisma.projectRequest.update({
//       where: { id },
//       data: {
//         ...dto,
//         email: dto.email ? dto.email.toLowerCase().trim() : undefined,
//         appointmentDate: dto.appointmentDate ? new Date(dto.appointmentDate) : undefined,
//       },
//       include: {
//         user: { select: { id: true, name: true, email: true } },
//         assets: true,
//       },
//     });

//     this.logger.log(`Project request ${id} updated by ${userId}`);
//     return updated;
//   }

//   async softDelete(id: string, userId: string, userRole: UserRole) {
//     const existing = await this.prisma.projectRequest.findUnique({
//       where: { id },
//     });

//     if (!existing || existing.deletedAt) throw new NotFoundException('Request not found');

//     const isStaff = userRole !== UserRole.USER;
//     if (!isStaff && existing.userId !== userId) {
//       throw new ForbiddenException('You can only delete your own requests');
//     }

//     await this.prisma.projectRequest.update({
//       where: { id },
//       data: { deletedAt: new Date() },
//     });

//     this.logger.warn(`Project request ${id} soft-deleted by ${userId}`);
//     return { message: 'Project request deleted successfully (soft delete)' };
//   }

//   async getStats(userRole: UserRole) {
//     if (userRole === UserRole.USER) {
//       throw new ForbiddenException('Only staff can view statistics');
//     }

//     const [total, pending, reviewed, scheduled, completed, cancelled] = await Promise.all([
//       this.prisma.projectRequest.count({ where: { deletedAt: null } }),
//       this.prisma.projectRequest.count({ where: { status: StatusEnum.PENDING, deletedAt: null } }),
//       this.prisma.projectRequest.count({ where: { status: StatusEnum.REVIEWED, deletedAt: null } }),
//       this.prisma.projectRequest.count({ where: { status: StatusEnum.SCHEDULED, deletedAt: null } }),
//       this.prisma.projectRequest.count({ where: { status: StatusEnum.COMPLETED, deletedAt: null } }),
//       this.prisma.projectRequest.count({ where: { status: StatusEnum.CANCELLED, deletedAt: null } }),
//     ]);

//     return {
//       total,
//       byStatus: { pending, reviewed, scheduled, completed, cancelled },
//     };
//   }
// }
