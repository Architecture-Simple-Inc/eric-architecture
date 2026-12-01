import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  UnauthorizedException,
  Logger,
} from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import * as bcrypt from 'bcrypt';
import { issueClaimToken as mintClaimToken } from 'src/common/claim-token.util';

import {
  RequestStatus,
  UserRole,
  User,
  Prisma,
  ProjectRequest,
  ServiceType,
  MeetingStatus,
  MeetingType,
  ProposalStatus,
} from '@prisma/client';
import { PrismaService } from 'src/prisma/prisma.service';
import { MailerService } from 'src/utils/email/email.service';
import { GetMyMeetingsDto, QueryProjectRequestDto } from './dto/query-project-request.dto';
import { UpdateRequestStatusDto } from './dto/update-request-status.dto';
import { CreateMeetingLinkDto } from './dto/create-meeting-link.dto';
import { UpdateClientDetailsDto } from './dto/update-client-details.dto';
import { NotificationService } from 'src/modules/notification/notification.service';
import { clientProjectLink, staffProjectLink } from 'src/common/notification-links';
import { PaymentService } from 'src/modules/payment/payment.service';
import { ReviewRequestService } from '../review-request/review-request.service';
import { PromotionSubmissionsService } from 'src/modules/promotions/promotion-submissions.service';
import {
  SiteSettingsService,
  parseTimeToMinutes,
} from 'src/modules/site-settings/site-settings.service';

/**
 * The zone the firm's office hours are expressed in.
 *
 * Office hours are wall-clock times — "12:00 to 16:30" means noon to half four
 * *at the studio*. Comparing them against an absolute instant therefore has to
 * happen in the studio's zone; doing it in the server's meant the check moved
 * whenever the process did, and rejected bookings that were plainly inside the
 * advertised window.
 *
 * A constant rather than a setting, because the firm operates from one place
 * (San Diego). Promote it to site settings the day that stops being true.
 */
const STUDIO_TIME_ZONE = 'America/Los_Angeles';

/** Minutes past midnight for `date`, read in `timeZone`. */
const zonedMinutes = (date: Date, timeZone: string): number => {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    // h23 rather than hour12:false — the latter reports midnight as "24" on
    // some ICU builds, which would read as the end of the day, not the start.
    hourCycle: 'h23',
    hour: '2-digit',
    minute: '2-digit',
  }).formatToParts(date);

  const valueOf = (type: string) =>
    Number(parts.find((part) => part.type === type)?.value ?? '0');

  return valueOf('hour') * 60 + valueOf('minute');
};

/**
 * "Thursday, September 10, 2026 at 02:00 PM PDT" — on the studio's own clock.
 *
 * Every scheduling decision in this file is made in STUDIO_TIME_ZONE, but the
 * outgoing emails were formatted with no `timeZone` at all, which means the
 * server's. On a UTC host a 2 PM San Diego meeting was announced as 9 PM, and
 * the reader had no way to tell which clock they were being shown.
 *
 * The zone name is printed for the same reason: a bare time invites the
 * recipient to assume it is theirs.
 */
const studioDateTime = (date: Date | string): string =>
  new Date(date).toLocaleString('en-US', {
    timeZone: STUDIO_TIME_ZONE,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });

/**
 * "Thursday, September 10, 2026" in studio time.
 *
 * Also has to be zoned, not just the time: a late-afternoon Pacific meeting is
 * already the next day in UTC, so an unzoned date could name the wrong day.
 */
const studioDate = (date: Date | string): string =>
  new Date(date).toLocaleDateString('en-US', {
    timeZone: STUDIO_TIME_ZONE,
    weekday: 'long',
    year: 'numeric',
    month: 'long',
    day: 'numeric',
  });

/** `YYYY-MM-DD` for `date` in `timeZone`, for comparing calendar days. */
const zonedDateKey = (date: Date, timeZone: string): string =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

/**
 * Day of week for `date` read in `timeZone`, 0 = Sunday … 6 = Saturday.
 *
 * Read in the studio's zone for the same reason the clock is: an instant that
 * is Friday evening in California is already Saturday in Dhaka, and the open
 * days are the studio's days.
 */
const zonedWeekday = (date: Date, timeZone: string): number => {
  const short = new Intl.DateTimeFormat('en-US', {
    timeZone,
    weekday: 'short',
  }).format(date);
  return WEEKDAY_INDEX[short] ?? date.getDay();
};

const WEEKDAY_NAMES = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];

@Injectable()
export class ProjectRequestService {
  private readonly logger = new Logger(ProjectRequestService.name);

  private readonly REQUEST_MANAGERS = new Set<UserRole>([
    UserRole.SUPER_ADMIN,
    UserRole.ADMIN,
    UserRole.PROJECT_MANAGER,
  ]);

  private readonly ASSIGNABLE_ROLES = new Set<UserRole>([
    UserRole.ADMIN,
    UserRole.HIGHER_MANAGER,
    UserRole.PROJECT_MANAGER,
  ]);

  constructor(
    private prisma: PrismaService,
    private mailer: MailerService,
    private notificationService: NotificationService,
    private paymentService: PaymentService,
    private siteSettings: SiteSettingsService,
    private reviewRequests: ReviewRequestService,
    private promotionSubmissions: PromotionSubmissionsService,
  ) { }

  private canManageRequests(user: User): boolean {
    return this.REQUEST_MANAGERS.has(user.role);
  }

  private async isUserInProjectTeams(projectRequestId: string, userId: string): Promise<boolean> {
    if (this.REQUEST_MANAGERS.has(UserRole.SUPER_ADMIN) || this.REQUEST_MANAGERS.has(UserRole.ADMIN) || this.REQUEST_MANAGERS.has(UserRole.PROJECT_MANAGER)) {
        // We need to check the actual user role, not the set
    }
    // Re-evaluating: better to check role directly for administrative bypass
    return false; // placeholder
  }

  private isAdminOrManager(user: User): boolean {
    return user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN || user.role === UserRole.PROJECT_MANAGER;
  }

  /**
   * Staff who may read the whole pipeline but write none of it.
   *
   * These accounts are read-only, not restricted: the dashboard hides every
   * control that writes, and the write endpoints here refuse them by role
   * regardless. So there is nothing to protect by narrowing what they can
   * *see*, and narrowing it was actively wrong — the list and its counts were
   * filtered to projects whose team the user belonged to, which meant a newly
   * created employee, who is on no team yet, opened the Studio tab to zeros
   * across the board.
   *
   * Team membership answers "which of these are mine", which is what the Your
   * Projects row is for. It is not what decides whether the firm's pipeline is
   * visible at all.
   */
  private isReadOnlyStaff(user: User): boolean {
    return user.role === UserRole.DRAFTER || user.role === UserRole.EMPLOYEE;
  }


  private async isAssignedToProject(projectRequestId: string, user: User): Promise<boolean> {
    if (this.isAdminOrManager(user)) return true;

    const project = await this.prisma.projectRequest.findUnique({
      where: { id: projectRequestId },
      include: { teams: { include: { members: true } } },
    });

    if (!project) return false;

    return project.teams.some(team => 
      team.members.some(member => member.id === user.id)
    );
  }

  async findAll(query: QueryProjectRequestDto, user: User) {
    const isStaff = user.role === UserRole.DRAFTER || user.role === UserRole.EMPLOYEE;
    const canManage = this.canManageRequests(user);

    if (!canManage && !isStaff) {
      throw new ForbiddenException('Access denied');
    }

    const {
      status,
      search,
      page = 1,
      limit = 10,
      sortBy = 'createdAt',
      order = 'desc',
    } = query;

    const skip = (page - 1) * limit;

    const conditions: Prisma.ProjectRequestWhereInput[] = [
      { deletedAt: null },
      { isArchived: query.includeArchived ? undefined : false },
      // A declined account-less inquiry stays in the DB (for the refund
      // snapshot and audit) but drops out of the working pipeline.
      { OR: [{ inquiryStatus: null }, { NOT: { inquiryStatus: 'DECLINED' } }] },
    ];

    // Drafters and employees see the whole pipeline, same as a manager does.
    // This used to be narrowed to `teams.some(members.some(id === user.id))`,
    // which left anyone not yet on a team with an empty Studio tab — see
    // isReadOnlyStaff. Their restriction is that they cannot change any of it.

    if (query.archivedOnly) {
      conditions.push({ isArchived: true });
    }

    if (status) {
      conditions.push({ status });
    }

    if (search) {
      conditions.push({
        OR: [
          { projectName: { contains: search, mode: 'insensitive' } },
          { clientFirstName: { contains: search, mode: 'insensitive' } },
          { clientLastName: { contains: search, mode: 'insensitive' } },
          { email: { contains: search, mode: 'insensitive' } },
          { companyName: { contains: search, mode: 'insensitive' } },
        ],
      });
    }

    const where: Prisma.ProjectRequestWhereInput = { AND: conditions };

    const [requests, total] = await Promise.all([
      this.prisma.projectRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: { [sortBy]: order },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              avatar: true,
            },
          },
          promotion: { select: { code: true, name: true } },
          assignedManager: {
            select: {
              id: true,
              name: true,
              email: true,
              avatar: true,
            },
          },
          teams: {
            include: {
              members: {
                select: {
                  id: true,
                  name: true,
                  email: true,
                  avatar: true,
                },
              },
            },
          },
          assets: {
            select: {
              id: true,
              type: true,
              title: true,
              cdnUrl: true,
              thumbnailUrl: true,
            },
          },
          proposals: {
            select: {
              id: true,
              proposalNumber: true,
              status: true,
              createdAt: true,
            },
          },
          stages: {
            select: {
              id: true,
              name: true,
              status: true,
              progress: true,
              completedAt: true,
            },
            orderBy: { order: 'asc' },
          },
          meetingLinks: {
            select: {
              id: true,
              meetingUrl: true,
              title: true,
              scheduledAt: true,
              endsAt: true,
              status: true,
              meetingType: true,
              // Identifies which phase a progress meeting belongs to — the
              // studio groups meetings by it.
              stageId: true,
              notes: true,
              createdAt: true,
            },
            orderBy: { scheduledAt: 'desc' },
          },
        },
      }),
      this.prisma.projectRequest.count({ where }),
    ]);

    return {
      data: requests,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }

  async findOne(id: string, user: User) {
    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            avatar: true,
            role: true,
          },
        },
        promotion: { select: { code: true, name: true } },
        assignedManager: {
          select: {
            id: true,
            name: true,
            email: true,
            avatar: true,
            // The client's project view lists their manager's contact details;
            // without this the phone row could never render.
            phoneNumber: true,
          },
        },
        teams: {
          include: {
            members: {
              select: {
                id: true,
                name: true,
                email: true,
                avatar: true,
              },
            },
          },
        },
        assets: {
          orderBy: { order: 'asc' },
        },
        stages: {
          orderBy: { order: 'asc' },
        },
        consultationRefund: true,
        proposals: {
          orderBy: { createdAt: 'desc' },
          include: {
            services: true,
            credits: true,
            projectStages: {
              orderBy: { order: 'asc' },
            },
            // The project manager who drew the contract up. The client's
            // Proposal Details modal has always had a "Created By" section but
            // this was never selected, so it read N/A for every proposal.
            createdBy: {
              select: { id: true, name: true, email: true },
            },
          },
        },
        meetingLinks: {
          select: {
            id: true,
            meetingUrl: true,
            title: true,
            scheduledAt: true,
            endsAt: true,
            status: true,
            meetingType: true,
            stageId: true,
            notes: true,
            createdAt: true,
            sentByUser: {
              select: { id: true, name: true, role: true },
            },
          },
          orderBy: { scheduledAt: 'desc' },
        },
      },
    });

    if (!request) {
      throw new NotFoundException('Request not found');
    }

    const isTeamMember = request.teams?.some(team => 
      team.members?.some(member => member.id === user.id)
    );

    // Read-only staff are allowed in without being on the team — the list they
    // reached this from shows the whole pipeline, so refusing the detail would
    // leave every row a dead end.
    if (
      !this.canManageRequests(user) &&
      !this.isReadOnlyStaff(user) &&
      request.userId !== user.id &&
      !isTeamMember
    ) {
      throw new ForbiddenException('Access denied');
    }

    return request;
  }

  async getRequestsByStatus(user: User) {
    const isStaff = user.role === UserRole.DRAFTER || user.role === UserRole.EMPLOYEE;
    const canManage = this.canManageRequests(user);

    if (!canManage && !isStaff) {
      throw new ForbiddenException('Access denied');
    }

    // 1. Global Stats - For "all projects visible to this user".
    //
    // All four counts describe the same population, so the Firm Projects cards
    // agree with the tabs above the table. Active and Done used to be narrowed
    // to the current calendar year while Inquiry and Bidding were not, which
    // made the card disagree with its own tab: an ACTIVE project whose
    // `projectStartedAt` was never set fell outside `>= yearStart` — SQL treats
    // a NULL comparison as unknown, not true — so the card read one lower than
    // the Active tab beside it. Archived rows stay excluded throughout.
    const baseGlobal: Prisma.ProjectRequestWhereInput = {
      deletedAt: null,
      // Declined account-less inquiries are out of the pipeline.
      OR: [{ inquiryStatus: null }, { NOT: { inquiryStatus: 'DECLINED' } }],
    };
    // No team narrowing here either: "Firm Projects" means the firm's, and it
    // has to agree with the list and tabs below it, which no longer narrow.
    // Only the Your Projects row further down is scoped to the viewer.

    const [pipelineCounts, activeCount, doneCount] = await Promise.all([
      this.prisma.projectRequest.groupBy({
        by: ['status'],
        where: {
          ...baseGlobal,
          isArchived: false,
          status: {
            in: [
              RequestStatus.PENDING,
              RequestStatus.REVIEWED,
              RequestStatus.SCHEDULED,
            ],
          },
        },
        _count: true,
      }),
      this.prisma.projectRequest.count({
        where: {
          ...baseGlobal,
          isArchived: false,
          status: RequestStatus.ACTIVE,
        },
      }),
      this.prisma.projectRequest.count({
        where: {
          ...baseGlobal,
          isArchived: false,
          status: RequestStatus.COMPLETED,
        },
      }),
    ]);

    const globalStats = {
      total: 0,
      inquiry: 0,
      bidding: 0,
      active: activeCount,
      done: doneCount,
    };

    pipelineCounts.forEach((item) => {
      const count = item._count;
      if (
        item.status === RequestStatus.PENDING ||
        item.status === RequestStatus.REVIEWED
      ) {
        globalStats.inquiry += count;
      } else if (item.status === RequestStatus.SCHEDULED) {
        globalStats.bidding += count;
      }
    });

    // Summed after the loop, and over all four buckets.
    //
    // This was `activeCount + doneCount`, computed before inquiry and bidding
    // had been counted at all — so the Total card left out every project still
    // in the pipeline and read far lower than the four cards beside it and the
    // "All (n)" tab under them, which cover the same population.
    globalStats.total =
      globalStats.inquiry +
      globalStats.bidding +
      globalStats.active +
      globalStats.done;

    // 2. Assigned Stats - For "only assigned projects' stat"
    const assignedWhere: Prisma.ProjectRequestWhereInput = {
      deletedAt: null,
      isArchived: false,
    };

    if (canManage) {
      assignedWhere.assignedManagerId = user.id;
    } else {
      // For staff, filter by team membership
      assignedWhere.teams = { some: { members: { some: { id: user.id } } } };
    }

    const [assignedCounts, assignedTotal, taskCount] = await Promise.all([
      this.prisma.projectRequest.groupBy({
        by: ['status'],
        where: assignedWhere,
        _count: true,
      }),
      this.prisma.projectRequest.count({
        where: assignedWhere,
      }),
      this.prisma.projectStage.count({
        where: {
          projectRequest: assignedWhere,
        },
      }),
    ]);

    const assignedStats = {
      total: assignedTotal,
      complete: 0,
      inProgress: 0,
      notStarted: 0,
      tasks: taskCount,
    };

    assignedCounts.forEach((item) => {
      const status = item.status;
      const count = item._count;

      if (status === RequestStatus.COMPLETED) {
        assignedStats.complete += count;
      } else if (status === RequestStatus.ACTIVE) {
        assignedStats.inProgress += count;
      } else if (
        status === RequestStatus.PENDING ||
        status === RequestStatus.REVIEWED ||
        status === RequestStatus.SCHEDULED
      ) {
        assignedStats.notStarted += count;
      }
    });

    return {
      global: globalStats,
      assigned: assignedStats,
    };
  }

  async assignManager(projectId: string, managerId: string, user: User) {
    // Only SUPER_ADMIN can assign project managers
    if (user.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Only Super Admin can assign project managers');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id: projectId, deletedAt: null },
    });

    if (!request) {
      throw new NotFoundException('Project request not found');
    }

    // Verify the manager exists and has the right role
    if (managerId) {
      const manager = await this.prisma.user.findUnique({
        where: { id: managerId },
      });

      if (!manager) {
        throw new NotFoundException('Manager not found');
      }

      if (manager.role !== UserRole.PROJECT_MANAGER && manager.role !== UserRole.SUPER_ADMIN && manager.role !== UserRole.ADMIN) {
        throw new BadRequestException('User is not a project manager');
      }
    }

    const updated = await this.prisma.projectRequest.update({
      where: { id: projectId },
      data: {
        assignedManagerId: managerId || null,
      },
      include: {
        assignedManager: {
          select: {
            id: true,
            name: true,
            email: true,
            avatar: true,
          },
        },
      },
    });

    return updated;
  }

  async assignTeams(projectId: string, teamIds: string[], user: User) {
    const request = await this.prisma.projectRequest.findUnique({
      where: { id: projectId, deletedAt: null },
      include: { assignedManager: true },
    });

    if (!request) {
      throw new NotFoundException('Project request not found');
    }

    // Only Admin or the assigned Manager can assign teams
    if (user.role !== UserRole.SUPER_ADMIN && user.role !== UserRole.ADMIN && request.assignedManagerId !== user.id) {
      throw new ForbiddenException('Only the assigned manager or admin can assign teams');
    }

    const updated = await this.prisma.projectRequest.update({
      where: { id: projectId },
      data: {
        teams: {
          set: teamIds.map(id => ({ id })),
        },
      },
      include: {
        teams: {
          include: {
            members: true,
          },
        },
      },
    });

    // Notify all team members
    const membersToNotify = new Set<string>();
    updated.teams.forEach(team => {
      team.members.forEach(member => {
        membersToNotify.add(member.id);
      });
    });

    for (const memberId of membersToNotify) {
      await this.notificationService.createNotification({
        userId: memberId,
        type: 'PROJECT_ASSIGNED_TO_TEAM',
        title: `Project Assigned: ${updated.projectName}`,
        message: `Your team has been assigned to the project "${updated.projectName}".`,
        link: staffProjectLink(updated.id, 'management'),
        projectRequestId: updated.id,
      });

      // Also send email
      const member = updated.teams.flatMap(t => t.members).find(m => m.id === memberId);
      if (member) {
        await this.mailer.sendGeneralNotification(
          member.email,
          member.name || 'Team Member',
          {
            title: `Project Assigned: ${updated.projectName}`,
            message: `Your team has been assigned to the project "${updated.projectName}". Please log in to view details.`
          }
        );
      }
    }
    
    return updated;
  }

  async startProject(projectId: string, user: User) {
    const request = await this.prisma.projectRequest.findUnique({
      where: { id: projectId, deletedAt: null },
    });

    if (!request) {
      throw new NotFoundException('Project request not found');
    }

    // Only the assigned manager, Admin, or Team Member can start the project
    const isAssigned = await this.isAssignedToProject(projectId, user);
    if (user.role !== UserRole.SUPER_ADMIN && user.role !== UserRole.ADMIN && request.assignedManagerId !== user.id && !isAssigned) {
      throw new ForbiddenException('Only the assigned manager, admin, or team members can start the project');
    }

    if (request.isProjectStarted) {
      throw new BadRequestException('Project is already started');
    }

    return this.prisma.projectRequest.update({
      where: { id: projectId },
      data: {
        isProjectStarted: true,
        projectStartedAt: new Date(),
        status: RequestStatus.ACTIVE,
      },
    });
  }

  async updateStatus(id: string, dto: UpdateRequestStatusDto, user: User) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    if (!(await this.isAssignedToProject(id, user))) {
       throw new ForbiddenException('Access denied to this project');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
      include: {
        user: true,
      },
    });

    if (!request) {
      throw new NotFoundException('Request not found');
    }

    this.validateStatusTransition(request.status, dto.status);

    // The end date belongs to the status, not alongside it. Moving a project to
    // COMPLETED by hand has to stop its timer, and moving it back off COMPLETED
    // has to restart it — the financial year a project's contract settles in is
    // read from this date, so leaving it unset stranded the project with a
    // timer that never stopped.
    const isCompleting = dto.status === RequestStatus.COMPLETED;
    const completedAt = isCompleting
      ? (request.projectCompletedAt ?? new Date())
      : null;
    const totalDurationMonths =
      completedAt && request.projectStartedAt
        ? (completedAt.getTime() - request.projectStartedAt.getTime()) /
          (1000 * 60 * 60 * 24 * 30.44)
        : null;

    const updated = await this.prisma.projectRequest.update({
      where: { id },
      data: {
        status: dto.status,
        projectCompletedAt: completedAt,
        totalDurationMonths,
        updatedAt: new Date(),
      },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
          },
        },
      },
    });

    if (request.user) {
      await this.sendStatusChangeEmail(updated, dto.notes);
    }

    // Completed / Contract Closed: invite the client to leave a Google review.
    // Not awaited — the email must never hold up or undo the status change,
    // and the service records its own outcome (and refuses a second
    // automatic send for the same project).
    if (isCompleting && request.status !== RequestStatus.COMPLETED) {
      void this.reviewRequests.sendAutomatic(id);
    }

    this.logger.log(
      `Request ${id} status changed to ${dto.status} by ${user.email}`,
    );

    return {
      success: true,
      message: `Project request status updated to ${dto.status} successfully`,
      data: updated,
    };
  }

  private validateStatusTransition(
    current: RequestStatus,
    next: RequestStatus,
  ) {
    const validTransitions: Record<RequestStatus, RequestStatus[]> = {
      [RequestStatus.PENDING]: [
        RequestStatus.REVIEWED,
        RequestStatus.CANCELLED,
      ],
      [RequestStatus.REVIEWED]: [
        RequestStatus.SCHEDULED,
        RequestStatus.CANCELLED,
      ],
      [RequestStatus.SCHEDULED]: [
        RequestStatus.ACTIVE,
        RequestStatus.COMPLETED,
        RequestStatus.CANCELLED,
      ],
      [RequestStatus.ACTIVE]: [
        RequestStatus.COMPLETED,
        RequestStatus.CANCELLED,
      ],
      [RequestStatus.COMPLETED]: [],
      [RequestStatus.CANCELLED]: [],
    };

    if (!validTransitions[current]?.includes(next)) {
      throw new BadRequestException(
        `Cannot transition from ${current} to ${next}`,
      );
    }
  }

  private async sendStatusChangeEmail(
    request: ProjectRequest & { user: any },
    notes?: string,
  ) {
    if (!request.user) return;

    try {
      await this.mailer.sendRequestStatusChange(
        request.user.email,
        request.user.name || 'Client',
        {
          requestId: request.id,
          projectName: request.projectName,
          status: request.status,
          notes,
        },
      );
    } catch (error) {
      this.logger.error(
        `Failed to send status email for request ${request.id}`,
        error,
      );
    }
  }

  async assignRequest(id: string, targetUserId: string, user: User) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
    });

    if (!request) {
      throw new NotFoundException('Request not found');
    }

    const targetUser = await this.prisma.user.findUnique({
      where: { id: targetUserId },
    });

    if (!targetUser) {
      throw new NotFoundException('Target user not found');
    }

    if (!this.ASSIGNABLE_ROLES.has(targetUser.role)) {
      throw new BadRequestException('Target user cannot be assigned requests');
    }

    this.logger.log(
      `Request ${id} assigned to ${targetUser.email} by ${user.email}`,
    );

    return { message: 'Request assigned successfully' };
  }

  async updateDriveLink(id: string, driveLink: string, user: User) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    if (!(await this.isAssignedToProject(id, user))) {
      throw new ForbiddenException('Access denied to this project');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
    });

    if (!request) {
      throw new NotFoundException('Request not found');
    }

    const updated = await this.prisma.projectRequest.update({
      where: { id },
      data: { driveLink },
    });

    return {
      success: true,
      message: 'Google Drive link updated successfully',
      data: updated,
    };
  }

  /**
   * Save the client contact details edited on the proposal wizard's Client
   * step back onto the project request. Only the keys actually sent are
   * touched, so a partially filled form can't blank out existing data.
   */
  async updateClientDetails(
    id: string,
    dto: UpdateClientDetailsDto,
    user: User,
  ) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    if (!(await this.isAssignedToProject(id, user))) {
      throw new ForbiddenException('Access denied to this project');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
    });

    if (!request) {
      throw new NotFoundException('Request not found');
    }

    // An omitted key is left alone; a key sent empty clears the column.
    const clean = (value?: string) =>
      value === undefined ? undefined : value.trim() || null;

    const data: Prisma.ProjectRequestUpdateInput = {
      clientFirstName: dto.clientFirstName?.trim() || undefined,
      clientLastName: dto.clientLastName?.trim() || undefined,
      companyName: clean(dto.companyName),
      phone: clean(dto.phone),
      streetAddress: clean(dto.streetAddress),
      aptSuiteUnit: clean(dto.aptSuiteUnit),
      city: clean(dto.city),
      state: clean(dto.state),
      zipCode: clean(dto.zipCode),
      // country is non-nullable in the schema, so it can only be replaced
      country: dto.country?.trim() || undefined,
      additionalComments: clean(dto.additionalComments),
    };

    const updated = await this.prisma.projectRequest.update({
      where: { id },
      data,
    });

    this.logger.log(`Client details updated on request ${id} by ${user.email}`);

    return {
      success: true,
      message: 'Client details updated successfully',
      data: updated,
    };
  }

  async deleteDriveLink(id: string, user: User) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    if (!(await this.isAssignedToProject(id, user))) {
      throw new ForbiddenException('Access denied to this project');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
    });

    if (!request) {
      throw new NotFoundException('Request not found');
    }

    const updated = await this.prisma.projectRequest.update({
      where: { id },
      data: { driveLink: null },
    });

    return {
      success: true,
      message: 'Google Drive link removed successfully',
      data: updated,
    };
  }

  async deleteRequest(id: string, password: string, user: User) {
    if (user.role !== UserRole.SUPER_ADMIN) {
      throw new ForbiddenException('Access denied');
    }

    if (!password) {
      throw new UnauthorizedException('Password is required to delete a project');
    }

    const fullUser = await this.prisma.user.findUnique({
      where: { id: user.id },
    });

    if (!fullUser?.password || !(await bcrypt.compare(password, fullUser.password))) {
      throw new UnauthorizedException('Incorrect password');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id },
    });

    if (!request) {
      throw new NotFoundException('Request not found');
    }

    // Money that actually changed hands is not ours to erase. Archiving keeps
    // the project out of the way without destroying the payment history.
    const settledPayments = await this.prisma.payment.count({
      where: { projectRequestId: id, paymentStatus: 'COMPLETED' },
    });

    if (settledPayments > 0) {
      throw new BadRequestException(
        `This project has ${settledPayments} completed payment(s) and cannot be deleted. Archive it instead to keep the financial record intact.`,
      );
    }

    // Most rows pointing at a project request use Prisma's default referential
    // action (Restrict), so the delete fails with P2003 unless the dependents go
    // first — proposals_projectRequestId_fkey is the one that trips in practice.
    // Order matters: payments hold a required FK to the proposal, so they have
    // to clear before it.
    await this.prisma.$transaction(async (tx) => {
      await tx.refundRequest.deleteMany({ where: { projectRequestId: id } });
      await tx.payment.deleteMany({ where: { projectRequestId: id } });
      await tx.meetingLink.deleteMany({ where: { projectRequestId: id } });
      // Stages hang off the request by an optional FK, so they would be
      // orphaned rather than removed. Their deadline reminders cascade.
      await tx.projectStage.deleteMany({ where: { projectRequestId: id } });
      // Services, credits and amendment requests cascade from the proposal.
      await tx.proposal.deleteMany({ where: { projectRequestId: id } });
      // Not a real FK — just an id column that would otherwise dangle.
      await tx.notification.deleteMany({ where: { projectRequestId: id } });

      await tx.projectRequest.delete({ where: { id } });
    });

    this.logger.log(`Request ${id} permanently deleted by ${user.email}`);
    return { message: 'Project permanently deleted successfully' };
  }

  async archiveRequest(id: string, user: User) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
    });

    if (!request) {
      throw new NotFoundException('Request not found');
    }

    const updated = await this.prisma.projectRequest.update({
      where: { id },
      data: {
        isArchived: true,
        archivedAt: new Date(),
        archiverId: user.id,
      },
    });

    this.logger.log(`Request ${id} archived by ${user.email}`);

    return {
      success: true,
      message: 'Project archived successfully',
      data: updated,
    };
  }

  async unarchiveRequest(id: string, user: User) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    const updated = await this.prisma.projectRequest.update({
      where: { id },
      data: {
        isArchived: false,
        archivedAt: null,
        archiverId: null,
      },
    });

    this.logger.log(`Request ${id} unarchived by ${user.email}`);

    return {
      success: true,
      message: 'Project restored from archive successfully',
      data: updated,
    };
  }

  async getArchivedRequests(user: User) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    return this.prisma.projectRequest.findMany({
      where: { isArchived: true, deletedAt: null },
      orderBy: { archivedAt: 'desc' },
      include: {
        user: { select: { name: true, email: true } },
      },
    });
  }

  async getMyRequests(user: User, query: QueryProjectRequestDto) {
    const { status, page = 1, limit = 10 } = query;
    const skip = (page - 1) * limit;

    const where: Prisma.ProjectRequestWhereInput = {
      deletedAt: null,
      isArchived: false,
    };

    // For staff roles (PM/Admin/Super Admin), show projects assigned to them
    // For clients/regular users, show projects they created
    // For staff roles (PM/Admin/Super Admin), show projects assigned to them or their teams
    if (this.canManageRequests(user)) {
      where.OR = [
        { assignedManagerId: user.id },
        { teams: { some: { members: { some: { id: user.id } } } } }
      ];
    } else {
      // For drafters/employees who can't "manage" requests but are team members
      if (user.role === UserRole.DRAFTER || user.role === UserRole.EMPLOYEE) {
        where.teams = { some: { members: { some: { id: user.id } } } };
      } else {
        where.userId = user.id;
      }
    }

    if (status) {
      where.status = status;
    }

    const [requests, total] = await Promise.all([
      this.prisma.projectRequest.findMany({
        where,
        skip,
        take: limit,
        orderBy: { createdAt: 'desc' },
        include: {
          user: {
            select: {
              id: true,
              name: true,
              email: true,
              avatar: true,
            },
          },
          promotion: { select: { code: true, name: true } },
          assignedManager: {
            select: {
              id: true,
              name: true,
              email: true,
              avatar: true,
            },
          },
          assets: {
            select: {
              id: true,
              type: true,
              title: true,
              cdnUrl: true,
              thumbnailUrl: true,
            },
          },
          proposals: {
            select: {
              id: true,
              proposalNumber: true,
              status: true,
              totalAmount: true,
              createdAt: true,
            },
          },
          stages: {
            select: {
              id: true,
              name: true,
              status: true,
              progress: true,
              completedAt: true,
            },
            orderBy: { order: 'asc' },
          },
          meetingLinks: {
            orderBy: { scheduledAt: 'desc' },
            select: {
              id: true,
              meetingUrl: true,
              title: true,
              scheduledAt: true,
              endsAt: true,
              status: true,
              meetingType: true,
              stageId: true,
              notes: true,
              emailSent: true,
              createdAt: true,
              sentByUser: {
                select: {
                  id: true,
                  name: true,
                  role: true,
                },
              },
            },
          },
        },
      }),
      this.prisma.projectRequest.count({ where }),
    ]);

    // The internal project folder is for the architect and PM only. It is
    // stripped from the payload rather than hidden in the UI, because a hidden
    // card still ships the URL in the response body for anyone reading the
    // network tab. Anything meant for the client goes in the shared folder.
    if (user.role === UserRole.USER) {
      for (const request of requests) {
        (request as { driveLink?: string | null }).driveLink = undefined;
      }
    }

    return {
      data: requests,
      meta: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    };
  }


  async sendMeetingLink(dto: CreateMeetingLinkDto, staff: User) {
    // 1. Only staff can send
    if (!this.canManageRequests(staff)) {
      throw new ForbiddenException('Access denied');
    }

    // Check if assigned to project
    if (!(await this.isAssignedToProject(dto.projectRequestId, staff))) {
      throw new ForbiddenException('You are not assigned to this project team');
    }

    // 2. Find the project request + its linked user
    const projectRequest = await this.prisma.projectRequest.findFirst({
      where: { id: dto.projectRequestId, deletedAt: null },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    });

    if (!projectRequest) {
      throw new NotFoundException('Project request not found');
    }

    // 3. Must have a linked user to send email to
    if (!projectRequest.userId || !projectRequest.user) {
      throw new BadRequestException(
        'This project request has no linked user. Cannot send meeting link.',
      );
    }

    // ── PHASE PROGRESS MEETINGS — TEMPORARILY DISABLED (2026-08-31) ──────────
    // Only Initial Consultation and Project Kick-off meetings are in use for
    // now. To bring phase meetings back: uncomment this validation block AND
    // restore `stageId` / `meetingType` in the create below.
    /*
    // 3b. Phase-scoped meetings: only allowed post-acceptance, and gated on
    // payment for INSTALLMENT proposals (LUMP_SUM proposals are unrestricted).
    if (dto.stageId) {
      const stage = await this.prisma.projectStage.findUnique({
        where: { id: dto.stageId },
        include: { proposal: true },
      });

      if (!stage || !stage.proposal || stage.proposal.projectRequestId !== dto.projectRequestId) {
        throw new NotFoundException('Project stage not found for this project');
      }

      if (stage.proposal.status !== 'ACCEPTED') {
        throw new ForbiddenException(
          'This phase cannot be scheduled until its contract has been accepted.',
        );
      }

      // A phase meeting is only bookable once it has been paid for. On a lump
      // sum plan that means the whole project fee; by-phase means this phase.
      // Neither plan is exempt — skipping the lump-sum branch here let clients
      // book progress calls on an entirely unpaid project.
      const isLumpSumPlan =
        stage.proposal.paymentType === 'LUMP_SUM' ||
        stage.proposal.paymentMethod === 'LUMP_SUM' ||
        stage.proposal.paymentMethod === 'lumpSum';

      const completedPayment = await this.prisma.payment.findFirst({
        where: isLumpSumPlan
          ? {
              projectRequestId: dto.projectRequestId,
              paymentType: 'LUMP_SUM',
              paymentStatus: 'COMPLETED',
            }
          : {
              stageId: dto.stageId,
              paymentType: 'INSTALLMENT',
              paymentStatus: 'COMPLETED',
            },
        select: { id: true },
      });

      if (!completedPayment) {
        throw new ForbiddenException(
          isLumpSumPlan
            ? 'The project payment must be completed before a phase meeting can be scheduled.'
            : 'Client must complete payment for this phase before a meeting can be scheduled.',
        );
      }
    }
    */

    // 3c. Quantise the requested window to the 30-minute grid and make sure
    // the manager's calendar is actually free for it.
    const { start, end } = this.normalizeMeetingWindow(
      dto.scheduledAt,
      dto.endsAt,
    );
    const scheduleOwnerId = await this.resolveScheduleOwnerId(
      dto.projectRequestId,
      staff.id,
    );
    await this.assertSlotAvailable(scheduleOwnerId, start, end);

    // 4. Create meeting link record
    const meetingLink = await this.prisma.meetingLink.create({
      data: {
        projectRequestId: dto.projectRequestId,
        sentToUserId: projectRequest.userId,
        sentByUserId: staff.id,
        meetingUrl: dto.meetingUrl,
        title: dto.title,
        scheduledAt: start,
        endsAt: end,
        notes: dto.notes || null,
        emailSent: false,
        status: 'PENDING_RESPONSE',
        // PHASE PROGRESS MEETINGS DISABLED (2026-08-31) — was:
        //   stageId: dto.stageId || null,
        //   meetingType: dto.meetingType ?? (dto.stageId ? 'PHASE_PROGRESS' : 'GENERAL'),
        stageId: null,
        meetingType: dto.meetingType ?? 'GENERAL',
      },
      include: {
        sentByUser: { select: { id: true, name: true, email: true, role: true } },
        sentToUser: { select: { id: true, name: true, email: true } },
        projectRequest: { select: { id: true, projectName: true, status: true } },
      },
    });

    // 5. Send email to the user
    let emailSent = false;
    try {
      await this.mailer.sendMeetingInvitation(
        projectRequest.user.email,
        projectRequest.user.name || 'Client',
        {
          meetingTitle: dto.title,
          meetingId: meetingLink.id,
          meetingUrl: dto.meetingUrl,
          scheduledAt: start,
          projectName: projectRequest.projectName,
          senderName: staff.name || 'Project Team',
          senderRole: staff.role,
          notes: dto.notes,
        },
      );
      emailSent = true;

      // 6. Update emailSent flag
      await this.prisma.meetingLink.update({
        where: { id: meetingLink.id },
        data: { emailSent: true, emailSentAt: new Date() },
      });
    } catch (error) {
      this.logger.error(
        `Failed to send meeting email for ${meetingLink.id}`,
        error,
      );
    }

    this.logger.log(
      `Meeting link sent for project ${dto.projectRequestId} by ${staff.email} to ${projectRequest.user.email}`,
    );

    return {
      success: true,
      message: emailSent
        ? 'Meeting link sent successfully and email delivered'
        : 'Meeting link created but email delivery failed',
      emailSent,
      data: meetingLink,
    };
  }

  /**
   * Payment gate for joining a meeting's video room.
   *
   * The meeting-invitation email links here rather than straight to the room,
   * so an unpaid client can't join a kickoff call just by clicking the email.
   * The client must have paid the one-time consultation fee for the project
   * (phase meetings are additionally gated on their phase payment when they
   * are booked). Staff are never gated. Returns the real room URL only when
   * the caller is actually allowed in; otherwise the frontend sends them to
   * the payment section of the project card.
   */
  async getMeetingJoinAccess(meetingId: string, user: User) {
    const meeting = await this.prisma.meetingLink.findUnique({
      where: { id: meetingId },
      select: {
        id: true,
        meetingUrl: true,
        sentToUserId: true,
        projectRequest: {
          select: { id: true, userId: true, consultationPaymentId: true },
        },
      },
    });

    if (!meeting || !meeting.projectRequest) {
      throw new NotFoundException('Meeting not found');
    }

    const pr = meeting.projectRequest;
    const isManager = this.canManageRequests(user);
    const isClient =
      pr.userId === user.id || meeting.sentToUserId === user.id;

    if (!isManager && !isClient) {
      throw new ForbiddenException('Access denied');
    }

    if (isManager) {
      return {
        allowed: !!meeting.meetingUrl,
        meetingUrl: meeting.meetingUrl,
        projectRequestId: pr.id,
        reason: meeting.meetingUrl ? undefined : 'no_link',
      };
    }

    if (!pr.consultationPaymentId) {
      return {
        allowed: false,
        meetingUrl: null,
        projectRequestId: pr.id,
        reason: 'consultation_unpaid',
      };
    }

    if (!meeting.meetingUrl) {
      return {
        allowed: false,
        meetingUrl: null,
        projectRequestId: pr.id,
        reason: 'no_link',
      };
    }

    return {
      allowed: true,
      meetingUrl: meeting.meetingUrl,
      projectRequestId: pr.id,
    };
  }

  /**
   * Remove a meeting outright — a declined request, a duplicate, or a call
   * that's been and gone. Deleting rather than hiding matters: a stale row
   * still occupies the manager's calendar and clutters the client's history.
   */
  async deleteMeeting(meetingId: string, staff: User) {
    if (!this.canManageRequests(staff)) {
      throw new ForbiddenException('Access denied');
    }

    const meeting = await this.prisma.meetingLink.findUnique({
      where: { id: meetingId },
      select: { id: true, title: true, projectRequestId: true },
    });

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (!(await this.isAssignedToProject(meeting.projectRequestId, staff))) {
      throw new ForbiddenException('You are not assigned to this project team');
    }

    await this.prisma.meetingLink.delete({ where: { id: meetingId } });

    this.logger.log(
      `Meeting ${meetingId} ("${meeting.title}") deleted by ${staff.email}`,
    );

    return { success: true, message: 'Meeting removed.' };
  }

  /**
   * Attach the joining link to a meeting that already exists — the second half
   * of accepting a client's requested time.
   *
   * The client's request IS the meeting; it just has no URL yet. Sending a
   * fresh `sendMeetingLink` for the same slot would create a duplicate row and
   * collide with the very booking the PM just confirmed, so the agreed time is
   * updated in place instead.
   *
   * Re-timing is allowed (the slot is re-checked, ignoring this row), but a
   * moved meeting drops back to PENDING_RESPONSE — the client agreed to the
   * old time, not the new one.
   */
  async attachMeetingLink(
    meetingId: string,
    dto: {
      meetingUrl: string;
      title?: string;
      notes?: string;
      scheduledAt?: string;
      endsAt?: string;
    },
    staff: User,
  ) {
    if (!this.canManageRequests(staff)) {
      throw new ForbiddenException('Access denied');
    }

    const meeting = await this.prisma.meetingLink.findUnique({
      where: { id: meetingId },
      include: {
        projectRequest: {
          include: { user: { select: { id: true, name: true, email: true } } },
        },
      },
    });

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (!(await this.isAssignedToProject(meeting.projectRequestId, staff))) {
      throw new ForbiddenException('You are not assigned to this project team');
    }

    // A declined time was never agreed, so there is nothing to send a link for
    // — the sender proposes a fresh meeting instead. The UI hides the action,
    // but the rule belongs here where it cannot be bypassed.
    if (meeting.status === MeetingStatus.DECLINED) {
      throw new BadRequestException(
        'This meeting was declined. Propose a new time instead of sending a link for it.',
      );
    }

    // Only re-check the calendar when the time actually moves.
    const isRetimed = Boolean(dto.scheduledAt);
    let start = meeting.scheduledAt;
    let end = this.meetingEnd(meeting);

    if (isRetimed) {
      const window = this.normalizeMeetingWindow(dto.scheduledAt!, dto.endsAt);
      start = window.start;
      end = window.end;

      const scheduleOwnerId = await this.resolveScheduleOwnerId(
        meeting.projectRequestId,
        staff.id,
      );
      await this.assertSlotAvailable(scheduleOwnerId, start, end, meeting.id);
    }

    const movedInTime =
      start.getTime() !== meeting.scheduledAt.getTime() ||
      end.getTime() !== this.meetingEnd(meeting).getTime();

    const updated = await this.prisma.meetingLink.update({
      where: { id: meetingId },
      data: {
        meetingUrl: dto.meetingUrl,
        ...(dto.title ? { title: dto.title } : {}),
        ...(dto.notes !== undefined ? { notes: dto.notes || null } : {}),
        scheduledAt: start,
        endsAt: end,
        // A moved meeting needs the client's agreement again; an unchanged one
        // stays as it is (typically already ACCEPTED).
        ...(movedInTime ? { status: MeetingStatus.PENDING_RESPONSE } : {}),
      },
      include: {
        sentByUser: { select: { id: true, name: true, email: true, role: true } },
        sentToUser: { select: { id: true, name: true, email: true } },
        projectRequest: { select: { id: true, projectName: true, status: true } },
      },
    });

    const client = meeting.projectRequest?.user;
    let emailSent = false;

    if (client?.email) {
      try {
        await this.mailer.sendMeetingInvitation(
          client.email,
          client.name || 'Client',
          {
            meetingTitle: updated.title,
            meetingId: meetingId,
            meetingUrl: dto.meetingUrl,
            scheduledAt: start,
            projectName: meeting.projectRequest.projectName,
            senderName: staff.name || 'Project Team',
            senderRole: staff.role,
            notes: updated.notes ?? undefined,
          },
        );
        emailSent = true;
        await this.prisma.meetingLink.update({
          where: { id: meetingId },
          data: { emailSent: true, emailSentAt: new Date() },
        });
      } catch (error) {
        this.logger.error(
          `Failed to send meeting email for ${meetingId}`,
          error,
        );
      }
    }

    try {
      await this.notificationService.createNotification({
        userId: meeting.projectRequest.userId ?? meeting.sentByUserId,
        type: 'MEETING_LINK_SENT',
        title: movedInTime ? 'Meeting Time Changed' : 'Meeting Link Ready',
        message: movedInTime
          ? `"${updated.title}" has been moved to ${start.toLocaleString()}. Please confirm the new time.`
          : `The joining link for "${updated.title}" is ready.`,
        link: clientProjectLink(meeting.projectRequestId, 'meetings'),
        projectRequestId: meeting.projectRequestId,
      });
    } catch (error) {
      this.logger.error(`Failed to notify meeting link for ${meetingId}`, error);
    }

    this.logger.log(
      `Meeting link attached to ${meetingId} by ${staff.email}${movedInTime ? ' (re-timed)' : ''}`,
    );

    return {
      success: true,
      message: movedInTime
        ? 'Meeting moved and link sent. The client needs to confirm the new time.'
        : emailSent
          ? 'Meeting link sent successfully and email delivered'
          : 'Meeting link saved but email delivery failed',
      emailSent,
      data: updated,
    };
  }

  /**
   * Accept or reject a pending meeting — whoever DIDN'T send/propose it is
   * the one allowed to respond: staff respond to PENDING_CLIENT_REQUEST
   * (client-proposed dates), the owning client responds to PENDING_RESPONSE
   * (PM-proposed dates/links). Rejecting doesn't mutate the row further —
   * the sender re-proposes via a fresh sendMeetingLink/requestMeeting call.
   */
  async respondToMeeting(
    meetingId: string,
    action: 'accept' | 'reject',
    user: User,
  ) {
    const meeting = await this.prisma.meetingLink.findUnique({
      where: { id: meetingId },
      include: { projectRequest: true },
    });

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    if (meeting.status === 'PENDING_CLIENT_REQUEST') {
      if (!this.canManageRequests(user)) {
        throw new ForbiddenException('Only staff can respond to a client meeting request');
      }
    } else if (meeting.status === 'PENDING_RESPONSE') {
      if (meeting.projectRequest.userId !== user.id) {
        throw new ForbiddenException('Only the project client can respond to this meeting');
      }
    } else {
      throw new BadRequestException('This meeting has already been responded to');
    }

    // Two requests can sit on the same slot until one is accepted, so the
    // calendar is re-checked at the moment of confirmation.
    if (action === 'accept') {
      const scheduleOwnerId = await this.resolveScheduleOwnerId(
        meeting.projectRequestId,
        meeting.sentByUserId,
      );
      // Competing *requests* for the same slot are fine; only an already
      // confirmed meeting (or blocked time) stops this one. Excluding itself
      // matters too — this row is about to become the confirmed booking.
      await this.assertSlotAvailable(
        scheduleOwnerId,
        meeting.scheduledAt,
        this.meetingEnd(meeting),
        meeting.id,
      );
    }

    const newStatus: MeetingStatus = action === 'accept' ? 'ACCEPTED' : 'DECLINED';

    const updated = await this.prisma.meetingLink.update({
      where: { id: meetingId },
      data: { status: newStatus },
      include: {
        sentByUser: { select: { id: true, name: true, email: true, role: true } },
        sentToUser: { select: { id: true, name: true, email: true } },
        projectRequest: { select: { id: true, projectName: true, status: true } },
      },
    });

    // Notify whoever sent/proposed the meeting — the "other side" of
    // whichever direction just responded.
    try {
      await this.notificationService.createNotification({
        userId: meeting.sentByUserId,
        type: action === 'accept' ? 'MEETING_ACCEPTED' : 'MEETING_DECLINED',
        title: action === 'accept' ? 'Meeting Confirmed' : 'Meeting Declined',
        message:
          action === 'accept'
            ? `"${meeting.title}" for ${meeting.projectRequest.projectName} has been confirmed.`
            : `"${meeting.title}" for ${meeting.projectRequest.projectName} was declined. Please propose a new time.`,
        link: `/dashboard?project=${meeting.projectRequestId}`,
        projectRequestId: meeting.projectRequestId,
      });
    } catch (error) {
      this.logger.error(`Failed to notify meeting response for ${meetingId}`, error);
    }

    this.logger.log(`Meeting ${meetingId} ${newStatus.toLowerCase()} by ${user.email}`);

    return {
      success: true,
      message: action === 'accept' ? 'Meeting accepted' : 'Meeting declined',
      data: updated,
    };
  }

  // async getMyMeetings(userId: string) {
  // //   const meetings = await this.prisma.meetingLink.findMany({
  // //     where: { sentToUserId: userId },
  // //     orderBy: { scheduledAt: 'desc' },
  // //     include: {
  // //       projectRequest: {
  // //         select: { id: true, projectName: true, status: true, serviceType: true },
  // //       },
  // //       sentByUser: { select: { id: true, name: true, role: true } },
  // //     },
  // //   });

  // //   return {
  // //     success: true,
  // //     total: meetings.length,
  // //     data: meetings,
  // //   };
  // // }

  async getMyMeetings(
    userId: string,
    query: GetMyMeetingsDto,
  ): Promise<{
    success: true;
    data: Array<{
      id: string;
      meetingUrl: string | null;
      title: string;
      scheduledAt: Date;
      notes?: string | null;
      emailSent: boolean;
      createdAt: Date;
      status: MeetingStatus;
      stageId: string | null;
      projectRequest: {
        id: string;
        projectName: string;
        status: RequestStatus;
        serviceType: ServiceType;
      };
      sentBy: {
        id: string;
        name: string | null;
        role: UserRole;
      };
    }>;
    meta: {
      total: number;
      page: number;
      limit: number;
      totalPages: number;
      hasNext: boolean;
      hasPrevious: boolean;
    };
  }> {
    const { page = 1, limit = 20, type = 'all' } = query;

    if (!userId) {
      throw new BadRequestException('User ID is required');
    }

    // Build dynamic where clause
    const where: Prisma.MeetingLinkWhereInput = {
      sentToUserId: userId,
    };

    // Optional: filter by upcoming / past
    if (type === 'upcoming') {
      where.scheduledAt = { gte: new Date() };
    } else if (type === 'past') {
      where.scheduledAt = { lt: new Date() };
    }

    // Count total for pagination metadata
    const total = await this.prisma.meetingLink.count({ where });

    const skip = (page - 1) * limit;

    const meetings = await this.prisma.meetingLink.findMany({
      where,
      skip,
      take: limit,
      orderBy: [
        // Most important: upcoming first, then newest
        { scheduledAt: 'desc' },
        { createdAt: 'desc' },
      ],
      select: {
        id: true,
        meetingUrl: true,
        title: true,
        scheduledAt: true,
        notes: true,
        emailSent: true,
        createdAt: true,
        status: true,
        stageId: true,
        projectRequest: {
          select: {
            id: true,
            projectName: true,
            status: true,
            serviceType: true,
          },
        },
        sentByUser: {
          select: {
            id: true,
            name: true,
            role: true,
          },
        },
      },
    });

    const totalPages = Math.ceil(total / limit);

    return {
      success: true,
      data: meetings.map((m) => ({
        ...m,
        // Rename for frontend friendliness
        sentBy: m.sentByUser,
        // remove the nested sentByUser
      })),
      meta: {
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrevious: page > 1,
      },
    };
  }

  async getMyMeetingById(meetingId: string, userId: string) {
    const meeting = await this.prisma.meetingLink.findFirst({
      where: {
        id: meetingId,
        sentToUserId: userId, // user can only see their own
      },
      include: {
        projectRequest: {
          select: {
            id: true,
            projectName: true,
            status: true,
            serviceType: true,
            projectCity: true,
            projectState: true,
          },
        },
        sentByUser: { select: { id: true, name: true, role: true } },
      },
    });

    if (!meeting) {
      throw new NotFoundException('Meeting not found');
    }

    return {
      success: true,
      data: meeting,
    };
  }

  // ========================================
  // NEW INQUIRY METHODS
  // ========================================

  async checkEmailExists(email: string, staffUser: User) {
    if (!this.canManageRequests(staffUser)) {
      throw new ForbiddenException('Access denied');
    }

    if (!email) {
      throw new BadRequestException('Email is required');
    }

    const normalizedEmail = email.toLowerCase().trim();
    const user = await this.prisma.user.findUnique({
      where: { email: normalizedEmail },
      select: { role: true, emailVerified: true, password: true },
    });

    const hasPassword = !!user?.password;

    return {
      exists: !!user,
      emailVerified: user?.emailVerified ?? false,
      role: user?.role ?? null,
      hasPassword,
      // The PM is only asked for a password when there is no account yet, or
      // the account exists but has no credentials to log in with. An account
      // that already has a password is never overwritten, verified or not.
      needsPassword: !user || !hasPassword,
    };
  }

  async createNewInquiry(
    body: {
      clientInfo: {
        firstName: string;
        lastName: string;
        companyName?: string;
        email: string;
        phone?: string;
        address?: string;
        aptSuiteUnit?: string;
        city?: string;
        state?: string;
        zip?: string;
        country?: string;
        additionalNotes?: string;
      };
      projectInfo: {
        projectName: string;
        projectDescription?: string;
        additionalContext?: string;
        streetAddress?: string;
        aptSuiteUnit?: string;
        city?: string;
        state?: string;
        zip?: string;
        country?: string;
        sameAsMailingAddress?: boolean;
        serviceType?: string;
        serviceTypeOther?: string;
        projectType?: string;
        projectTypeOther?: string;
        squareFootage?: string;
        budgetRange?: string;
        timeline?: string;
      };
      password?: string;
    },
    staffUser: User,
  ) {
    if (!this.canManageRequests(staffUser)) {
      throw new ForbiddenException('Access denied');
    }

    const { clientInfo, projectInfo, password } = body;

    if (!clientInfo.email) {
      throw new BadRequestException('Email is required');
    }

    // Map service type to enum. The inquiry form posts the same slugs the
    // public New Project wizard uses; the label and enum keys are kept so
    // older callers keep working.
    const serviceTypeMap: Record<string, any> = {
      'new-construction': 'NEW_CONSTRUCTION',
      'renovation': 'RENOVATION',
      'tenant-improvement': 'TENANT_IMPROVEMENT',
      'addition': 'ADDITION',
      'interior-design': 'INTERIOR_DESIGN',
      'consultation': 'OTHER', // the form's "Other" option
      'New Construction': 'NEW_CONSTRUCTION',
      'Renovation': 'RENOVATION',
      'Renovation / Remodel': 'RENOVATION',
      'Tenant Improvement': 'TENANT_IMPROVEMENT',
      'Addition': 'ADDITION',
      'Interior Design': 'INTERIOR_DESIGN',
      'NEW_CONSTRUCTION': 'NEW_CONSTRUCTION',
      'RENOVATION': 'RENOVATION',
      'TENANT_IMPROVEMENT': 'TENANT_IMPROVEMENT',
      'ADDITION': 'ADDITION',
      'INTERIOR_DESIGN': 'INTERIOR_DESIGN',
      'OTHER': 'OTHER',
    };

    const projectCategoryMap: Record<string, any> = {
      'residential': 'RESIDENTIAL',
      'commercial': 'COMMERCIAL',
      'other': 'OTHER',
      'Residential': 'RESIDENTIAL',
      'Commercial': 'COMMERCIAL',
      'Interior': 'INTERIOR',
      'Mixed-Use': 'MIXED_USE',
      'Tenant Improvement': 'TENANT_IMPROVEMENT',
      'Remodel': 'REMODEL',
      'Addition': 'ADDITION',
      'RESIDENTIAL': 'RESIDENTIAL',
      'COMMERCIAL': 'COMMERCIAL',
      'INTERIOR': 'INTERIOR',
      'MIXED_USE': 'MIXED_USE',
      'TENANT_IMPROVEMENT': 'TENANT_IMPROVEMENT',
      'REMODEL': 'REMODEL',
      'ADDITION': 'ADDITION',
      'OTHER': 'OTHER',
    };

    const bcrypt = await import('bcrypt');
    const normalizedEmail = clientInfo.email.toLowerCase().trim();

    // Use a transaction to create user + project request atomically
    const result = await this.prisma.$transaction(async (tx) => {
      // 1. Check if user exists
      let clientUser = await tx.user.findUnique({
        where: { email: normalizedEmail },
      });

      let passwordSet = false;

      if (clientUser) {
        if (clientUser.role !== 'USER') {
          throw new BadRequestException(
            'An account with this email already exists as a staff user. Cannot create a client inquiry for it.',
          );
        }

        if (clientUser.password) {
          // Existing client who already has their own credentials — never
          // touch their password. Only make sure the account can actually be
          // logged into, since a staff member is vouching for the email here.
          if (!clientUser.emailVerified) {
            clientUser = await tx.user.update({
              where: { id: clientUser.id },
              data: { emailVerified: true },
            });
            this.logger.log(`User ${normalizedEmail} already had a password but was unverified, verified without password change`);
          } else {
            this.logger.log(`User ${normalizedEmail} already exists and is verified, linking inquiry without password change`);
          }
        } else {
          // Account exists but has no password to log in with — set one.
          if (!password || password.length < 6) {
            throw new BadRequestException(
              'This email has an account with no password set. A password of at least 6 characters is required to activate it.',
            );
          }
          const hashedPassword = await bcrypt.hash(password, 12);
          clientUser = await tx.user.update({
            where: { id: clientUser.id },
            data: {
              password: hashedPassword,
              emailVerified: true,
            },
          });
          passwordSet = true;
          this.logger.log(`User ${normalizedEmail} already existed without a password, activated with new password`);
        }
      } else {
        // 2. Create user account with password
        if (!password || password.length < 6) {
          throw new BadRequestException('Password must be at least 6 characters');
        }
        const hashedPassword = await bcrypt.hash(password, 12);
        clientUser = await tx.user.create({
          data: {
            email: normalizedEmail,
            name: `${clientInfo.firstName} ${clientInfo.lastName}`.trim(),
            password: hashedPassword,
            role: 'USER',
            emailVerified: true, // auto-verified since PM creates the account
          },
        });
        passwordSet = true;
        this.logger.log(`Created new user account for ${normalizedEmail}`);
      }

      // 3. Create project request
      const projectRequest = await tx.projectRequest.create({
        data: {
          clientFirstName: clientInfo.firstName,
          clientLastName: clientInfo.lastName,
          companyName: clientInfo.companyName || null,
          email: normalizedEmail,
          phone: clientInfo.phone || null,
          streetAddress: clientInfo.address || null,
          aptSuiteUnit: clientInfo.aptSuiteUnit || null,
          city: clientInfo.city || null,
          state: clientInfo.state || null,
          zipCode: clientInfo.zip || null,
          country: clientInfo.country || 'United States',
          additionalComments: clientInfo.additionalNotes || null,
          projectName: projectInfo.projectName,
          additionalNotes: projectInfo.additionalContext || projectInfo.projectDescription || null,
          projectStreetAddress: projectInfo.streetAddress || null,
          projectAptSuiteUnit: projectInfo.aptSuiteUnit || null,
          projectCity: projectInfo.city || null,
          projectState: projectInfo.state || null,
          projectZipCode: projectInfo.zip || null,
          projectCountry: projectInfo.country || 'United States',
          projectLocationSameAsClient: projectInfo.sameAsMailingAddress || false,
          serviceType: serviceTypeMap[projectInfo.serviceType || 'New Construction'] || 'NEW_CONSTRUCTION',
          serviceTypeOther: projectInfo.serviceTypeOther?.trim() || null,
          projectCategory: projectCategoryMap[projectInfo.projectType || ''] || null,
          projectCategoryOther: projectInfo.projectTypeOther?.trim() || null,
          projectSize: projectInfo.squareFootage || null,
          budgetRange: projectInfo.budgetRange || null,
          userId: clientUser.id,
          isNewInquiry: true,
          isApproved: true, // PM-created inquiries are auto-approved
          status: 'PENDING',
          assignedManagerId: staffUser.id,
        },
        include: {
          user: {
            select: { id: true, name: true, email: true, avatar: true },
          },
          promotion: { select: { code: true, name: true } },
          assignedManager: {
            select: { id: true, name: true, email: true, avatar: true },
          },
        },
      });

      return { clientUser, projectRequest, passwordSet };
    }, {
      timeout: 10000
    });

    this.logger.log(
      `New inquiry created by ${staffUser.email} for ${normalizedEmail} - Project: ${projectInfo.projectName}`,
    );

    // 4. Send welcome email
    try {
      await this.mailer.sendNewInquiryWelcomeEmail(
        result.clientUser.email,
        `${clientInfo.firstName} ${clientInfo.lastName}`,
        {
          projectName: projectInfo.projectName,
          password: result.passwordSet ? password : undefined,
        },
      );
    } catch (error) {
      this.logger.error(`Failed to send welcome email for inquiry ${result.projectRequest.id}`, error);
    }

    return {
      success: true,
      message: result.passwordSet
        ? 'New inquiry created successfully. Client account has been set up.'
        : "New inquiry created successfully and linked to the client's existing account.",
      data: result.projectRequest,
      clientEmail: result.clientUser.email,
    };
  }

  async getAllNewInquiries(user: User) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    const inquiries = await this.prisma.projectRequest.findMany({
      where: {
        isNewInquiry: true,
        deletedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      include: {
        user: {
          select: { id: true, name: true, email: true, avatar: true },
        },
        promotion: { select: { code: true, name: true } },
        assignedManager: {
          select: { id: true, name: true, email: true, avatar: true },
        },
        proposals: {
          select: {
            id: true,
            proposalNumber: true,
            status: true,
            totalAmount: true,
            createdAt: true,
          },
        },
        meetingLinks: {
          select: {
            id: true,
            title: true,
            scheduledAt: true,
            meetingUrl: true,
          },
          orderBy: { scheduledAt: 'desc' },
          take: 1,
        },
      },
    });

    return {
      success: true,
      data: inquiries,
      total: inquiries.length,
    };
  }

  async getMyNewInquiries(user: User) {
    const inquiries = await this.prisma.projectRequest.findMany({
      where: {
        userId: user.id,
        isNewInquiry: true,
        deletedAt: null,
      },
      orderBy: { createdAt: 'desc' },
      include: {
        promotion: { select: { code: true, name: true } },
        assignedManager: {
          select: { id: true, name: true, email: true, avatar: true },
        },
        proposals: {
          select: {
            id: true,
            proposalNumber: true,
            status: true,
            totalAmount: true,
            createdAt: true,
            services: {
              select: {
                id: true,
                name: true,
                amount: true,
              },
            },
          },
        },
        meetingLinks: {
          select: {
            id: true,
            title: true,
            scheduledAt: true,
            meetingUrl: true,
            sentByUser: {
              select: { name: true, role: true },
            },
          },
          orderBy: { scheduledAt: 'desc' },
        },
      },
    });

    return {
      success: true,
      data: inquiries,
      total: inquiries.length,
    };
  }

  // ========================================
  // ACCOUNT-LESS INQUIRY DECISION (Accept / Decline)
  // ========================================

  /** Cap on automatic invite resends before staff must step in. */
  private readonly MAX_CLAIM_INVITE_COUNT = 5;
  /** An ACCEPTED inquiry older than this with no signup is "stale". */
  private readonly STALE_ACCEPTED_DAYS = 4;

  /** Fresh raw token + the row fields that store its hash and lifetime. */
  private issueClaimToken() {
    const { raw, hash, expiresAt } = mintClaimToken();
    return {
      raw,
      data: {
        claimTokenHash: hash,
        claimTokenExpiresAt: expiresAt,
        claimInviteSentAt: new Date(),
      },
    };
  }

  private inquiryClientName(request: {
    clientFirstName: string;
    clientLastName: string;
  }): string {
    return `${request.clientFirstName} ${request.clientLastName}`.trim();
  }

  /**
   * Studio accepts or declines an account-less inquiry.
   *
   * ACCEPT  → issue a one-time signup-claim token and email the invite.
   * DECLINE → raise a ConsultationRefund (if a fee was paid) and email the
   *           client. The inquiry stays in the table as DECLINED, filtered
   *           out of the active pipeline.
   *
   * The AWAITING_DECISION guard is what blocks accept-after-decline and
   * decline-after-accept.
   */
  async decideInquiry(
    id: string,
    decision: 'ACCEPT' | 'DECLINE',
    staff: User,
  ) {
    if (!this.canManageRequests(staff)) {
      throw new ForbiddenException('Access denied');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
    });
    if (!request) {
      throw new NotFoundException('Inquiry not found');
    }
    if (!request.inquiryStatus) {
      throw new BadRequestException(
        'This is not an account-less inquiry — it does not use the accept/decline flow.',
      );
    }
    if (request.inquiryStatus !== 'AWAITING_DECISION') {
      throw new BadRequestException(
        `This inquiry has already been ${request.inquiryStatus.toLowerCase()}.`,
      );
    }

    const clientName = this.inquiryClientName(request);

    if (decision === 'ACCEPT') {
      const { raw, data } = this.issueClaimToken();
      const updated = await this.prisma.projectRequest.update({
        where: { id },
        data: {
          inquiryStatus: 'ACCEPTED',
          inquiryDecidedAt: new Date(),
          inquiryDecidedById: staff.id,
          claimInviteCount: 1,
          claimStaleRemindedAt: null,
          ...data,
        },
      });

      try {
        await this.mailer.sendInquiryAccepted(request.email, clientName, {
          projectName: request.projectName,
          claimToken: raw,
        });
      } catch (err) {
        this.logger.error(
          `Failed to send inquiry-accepted email for ${id}`,
          err,
        );
      }

      // Accepting the inquiry is accepting the project — under its promotion
      // too, when it came in through one.
      const promotion = await this.promotionSubmissions.decide(
        id,
        'ACCEPT',
        staff.id,
      );

      this.logger.log(`Inquiry ${id} ACCEPTED by ${staff.email}`);
      return {
        success: true,
        message: promotion?.identifier
          ? `Inquiry accepted as ${promotion.identifier}. A signup invitation has been emailed to the client.${promotion.limitReached ? ` ${promotion.promotionName} has reached its target and is now closed to new submissions.` : ''}`
          : 'Inquiry accepted. A signup invitation has been emailed to the client.',
        data: updated,
      };
    }

    // DECLINE
    let refund: { amount: number } | null = null;
    if (request.consultationPaymentId) {
      const existing = await this.prisma.consultationRefund.findUnique({
        where: { projectRequestId: id },
      });
      if (!existing) {
        const amount = await this.paymentService.getPaidConsultationAmount(
          request.consultationPaymentId,
        );
        await this.prisma.consultationRefund.create({
          data: {
            projectRequestId: id,
            clientName,
            email: request.email,
            projectName: request.projectName,
            amount,
            consultationPaymentId: request.consultationPaymentId,
            requestedById: staff.id,
          },
        });
        refund = { amount };

        // Nudge finance that a payout is waiting.
        try {
          const financeUsers = await this.prisma.user.findMany({
            where: {
              role: { in: ['FINANCE', 'SUPER_ADMIN', 'ADMIN'] },
              isActive: true,
            },
            select: { id: true },
          });
          await Promise.all(
            financeUsers.map((f) =>
              this.notificationService.createNotification({
                userId: f.id,
                type: 'CONSULTATION_REFUND_REQUEST',
                title: 'Consultation Refund Pending',
                message: `${clientName}'s inquiry "${request.projectName}" was declined. A $${Number(amount).toLocaleString('en-US')} consultation refund is awaiting processing.`,
                link: '/dashboard/consultation-refunds',
                projectRequestId: id,
              }),
            ),
          );
        } catch (err) {
          this.logger.error('Failed to notify finance of consultation refund', err);
        }
      } else {
        refund = { amount: Number(existing.amount) };
      }
    }

    await this.promotionSubmissions.decide(id, 'DECLINE', staff.id);

    const updated = await this.prisma.projectRequest.update({
      where: { id },
      data: {
        inquiryStatus: 'DECLINED',
        inquiryDecidedAt: new Date(),
        inquiryDecidedById: staff.id,
        claimTokenHash: null,
        claimTokenExpiresAt: null,
      },
    });

    try {
      await this.mailer.sendInquiryDeclined(request.email, clientName, {
        projectName: request.projectName,
        amount: refund?.amount,
      });
    } catch (err) {
      this.logger.error(`Failed to send inquiry-declined email for ${id}`, err);
    }

    this.logger.log(
      `Inquiry ${id} DECLINED by ${staff.email}${refund ? ` (refund $${refund.amount})` : ''}`,
    );
    return {
      success: true,
      message: refund
        ? `Inquiry declined. The client has been emailed and a $${Number(refund.amount).toLocaleString('en-US')} consultation refund is now pending.`
        : 'Inquiry declined. The client has been emailed.',
      data: updated,
    };
  }

  /**
   * Accept or decline a promotional submission from the project's Promotion
   * card. Account-less inquiries still awaiting a decision go through the
   * inquiry Accept/Decline, which decides the promotion with it — so there is
   * one decision, not two that could disagree.
   */
  async decidePromotion(
    id: string,
    decision: 'ACCEPT' | 'DECLINE',
    staff: User,
  ) {
    if (!this.canManageRequests(staff)) {
      throw new ForbiddenException('Access denied');
    }
    if (decision !== 'ACCEPT' && decision !== 'DECLINE') {
      throw new BadRequestException('decision must be ACCEPT or DECLINE');
    }
    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
      select: { inquiryStatus: true, promotionStatus: true },
    });
    if (!request) throw new NotFoundException('Project not found');
    if (!request.promotionStatus) {
      throw new BadRequestException('This project was not submitted under a promotion.');
    }
    if (request.inquiryStatus === 'AWAITING_DECISION') {
      return this.decideInquiry(id, decision, staff);
    }

    const result = await this.promotionSubmissions.decide(id, decision, staff.id);
    if (!result) {
      throw new BadRequestException('This promotional submission has already been decided.');
    }
    if (decision === 'ACCEPT') {
      // Same effect as accepting from the notification: the request moves on.
      await this.prisma.projectRequest.update({
        where: { id },
        data: { isApproved: true },
      });
    }
    return {
      success: true,
      message:
        result.decision === 'ACCEPTED'
          ? `Accepted as ${result.identifier}.${result.limitReached ? ` ${result.promotionName} has reached its target and is now closed to new submissions.` : ''}`
          : 'Declined. The submission stays on the promotion record.',
      data: result,
    };
  }

  /** The promotion panel on a project: offer, decision, number and agreed terms. */
  async getPromotionForProject(id: string, user: User) {
    if (!(await this.isAssignedToProject(id, user)) && !this.isReadOnlyStaff(user)) {
      throw new ForbiddenException('Access denied to this project');
    }
    return this.promotionSubmissions.forProject(id);
  }

  /**
   * Re-send the signup invite for an ACCEPTED inquiry that hasn't been claimed
   * yet — a fresh token each time so old links stop working.
   */
  async resendClaimInvite(id: string, staff: User) {
    if (!this.canManageRequests(staff)) {
      throw new ForbiddenException('Access denied');
    }

    const request = await this.prisma.projectRequest.findUnique({
      where: { id, deletedAt: null },
    });
    if (!request) {
      throw new NotFoundException('Inquiry not found');
    }
    if (request.inquiryStatus !== 'ACCEPTED') {
      throw new BadRequestException(
        request.inquiryStatus === 'CONVERTED'
          ? 'This client has already signed up.'
          : 'Only accepted inquiries have a signup invite to resend.',
      );
    }

    const { raw, data } = this.issueClaimToken();
    await this.prisma.projectRequest.update({
      where: { id },
      data: {
        ...data,
        claimInviteCount: { increment: 1 },
        claimStaleRemindedAt: null,
      },
    });

    await this.mailer.sendInquiryAccepted(
      request.email,
      this.inquiryClientName(request),
      { projectName: request.projectName, claimToken: raw },
    );

    this.logger.log(`Resent signup invite for inquiry ${id} by ${staff.email}`);
    return { success: true, message: 'Signup invitation re-sent to the client.' };
  }

  /**
   * Daily sweep: an ACCEPTED inquiry the client never claimed. Auto-resend the
   * invite up to the cap, then flag finance once so an abandoned-but-paid
   * inquiry can be refunded.
   */
  @Cron(CronExpression.EVERY_DAY_AT_10AM)
  async remindStaleAcceptedInquiries() {
    const cutoff = new Date(
      Date.now() - this.STALE_ACCEPTED_DAYS * 24 * 60 * 60 * 1000,
    );

    const stale = await this.prisma.projectRequest.findMany({
      where: {
        inquiryStatus: 'ACCEPTED',
        deletedAt: null,
        inquiryDecidedAt: { lte: cutoff },
      },
    });
    if (stale.length === 0) return { processed: 0 };

    const financeAndAdmins = await this.prisma.user.findMany({
      where: {
        role: { in: ['SUPER_ADMIN', 'ADMIN', 'FINANCE'] },
        isActive: true,
      },
      select: { id: true },
    });

    let resent = 0;
    let flagged = 0;
    const weekAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);

    for (const request of stale) {
      const clientName = this.inquiryClientName(request);

      // Auto-resend while under the cap and the last invite is > 2 days old.
      const lastSent = request.claimInviteSentAt ?? request.inquiryDecidedAt;
      const staleInvite =
        !lastSent ||
        lastSent.getTime() < Date.now() - 2 * 24 * 60 * 60 * 1000;

      if (
        request.claimInviteCount < this.MAX_CLAIM_INVITE_COUNT &&
        staleInvite
      ) {
        try {
          const { raw, data } = this.issueClaimToken();
          await this.prisma.projectRequest.update({
            where: { id: request.id },
            data: { ...data, claimInviteCount: { increment: 1 } },
          });
          await this.mailer.sendInquiryAccepted(request.email, clientName, {
            projectName: request.projectName,
            claimToken: raw,
          });
          resent++;
        } catch (err) {
          this.logger.error(
            `Stale-inquiry auto-resend failed for ${request.id}`,
            err,
          );
        }
        continue;
      }

      // Cap reached — flag finance at most once a week.
      if (
        !request.claimStaleRemindedAt ||
        request.claimStaleRemindedAt < weekAgo
      ) {
        await this.prisma.projectRequest.update({
          where: { id: request.id },
          data: { claimStaleRemindedAt: new Date() },
        });
        await Promise.all(
          financeAndAdmins.map((u) =>
            this.notificationService.createNotification({
              userId: u.id,
              type: 'INQUIRY_ACCEPTED_UNCLAIMED',
              title: 'Accepted inquiry never claimed',
              message: `${clientName} was accepted ${this.STALE_ACCEPTED_DAYS}+ days ago for "${request.projectName}" but never signed up. Consider refunding the consultation fee.`,
              link: `/dashboard?project=${request.id}`,
              projectRequestId: request.id,
            }),
          ),
        );
        flagged++;
      }
    }

    this.logger.log(
      `[Stale inquiries] ${stale.length} checked — ${resent} re-invited, ${flagged} flagged`,
    );
    return { processed: stale.length, resent, flagged };
  }

  async requestMeeting(
    projectRequestId: string,
    dto: {
      scheduledAt: string;
      endsAt?: string;
      notes?: string;
      stageId?: string;
      meetingType?: MeetingType;
    },
    user: User,
  ) {
    // 1. Find the project request and verify ownership
    const projectRequest = await this.prisma.projectRequest.findFirst({
      where: { id: projectRequestId, userId: user.id, deletedAt: null },
    });

    if (!projectRequest) {
      throw new NotFoundException('Project request not found or not owned by you');
    }

    if (!projectRequest.consultationPaymentId) {
      throw new ForbiddenException(
        'Please pay the consultation fee before requesting a meeting.',
      );
    }

    // ── PHASE PROGRESS MEETINGS — TEMPORARILY DISABLED (2026-08-31) ──────────
    // Every client meeting request is treated as an Initial Consultation for
    // now. To bring phase meetings back: uncomment this block, re-add
    //   let stage: { id: string; name: string; status: string } | null = null;
    // above it, and restore the `stage`-dependent `stageId` / `title` /
    // `meetingType` in the meetingLink.create below.
    /*
    let stage: { id: string; name: string; status: string } | null = null;
    // 1b. A phase progress meeting has extra preconditions: the phase must be
    // finished, and on an installment plan the client must have paid for it.
    if (dto.stageId) {
      stage = await this.prisma.projectStage.findFirst({
        where: { id: dto.stageId, projectRequestId },
        select: { id: true, name: true, status: true },
      });

      if (!stage) {
        throw new NotFoundException('Phase not found for this project');
      }

      if (stage.status !== 'COMPLETED') {
        throw new BadRequestException(
          'This phase is not complete yet, so a progress meeting cannot be booked.',
        );
      }

      const acceptedProposal = await this.prisma.proposal.findFirst({
        where: {
          projectRequestId,
          status: ProposalStatus.ACCEPTED,
        },
        select: { id: true, paymentMethod: true, paymentType: true },
      });

      if (!acceptedProposal) {
        throw new BadRequestException(
          'Phase meetings become available once your contract is approved.',
        );
      }

      const isLumpSum =
        acceptedProposal.paymentMethod === 'lumpSum' ||
        acceptedProposal.paymentMethod === 'LUMP_SUM' ||
        acceptedProposal.paymentType === 'LUMP_SUM';

      // Both plans are gated, just on different payments: a lump sum project
      // needs the single project fee settled, a by-phase project needs this
      // phase settled. Lump sum used to skip the check entirely.
      const paidForStage = await this.prisma.payment.findFirst({
        where: isLumpSum
          ? {
              projectRequestId,
              paymentType: 'LUMP_SUM',
              paymentStatus: 'COMPLETED',
            }
          : {
              projectRequestId,
              stageId: dto.stageId,
              paymentType: 'INSTALLMENT',
              paymentStatus: 'COMPLETED',
            },
        select: { id: true },
      });

      if (!paidForStage) {
        throw new BadRequestException(
          isLumpSum
            ? 'Please complete the project payment before booking a phase meeting.'
            : 'Please complete the payment for this phase before booking its meeting.',
        );
      }
    }
    */

    // 1c. Quantise to the 30-minute grid and reject a slot the assigned
    // manager already has taken (or has blocked off).
    const { start, end } = this.normalizeMeetingWindow(
      dto.scheduledAt,
      dto.endsAt,
    );
    await this.assertWithinOfficeHours(start, end);
    const scheduleOwnerId = await this.resolveScheduleOwnerId(projectRequestId);
    await this.assertSlotAvailable(scheduleOwnerId, start, end);

    // 2. Find managers to notify
    const managers = await this.prisma.user.findMany({
      where: {
        role: { in: ['SUPER_ADMIN', 'ADMIN', 'PROJECT_MANAGER'] },
        isActive: true,
      },
      select: { id: true, email: true, name: true },
    });

    // 2b. Only the first meeting on a project is the initial consultation —
    // the one the consultation fee covers. Everything after it is a follow-up
    // the client may request freely, at no further charge.
    //
    // The type is derived from what the project already has rather than taken
    // from the request body: a client could otherwise label any meeting
    // however they liked, and every request was previously filed as an
    // "Initial Consultation" regardless. A declined consultation doesn't count
    // — that meeting never happened, so the next request is still the first.
    const priorConsultation = await this.prisma.meetingLink.findFirst({
      where: {
        projectRequestId,
        meetingType: 'INITIAL_CONSULTATION',
        status: { not: 'DECLINED' },
      },
      select: { id: true },
    });
    const isFollowUp = !!priorConsultation;

    // 3. Create a MeetingLink as a client request, awaiting PM response
    await this.prisma.meetingLink.create({
      data: {
        projectRequestId: projectRequestId,
        sentByUserId: user.id,
        sentToUserId: user.id, // placeholder - the client themselves
        // PHASE PROGRESS MEETINGS DISABLED (2026-08-31) — was: stageId: dto.stageId || null
        stageId: null,
        meetingUrl: null,
        status: 'PENDING_CLIENT_REQUEST',
        title: isFollowUp
          ? 'Follow-up Meeting Requested by Client'
          : 'Initial Consultation Requested by Client',
        scheduledAt: start,
        endsAt: end,
        notes: dto.notes || 'No additional notes provided.',
        meetingType: isFollowUp ? 'GENERAL' : 'INITIAL_CONSULTATION',
      },
    });

    // 4. Create notifications for all managers
    const clientName = `${projectRequest.clientFirstName} ${projectRequest.clientLastName}`.trim();
    const notificationData = managers.map((manager) => ({
      userId: manager.id,
      type: 'MEETING_REQUEST',
      title: 'New Meeting Request',
      message: `${clientName} has requested a meeting for project "${projectRequest.projectName}" on ${studioDate(start)}`,
      // Opens the project on the Meeting Request tab.
      link: staffProjectLink(projectRequestId, 'meeting'),
      projectRequestId,
    }));

    await this.prisma.notification.createMany({
      data: notificationData,
    });

    // 5. Send email to managers, and to the studio mailbox itself.
    //
    // The shared mailbox was only ever the *sender* of these — it appeared in
    // the From line and never in the To, so nothing landed in the inbox anyone
    // actually watches. Taken from the mailbox config rather than written out,
    // so it follows STUDIO/PROJECT_MAIL_FROM instead of drifting from it.
    const studioMailbox = this.mailer.mailboxAddress('project');

    // The manager actually assigned to this project, named explicitly rather
    // than left to the role sweep above. That query asks for every active
    // SUPER_ADMIN / ADMIN / PROJECT_MANAGER and never looks at
    // `assignedManagerId` — so the one person responsible for the project only
    // received the mail if their role happened to be on that list, and was
    // silently missed otherwise. They are the recipient who most needs it.
    const assignedManager = projectRequest.assignedManagerId
      ? await this.prisma.user.findUnique({
          where: { id: projectRequest.assignedManagerId },
          select: { email: true, name: true },
        })
      : null;

    // Deduplicated by address: the assigned manager is usually in the role
    // sweep as well, and nobody should get two copies of the same request.
    const recipients: { email: string; name: string | null }[] = [];
    const seen = new Set<string>();
    for (const candidate of [
      ...(assignedManager ? [assignedManager] : []),
      { email: studioMailbox, name: 'Studio' },
      ...managers.map((m) => ({ email: m.email, name: m.name })),
    ]) {
      const key = candidate.email?.toLowerCase();
      if (!key || seen.has(key)) continue;
      seen.add(key);
      recipients.push(candidate);
    }

    for (const manager of recipients) {
      try {
        await this.mailer.sendMail({
          to: manager.email,
          subject: `Meeting Request: ${projectRequest.projectName}`,
          html: `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto;">
            <h2 style="color: #2563eb;">📅 New Meeting Request</h2>
            <p>Hello ${manager.name || 'Team'},</p>
            <p><strong>${clientName}</strong> has requested a meeting for the following project:</p>
            
            <div style="background: #f3f4f6; padding: 20px; border-radius: 8px; margin: 20px 0;">
              <p><strong>Project:</strong> ${projectRequest.projectName}</p>
              <p><strong>Requested Date:</strong> ${studioDateTime(start)}</p>
              ${dto.notes ? `<p><strong>Notes:</strong> ${dto.notes}</p>` : ''}
              <p><strong>Client Email:</strong> ${projectRequest.email}</p>
            </div>
            
            <p>Please go to the project details to schedule and send a meeting link.</p>
            
            <div style="margin-top: 30px; text-align: center;">
              <a href="http://localhost:5173/dashboard?project=${projectRequestId}" style="background-color: #2563eb; color: white; padding: 12px 24px; text-decoration: none; border-radius: 6px; font-weight: bold;">View Project Details</a>
            </div>
            
            <p style="margin-top: 40px; color: #6b7280; font-size: 12px; border-top: 1px solid #e5e7eb; padding-top: 20px;">Best regards,<br>Architecture Simple Platform</p>
          </div>
          `,
          text: `Meeting request from ${clientName} for ${projectRequest.projectName}`,
        });
      } catch (error) {
        this.logger.error(
          `Failed to send meeting request email to ${manager.email}`,
          error,
        );
      }
    }

    this.logger.log(
      `Meeting requested by ${user.email} for project ${projectRequestId}`,
    );

    return {
      success: true,
      message: 'Meeting request sent successfully. The project manager will be in touch.',
    };
  }

  /**
   * Every meeting across all projects, for the Master Schedule calendar.
   * Super Admin / Admin see everything and may filter to one manager; a PM only
   * ever sees the projects assigned to them.
   */
  async getMasterSchedule(
    user: User,
    opts: { managerId?: string; from?: string; to?: string },
  ) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    const isPrivileged =
      user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN;

    // A PM is locked to their own schedule regardless of what they ask for.
    const managerFilter = isPrivileged ? opts.managerId : user.id;

    const where: Prisma.MeetingLinkWhereInput = {
      ...(opts.from || opts.to
        ? {
            scheduledAt: {
              ...(opts.from ? { gte: new Date(opts.from) } : {}),
              ...(opts.to ? { lte: new Date(opts.to) } : {}),
            },
          }
        : {}),
      ...(managerFilter
        ? { projectRequest: { assignedManagerId: managerFilter } }
        : {}),
    };

    const meetings = await this.prisma.meetingLink.findMany({
      where,
      orderBy: { scheduledAt: 'asc' },
      select: {
        id: true,
        title: true,
        scheduledAt: true,
        endsAt: true,
        notes: true,
        status: true,
        meetingType: true,
        meetingUrl: true,
        stageId: true,
        projectRequest: {
          select: {
            id: true,
            projectName: true,
            clientFirstName: true,
            clientLastName: true,
            assignedManagerId: true,
            assignedManager: { select: { id: true, name: true, email: true } },
          },
        },
      },
    });

    return {
      success: true,
      message: 'Master schedule retrieved',
      data: meetings.map((m) => ({
        id: m.id,
        title: m.title,
        scheduledAt: m.scheduledAt,
        endsAt: this.meetingEnd(m),
        notes: m.notes,
        status: m.status,
        meetingType: m.meetingType,
        meetingUrl: m.meetingUrl,
        stageId: m.stageId,
        projectRequestId: m.projectRequest?.id ?? null,
        projectName: m.projectRequest?.projectName ?? 'Unassigned project',
        clientName: [
          m.projectRequest?.clientFirstName,
          m.projectRequest?.clientLastName,
        ]
          .filter(Boolean)
          .join(' '),
        managerId: m.projectRequest?.assignedManagerId ?? null,
        managerName: m.projectRequest?.assignedManager?.name ?? null,
      })),
    };
  }

  // ──────────────────────────────────────────────────────────────────────
  // Scheduling / availability
  //
  // Every meeting occupies a range on exactly one staff calendar — the
  // project's assigned manager (falling back to whoever booked it when the
  // project is unassigned). Ranges are quantised to 30-minute slots so both
  // sides of the booking flow speak the same units, and a slot is unavailable
  // if it collides with another meeting or with time the manager has blocked
  // off.
  // ──────────────────────────────────────────────────────────────────────

  /** Booking granularity, in minutes. Both calendars render this grid. */
  static readonly SLOT_MINUTES = 30;

  private get slotMs() {
    return ProjectRequestService.SLOT_MINUTES * 60 * 1000;
  }

  /** A meeting with no stored end covers a single slot. */
  private meetingEnd(meeting: { scheduledAt: Date; endsAt: Date | null }): Date {
    return meeting.endsAt ?? new Date(meeting.scheduledAt.getTime() + this.slotMs);
  }

  /**
   * Whose calendar a project's meetings land on. The assigned manager owns the
   * project; before assignment the booking staff member does.
   */
  private async resolveScheduleOwnerId(
    projectRequestId: string,
    fallbackUserId?: string,
  ): Promise<string | null> {
    const request = await this.prisma.projectRequest.findUnique({
      where: { id: projectRequestId },
      select: { assignedManagerId: true },
    });
    return request?.assignedManagerId ?? fallbackUserId ?? null;
  }

  /**
   * Validate and normalise a requested window. Callers pass ISO strings from
   * the UI; what comes back is a clean [start, end) on the 30-minute grid.
   */
  private normalizeMeetingWindow(
    scheduledAt: string | Date,
    endsAt?: string | Date | null,
  ): { start: Date; end: Date } {
    const start = new Date(scheduledAt);
    if (Number.isNaN(start.getTime())) {
      throw new BadRequestException('Invalid meeting start time.');
    }

    const end = endsAt
      ? new Date(endsAt)
      : new Date(start.getTime() + this.slotMs);
    if (Number.isNaN(end.getTime())) {
      throw new BadRequestException('Invalid meeting end time.');
    }

    if (end.getTime() <= start.getTime()) {
      throw new BadRequestException('The meeting must end after it starts.');
    }

    const onGrid = (d: Date) =>
      d.getTime() % this.slotMs === 0 ||
      // Timezone offsets are always whole- or half-hours, so testing the
      // local minute/second components is the reliable check.
      (d.getSeconds() === 0 &&
        d.getMilliseconds() === 0 &&
        d.getMinutes() % ProjectRequestService.SLOT_MINUTES === 0);

    if (!onGrid(start) || !onGrid(end)) {
      throw new BadRequestException(
        `Meetings are booked in ${ProjectRequestService.SLOT_MINUTES}-minute slots. Pick times on the hour or half hour.`,
      );
    }

    const durationMs = end.getTime() - start.getTime();
    if (durationMs > 8 * 60 * 60 * 1000) {
      throw new BadRequestException('A meeting cannot run longer than 8 hours.');
    }

    return { start, end };
  }

  /**
   * Everything occupying a manager's calendar between two instants: confirmed
   * and still-pending meetings, plus their blocked-off time.
   */
  private async loadBusyRanges(
    ownerId: string,
    from: Date,
    to: Date,
    excludeMeetingId?: string,
  ) {
    const [meetings, blocks] = await Promise.all([
      this.prisma.meetingLink.findMany({
        where: {
          // Declined proposals free their slot back up.
          status: { not: MeetingStatus.DECLINED },
          ...(excludeMeetingId ? { id: { not: excludeMeetingId } } : {}),
          // Widened lower bound so a long meeting starting before `from` is
          // still considered — `endsAt` is nullable and can't be filtered on.
          scheduledAt: {
            gte: new Date(from.getTime() - 8 * 60 * 60 * 1000),
            lt: to,
          },
          OR: [
            { projectRequest: { assignedManagerId: ownerId } },
            {
              AND: [
                { projectRequest: { assignedManagerId: null } },
                { sentByUserId: ownerId },
              ],
            },
          ],
        },
        select: {
          id: true,
          title: true,
          scheduledAt: true,
          endsAt: true,
          status: true,
          projectRequestId: true,
          projectRequest: { select: { projectName: true } },
        },
      }),
      this.prisma.scheduleBlock.findMany({
        where: {
          userId: ownerId,
          startAt: { lt: to },
          endAt: { gt: from },
        },
        select: {
          id: true,
          title: true,
          notes: true,
          startAt: true,
          endAt: true,
          allDay: true,
        },
      }),
    ]);

    const meetingRanges = meetings
      .map((m) => ({
        kind: 'MEETING' as const,
        id: m.id,
        title: m.title,
        projectName: m.projectRequest?.projectName ?? null,
        projectRequestId: m.projectRequestId,
        status: m.status,
        // Only a confirmed meeting actually reserves the calendar. A proposal
        // still awaiting a reply is shown as tentative but must not stop anyone
        // booking — otherwise an unanswered request holds a slot hostage
        // forever, and two clients could never compete for the same time.
        blocking: m.status === MeetingStatus.ACCEPTED,
        start: m.scheduledAt,
        end: this.meetingEnd(m),
      }))
      // Drop the ones the widened lower bound pulled in that don't actually
      // reach into the window.
      .filter((r) => r.end > from && r.start < to);

    const blockRanges = blocks.map((b) => ({
      kind: 'BLOCK' as const,
      id: b.id,
      title: b.title,
      notes: b.notes,
      allDay: b.allDay,
      start: b.startAt,
      end: b.endAt,
    }));

    return { meetingRanges, blockRanges };
  }

  /**
   * Clients may only book inside the firm's office hours, set by a super admin
   * in Site Settings. Staff booking on a client's behalf are not restricted —
   * they are the ones who decide when the studio makes an exception.
   */
  private async assertWithinOfficeHours(start: Date, end: Date) {
    const hours = await this.siteSettings.getOfficeHours();
    const openMinutes = parseTimeToMinutes(hours.start);
    const closeMinutes = parseTimeToMinutes(hours.end);

    // A malformed setting must not block every booking.
    if (openMinutes === null || closeMinutes === null) return;

    // Read the clock in the studio's zone, not the server's. `start` is an
    // absolute instant; `getHours()` renders it wherever the process happens to
    // run, so a client booking 3:30 PM Pacific arrived as 22:30 on a UTC host
    // (past closing) or 04:30 the next day on an Asia/Dhaka one (wrong day).
    // Both were rejected despite being inside the advertised window.
    const startMinutes = zonedMinutes(start, STUDIO_TIME_ZONE);
    const endMinutes = zonedMinutes(end, STUDIO_TIME_ZONE);
    // An end of exactly midnight is the close of the same day, not the next.
    const normalizedEnd = endMinutes === 0 ? 24 * 60 : endMinutes;

    const sameDay =
      zonedDateKey(start, STUDIO_TIME_ZONE) ===
      zonedDateKey(end, STUDIO_TIME_ZONE);

    // The studio's weekday, not the client's — a Saturday morning in Dhaka is
    // still Friday in California, and it is the studio's week that is open or
    // closed. An empty list would mean nothing is ever bookable, so it is
    // treated as unset rather than as a firm-wide shutdown.
    const openDays = hours.days?.length ? hours.days : null;
    const weekday = zonedWeekday(start, STUDIO_TIME_ZONE);

    if (openDays && !openDays.includes(weekday)) {
      const openNames = openDays.map((d) => WEEKDAY_NAMES[d]).join(', ');
      throw new BadRequestException(
        `The office is closed on ${WEEKDAY_NAMES[weekday]}. Meetings can be booked on: ${openNames}.`,
      );
    }

    if (
      !sameDay ||
      startMinutes < openMinutes ||
      normalizedEnd > closeMinutes
    ) {
      throw new BadRequestException(
        `Meetings can only be booked between ${hours.start} and ${hours.end}.`,
      );
    }
  }

  /**
   * Refuse a booking that collides with anything already on the manager's
   * calendar. Called from both directions — PM-proposed and client-requested.
   */
  private async assertSlotAvailable(
    ownerId: string | null,
    start: Date,
    end: Date,
    excludeMeetingId?: string,
  ) {
    // With nobody assigned there's no calendar to protect yet.
    if (!ownerId) return;

    const { meetingRanges, blockRanges } = await this.loadBusyRanges(
      ownerId,
      start,
      end,
      excludeMeetingId,
    );

    const clash = (r: { start: Date; end: Date }) =>
      r.start < end && r.end > start;

    const blocked = blockRanges.find(clash);
    if (blocked) {
      throw new BadRequestException(
        `The project manager is unavailable then (${blocked.title}). Please pick another time.`,
      );
    }

    const taken = meetingRanges.filter((r) => r.blocking).find(clash);
    if (taken) {
      throw new BadRequestException(
        'That time slot is already booked. Please choose a different slot.',
      );
    }
  }

  /**
   * Slot availability for a calendar, for both panels. A client passes their
   * `projectRequestId` and gets their assigned manager's calendar without any
   * detail about who else booked it; staff may query a manager directly.
   */
  async getAvailability(
    user: User,
    opts: {
      projectRequestId?: string;
      managerId?: string;
      from: string;
      to: string;
      /** Ignore this meeting — used when re-timing or linking an existing one. */
      excludeMeetingId?: string;
    },
  ) {
    const from = new Date(opts.from);
    const to = new Date(opts.to);
    if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) {
      throw new BadRequestException('Invalid date range.');
    }

    const isStaff = this.canManageRequests(user);
    let ownerId: string | null = null;

    if (opts.projectRequestId) {
      const request = await this.prisma.projectRequest.findFirst({
        where: { id: opts.projectRequestId, deletedAt: null },
        select: { id: true, userId: true, assignedManagerId: true },
      });

      if (!request) {
        throw new NotFoundException('Project request not found');
      }

      // Clients may only inspect their own project's calendar.
      if (!isStaff && request.userId !== user.id) {
        throw new ForbiddenException('Access denied');
      }

      ownerId = request.assignedManagerId;
    } else if (opts.managerId) {
      if (!isStaff) throw new ForbiddenException('Access denied');
      // A PM is pinned to their own calendar.
      const isPrivileged =
        user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN;
      ownerId = isPrivileged ? opts.managerId : user.id;
    } else if (isStaff) {
      ownerId = user.id;
    } else {
      throw new BadRequestException('A project is required to check availability.');
    }

    if (!ownerId) {
      // No manager assigned yet — nothing is booked, so everything is open.
      return {
        success: true,
        message: 'Availability retrieved',
        data: {
          managerId: null,
          slotMinutes: ProjectRequestService.SLOT_MINUTES,
          busy: [],
        },
      };
    }

    const { meetingRanges, blockRanges } = await this.loadBusyRanges(
      ownerId,
      from,
      to,
      opts.excludeMeetingId,
    );

    // Clients see only that a slot is taken, never whose meeting it is.
    // `blocking` separates a confirmed booking (unselectable) from a proposal
    // still awaiting a reply (shown as tentative, but still selectable).
    const busy = [
      ...meetingRanges.map((m) => ({
        type: 'MEETING' as const,
        start: m.start,
        end: m.end,
        blocking: m.blocking,
        label: isStaff
          ? m.title
          : m.blocking
            ? 'Booked'
            : 'Awaiting confirmation',
        projectName: isStaff ? m.projectName : null,
        status: m.status,
      })),
      ...blockRanges.map((b) => ({
        type: 'BLOCK' as const,
        start: b.start,
        end: b.end,
        blocking: true,
        label: isStaff ? b.title : 'Unavailable',
        projectName: null,
        status: null,
      })),
    ].sort((a, b) => a.start.getTime() - b.start.getTime());

    return {
      success: true,
      message: 'Availability retrieved',
      data: {
        managerId: ownerId,
        slotMinutes: ProjectRequestService.SLOT_MINUTES,
        busy,
      },
    };
  }

  /** Time-off entries on a calendar, for the Master Schedule. */
  async listScheduleBlocks(
    user: User,
    opts: { managerId?: string; from?: string; to?: string },
  ) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    const isPrivileged =
      user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN;
    // A PM only ever sees their own time off.
    const userFilter = isPrivileged ? opts.managerId : user.id;

    const blocks = await this.prisma.scheduleBlock.findMany({
      where: {
        ...(userFilter ? { userId: userFilter } : {}),
        ...(opts.to ? { startAt: { lt: new Date(opts.to) } } : {}),
        ...(opts.from ? { endAt: { gt: new Date(opts.from) } } : {}),
      },
      orderBy: { startAt: 'asc' },
      include: {
        user: { select: { id: true, name: true, email: true } },
      },
    });

    return {
      success: true,
      message: 'Schedule blocks retrieved',
      data: blocks,
    };
  }

  /**
   * Block off time. A PM blocks their own calendar; SUPER_ADMIN/ADMIN may block
   * anyone's. Existing meetings inside the range are left alone — they were
   * already agreed with a client, so they're reported back for follow-up
   * rather than silently cancelled.
   */
  async createScheduleBlock(
    dto: {
      userId?: string;
      title: string;
      notes?: string;
      startAt: string;
      endAt: string;
      allDay?: boolean;
    },
    user: User,
  ) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    const isPrivileged =
      user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN;
    const targetUserId = isPrivileged ? (dto.userId ?? user.id) : user.id;

    if (!isPrivileged && dto.userId && dto.userId !== user.id) {
      throw new ForbiddenException("You can only block your own calendar.");
    }

    const startAt = new Date(dto.startAt);
    const endAt = new Date(dto.endAt);

    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
      throw new BadRequestException('Invalid date range.');
    }

    if (dto.allDay) {
      startAt.setHours(0, 0, 0, 0);
      endAt.setHours(23, 59, 59, 999);
    }

    if (endAt.getTime() <= startAt.getTime()) {
      throw new BadRequestException('The block must end after it starts.');
    }

    const block = await this.prisma.scheduleBlock.create({
      data: {
        userId: targetUserId,
        title: dto.title.trim(),
        notes: dto.notes?.trim() || null,
        startAt,
        endAt,
        allDay: dto.allDay ?? false,
        createdById: user.id,
      },
      include: { user: { select: { id: true, name: true, email: true } } },
    });

    const { meetingRanges } = await this.loadBusyRanges(
      targetUserId,
      startAt,
      endAt,
    );
    const affected = meetingRanges.filter(
      (m) => m.start < endAt && m.end > startAt,
    );

    this.logger.log(
      `Schedule block ${block.id} created for ${targetUserId} by ${user.email}`,
    );

    return {
      success: true,
      message: affected.length
        ? `Time blocked. ${affected.length} meeting(s) already booked in this range were left in place.`
        : 'Time blocked off successfully.',
      data: block,
      conflicts: affected.map((m) => ({
        id: m.id,
        title: m.title,
        projectName: m.projectName,
        scheduledAt: m.start,
        endsAt: m.end,
      })),
    };
  }

  /**
   * Edit an existing block — narrow an all-day block to specific hours, or move
   * it to another date. Only the fields sent are touched; `allDay` re-snaps the
   * range to midnight-to-midnight, and clearing it keeps the times as given.
   */
  async updateScheduleBlock(
    id: string,
    dto: {
      title?: string;
      notes?: string;
      startAt?: string;
      endAt?: string;
      allDay?: boolean;
    },
    user: User,
  ) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    const block = await this.prisma.scheduleBlock.findUnique({ where: { id } });

    if (!block) {
      throw new NotFoundException('Schedule block not found');
    }

    const isPrivileged =
      user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN;
    if (!isPrivileged && block.userId !== user.id) {
      throw new ForbiddenException('You can only edit your own time off.');
    }

    const startAt = dto.startAt ? new Date(dto.startAt) : block.startAt;
    const endAt = dto.endAt ? new Date(dto.endAt) : block.endAt;

    if (Number.isNaN(startAt.getTime()) || Number.isNaN(endAt.getTime())) {
      throw new BadRequestException('Invalid date range.');
    }

    const allDay = dto.allDay ?? block.allDay;
    if (allDay) {
      startAt.setHours(0, 0, 0, 0);
      endAt.setHours(23, 59, 59, 999);
    }

    if (endAt.getTime() <= startAt.getTime()) {
      throw new BadRequestException('The block must end after it starts.');
    }

    const updated = await this.prisma.scheduleBlock.update({
      where: { id },
      data: {
        title: dto.title?.trim() || undefined,
        notes: dto.notes === undefined ? undefined : dto.notes.trim() || null,
        startAt,
        endAt,
        allDay,
      },
    });

    return { success: true, message: 'Time off updated.', data: updated };
  }

  async deleteScheduleBlock(id: string, user: User) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Access denied');
    }

    const block = await this.prisma.scheduleBlock.findUnique({
      where: { id },
      select: { id: true, userId: true },
    });

    if (!block) {
      throw new NotFoundException('Schedule block not found');
    }

    const isPrivileged =
      user.role === UserRole.SUPER_ADMIN || user.role === UserRole.ADMIN;
    if (!isPrivileged && block.userId !== user.id) {
      throw new ForbiddenException("You can only remove your own time off.");
    }

    await this.prisma.scheduleBlock.delete({ where: { id } });

    return { success: true, message: 'Time off removed.' };
  }

  // ── PHASE PROGRESS MEETINGS — TEMPORARILY DISABLED (2026-08-31) ────────────
  // Only Initial Consultation and Project Kick-off meetings are in use. The
  // per-phase bypass / requirement toggles below are unreachable while their
  // controller routes are commented out; kept here for a clean re-enable.
  /*
  //
  // Client opts out of (or back into) the progress meeting for a phase.
  // This never affects what they owe — an installment is still due.
  //
  async setPhaseMeetingBypass(stageId: string, bypassed: boolean, user: User) {
    const stage = await this.prisma.projectStage.findUnique({
      where: { id: stageId },
      select: {
        id: true,
        projectRequestId: true,
        projectRequest: { select: { userId: true } },
      },
    });

    if (!stage) {
      throw new NotFoundException('Phase not found');
    }

    const isOwner = stage.projectRequest?.userId === user.id;
    if (!isOwner && !this.canManageRequests(user)) {
      throw new ForbiddenException('You cannot change this phase');
    }

    await this.prisma.projectStage.update({
      where: { id: stageId },
      data: { clientBypassedMeeting: bypassed },
    });

    return {
      success: true,
      message: bypassed
        ? 'Meeting skipped for this phase.'
        : 'Meeting re-enabled for this phase.',
    };
  }

  //
  // PM includes or excludes the progress meeting requirement for a phase.
  //
  async setPhaseMeetingRequired(
    stageId: string,
    meetingRequired: boolean,
    user: User,
  ) {
    if (!this.canManageRequests(user)) {
      throw new ForbiddenException('Only staff can change meeting requirements');
    }

    const stage = await this.prisma.projectStage.findUnique({
      where: { id: stageId },
      select: { id: true },
    });

    if (!stage) {
      throw new NotFoundException('Phase not found');
    }

    await this.prisma.projectStage.update({
      where: { id: stageId },
      data: { meetingRequired },
    });

    return {
      success: true,
      message: meetingRequired
        ? 'Progress meeting is now required for this phase.'
        : 'Progress meeting is no longer required for this phase.',
    };
  }
  */

  /**
   * Lets a client pay the consultation fee for a project that was created
   * on their behalf by a PM/Admin (createNewInquiry), after the fact —
   * required before they can request a meeting (see requestMeeting above).
   */
  async attachConsultationPayment(
    projectRequestId: string,
    paymentIntentId: string,
    user: User,
  ) {
    const projectRequest = await this.prisma.projectRequest.findFirst({
      where: { id: projectRequestId, userId: user.id, deletedAt: null },
    });

    if (!projectRequest) {
      throw new NotFoundException('Project request not found or not owned by you');
    }

    if (projectRequest.consultationPaymentId) {
      return {
        success: true,
        message: 'Consultation fee already paid.',
        data: projectRequest,
      };
    }

    // PROCESSING for a bank payment still clearing: the inquiry goes ahead,
    // and the webhook marks the fee PAID (or FAILED) when the bank settles.
    const consultationPaymentStatus =
      await this.paymentService.verifyConsultationPayment(paymentIntentId, user.id);

    const updated = await this.prisma.projectRequest.update({
      where: { id: projectRequestId },
      data: { consultationPaymentId: paymentIntentId, consultationPaymentStatus },
    });

    this.logger.log(
      `Consultation fee attached to project ${projectRequestId} by ${user.email}`,
    );

    return {
      success: true,
      message: 'Consultation fee payment confirmed.',
      data: updated,
    };
  }
}
