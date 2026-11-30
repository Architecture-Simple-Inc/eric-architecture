import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Body,
  Param,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
  ParseIntPipe,
  DefaultValuePipe,
  ParseUUIDPipe,
  UseInterceptors,
  UploadedFile,
  BadRequestException,
  InternalServerErrorException,
  Logger,
  Res,
  StreamableFile,
} from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { FinancialService } from './financial.service';
import { FinancialLogService } from './financial-log.service';
import { MercuryService } from './mercury.service';
import { JwtAuthGuard } from '../../common/guards/auth.guard';
import { RolesGuard } from '../../common/guards/roles.guard';
import { SectionGuard } from '../../common/guards/section.guard';
import { Roles } from '../../common/decorators/roles.decorator';
import { Section } from '../../common/decorators/section.decorator';
import { CurrentUser } from '../../common/decorators/current-user.decorator';
import * as client from '@prisma/client';
import { CreateOverheadExpenseDto, UpdateOverheadExpenseDto } from './dto/overhead-expense.dto';
import { CreateTimecardDto, UpdateTimecardDto, RejectTimecardDto } from './dto/timecard.dto';
import { UpdateEmployeeProfileDto } from './dto/employee-profile.dto';

interface AuthUser {
  id: string;
  email: string;
  role: client.UserRole;
}

@Controller('financial')
@UseGuards(JwtAuthGuard)
export class FinancialController {
  private readonly logger = new Logger(FinancialController.name);

  constructor(
    private readonly financialService: FinancialService,
    private readonly mercuryService: MercuryService,
    private readonly financialLog: FinancialLogService,
  ) {}

  // ═══════════════════════════════════════════════════
  // EMPLOYEE PROFILE
  // ═══════════════════════════════════════════════════

  @Patch('employee-profile/:userId')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async updateEmployeeProfile(
    @Param('userId') userId: string,
    @Body() dto: UpdateEmployeeProfileDto,
  ) {
    const profile = await this.financialService.updateEmployeeProfile(userId, dto);
    return { success: true, message: 'Employee profile updated', data: profile };
  }

  // ═══════════════════════════════════════════════════
  // OVERHEAD EXPENSES
  // ═══════════════════════════════════════════════════

  // The firm's expenses are the finance team's: they were reachable by any
  // signed-in account before, clients included.
  @Get('overhead-expenses')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async getAllOverheadExpenses() {
    const expenses = await this.financialService.getAllOverheadExpenses();
    return { success: true, data: expenses };
  }

  @Post('overhead-expenses')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  @HttpCode(HttpStatus.CREATED)
  async createOverheadExpense(@Body() dto: CreateOverheadExpenseDto) {
    const expense = await this.financialService.createOverheadExpense(dto);
    return { success: true, message: 'Expense created', data: expense };
  }

  @Patch('overhead-expenses/:id')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async updateOverheadExpense(
    @Param('id') id: string,
    @Body() dto: UpdateOverheadExpenseDto,
  ) {
    const expense = await this.financialService.updateOverheadExpense(id, dto);
    return { success: true, message: 'Expense updated', data: expense };
  }

  @Delete('overhead-expenses/:id')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async deleteOverheadExpense(@Param('id') id: string) {
    const result = await this.financialService.deleteOverheadExpense(id);
    return { success: true, ...result };
  }

  /** Attach a receipt (JPEG, PNG, WebP or PDF, up to 10 MB) to an expense. */
  @Post('overhead-expenses/:id/receipt')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  @UseInterceptors(
    FileInterceptor('file', { limits: { fileSize: 10 * 1024 * 1024 } }),
  )
  async attachOverheadReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Choose a receipt file.');
    if (!/^(image\/(jpeg|png|webp)|application\/pdf)$/.test(file.mimetype)) {
      throw new BadRequestException('Receipts must be a JPEG, PNG, WebP or PDF file.');
    }
    const data = await this.financialService.attachOverheadReceipt(id, file);
    return { success: true, data };
  }

  /** A short-lived link to open the receipt; stored receipts are private. */
  @Get('overhead-expenses/:id/receipt')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async getOverheadReceiptLink(@Param('id', ParseUUIDPipe) id: string) {
    const data = await this.financialService.getOverheadReceiptLink(id);
    return { success: true, data };
  }

  @Delete('overhead-expenses/:id/receipt')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async removeOverheadReceipt(@Param('id', ParseUUIDPipe) id: string) {
    const data = await this.financialService.removeOverheadReceipt(id);
    return { success: true, data };
  }

  // ═══════════════════════════════════════════════════
  // FINANCIAL OVERVIEW
  // ═══════════════════════════════════════════════════

  // Reading the firm's figures is open to an employee who has been given the
  // financials area; changing any of them is not — every write below still
  // admits only SUPER_ADMIN, ADMIN and FINANCE.
  @Get('overview')
  @UseGuards(RolesGuard, SectionGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE, client.UserRole.EMPLOYEE)
  @Section('financials')
  async getFinancialOverview(
    @Query('scope') scope?: 'all' | 'year',
    @Query('year') year?: string,
  ) {
    const overview = await this.financialService.getFinancialOverview(
      scope === 'all' ? 'all' : 'year',
      parseInt(year || '') || new Date().getFullYear(),
    );
    return { success: true, data: overview };
  }

  /**
   * The Financial Log: a calendar year's books as an Excel workbook, for the
   * accountant. Finance roles only — it lists every payment, wage and expense.
   */
  @Get('financial-log')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async downloadFinancialLog(
    @Query('year') yearParam: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const year = Number(yearParam);
    if (!Number.isInteger(year) || year < 2000 || year > new Date().getFullYear()) {
      throw new BadRequestException('Choose a year up to the current one.');
    }
    let log: Awaited<ReturnType<FinancialLogService['build']>>;
    try {
      log = await this.financialLog.build(year);
    } catch (err) {
      // The full error stays in the server log; the dashboard gets a message
      // it can show rather than a bare 500.
      this.logger.error(
        `Financial Log ${year} could not be built: ${(err as Error).message}`,
        (err as Error).stack,
      );
      throw new InternalServerErrorException(
        `The ${year} Financial Log could not be built. Please try again in a minute; the error has been logged.`,
      );
    }
    res.set({
      'Content-Type':
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'Content-Disposition': `attachment; filename="${log.fileName}"`,
      'Cache-Control': 'no-store',
      // Lets the dashboard warn if a total failed to reconcile.
      'X-Financial-Log-Reconciled': log.reconciled ? 'true' : 'false',
      'Access-Control-Expose-Headers': 'Content-Disposition, X-Financial-Log-Reconciled',
    });
    return new StreamableFile(Buffer.from(log.file));
  }

  // ═══════════════════════════════════════════════════
  // ACTIVE PROJECTS
  // ═══════════════════════════════════════════════════

  @Get('active-projects')
  async getActiveProjects() {
    const projects = await this.financialService.getActiveProjects();
    return { success: true, data: projects };
  }

  @Get('active-projects/:id/details')
  async getProjectFinancialDetails(
    @Param('id') id: string,
    @Query('year') year?: string,
  ) {
    // No year (or "all") reports the project's running totals.
    const scopeYear = parseInt(year || '') || undefined;
    const details = await this.financialService.getProjectFinancialDetails(
      id,
      scopeYear,
    );
    return { success: true, data: details };
  }

  // ═══════════════════════════════════════════════════
  // MY ASSIGNED PROJECTS (for timecard)
  // ═══════════════════════════════════════════════════

  @Get('my-assigned-projects')
  async getMyAssignedProjects(@CurrentUser() user: AuthUser) {
    const projects = await this.financialService.getMyAssignedProjects(user.id);
    return { success: true, data: projects };
  }

  // ═══════════════════════════════════════════════════
  // TIMECARDS
  // ═══════════════════════════════════════════════════

  @Post('timecards')
  @HttpCode(HttpStatus.CREATED)
  async createTimecard(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateTimecardDto,
  ) {
    const timecard = await this.financialService.createTimecard(user.id, dto);
    return { success: true, message: 'Timecard created', data: timecard };
  }

  @Get('timecards/my')
  async getMyTimecards(@CurrentUser() user: AuthUser) {
    const timecards = await this.financialService.getMyTimecards(user.id);
    return { success: true, data: timecards };
  }

  @Get('timecards/all')
  @UseGuards(RolesGuard, SectionGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE, client.UserRole.EMPLOYEE)
  @Section('financials')
  async getAllTimecards(
    @Query('status') status?: client.TimecardStatus,
    @Query('includeArchived') includeArchived?: string,
  ) {
    const timecards = await this.financialService.getAllTimecards(
      status,
      includeArchived === 'true',
    );
    return { success: true, data: timecards };
  }

  // ═══════════════════════════════════════════════════
  // TIMECARD ARCHIVE
  // ═══════════════════════════════════════════════════

  @Post('timecards/archive')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async archiveTimecards(
    @CurrentUser() user: AuthUser,
    @Body() body: { ids: string[] },
  ) {
    const result = await this.financialService.archiveTimecards(body?.ids, user.id);
    return { success: true, message: 'Timecards archived', data: result };
  }

  @Post('timecards/unarchive')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async unarchiveTimecards(@Body() body: { ids: string[] }) {
    const result = await this.financialService.unarchiveTimecards(body?.ids);
    return { success: true, message: 'Timecards restored', data: result };
  }

  // ═══════════════════════════════════════════════════
  // PAYROLL CALENDAR
  // ═══════════════════════════════════════════════════

  @Get('payroll-start-date')
  async getPayrollStartDate() {
    const data = await this.financialService.getPayrollStartDate();
    return { success: true, data };
  }

  @Patch('payroll-start-date')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async setPayrollStartDate(@Body() body: { payrollStartDate: string }) {
    const data = await this.financialService.setPayrollStartDate(body?.payrollStartDate);
    return { success: true, message: 'Payroll start date updated', data };
  }

  // ═══════════════════════════════════════════════════
  // TIMECARDS BY PAY PERIOD
  // ═══════════════════════════════════════════════════

  @Get('timecards/pay-period')
  @UseGuards(RolesGuard, SectionGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE, client.UserRole.EMPLOYEE)
  @Section('financials')
  async getTimecardsByPayPeriod(
    @Query('year') year: string,
    @Query('period') period: string,
  ) {
    const timecards = await this.financialService.getTimecardsByPayPeriod(
      parseInt(year) || new Date().getFullYear(),
      parseInt(period) || 1,
    );
    return { success: true, data: timecards };
  }

  @Get('timecards/pending')
  @UseGuards(RolesGuard, SectionGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE, client.UserRole.EMPLOYEE)
  @Section('financials')
  async getPendingTimecards() {
    const timecards = await this.financialService.getPendingTimecards();
    return { success: true, data: timecards };
  }

  @Get('timecards/:id')
  async getTimecardById(@Param('id') id: string, @CurrentUser() user: AuthUser) {
    const timecard = await this.financialService.getTimecardById(id, user);
    return { success: true, data: timecard };
  }

  @Patch('timecards/:id')
  async updateTimecard(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: UpdateTimecardDto,
  ) {
    const timecard = await this.financialService.updateTimecard(id, user.id, dto);
    return { success: true, message: 'Timecard updated', data: timecard };
  }

  @Post('timecards/:id/submit')
  async submitTimecard(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ) {
    const timecard = await this.financialService.submitTimecard(id, user.id);
    return { success: true, message: 'Timecard submitted', data: timecard };
  }

  @Post('timecards/:id/approve')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async approveTimecard(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ) {
    const timecard = await this.financialService.approveTimecard(id, user.id);
    return { success: true, message: 'Timecard approved', data: timecard };
  }

  @Post('timecards/:id/reject')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async rejectTimecard(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
    @Body() dto: RejectTimecardDto,
  ) {
    const timecard = await this.financialService.rejectTimecard(id, user.id, dto);
    return { success: true, message: 'Timecard rejected', data: timecard };
  }

  @Delete('timecards/:id')
  async deleteTimecard(
    @Param('id') id: string,
    @CurrentUser() user: AuthUser,
  ) {
    const result = await this.financialService.deleteTimecard(id, user.id);
    return { success: true, ...result };
  }

  @Get('history')
  async getFinancialHistory(
    @Query('projectId') projectId?: string,
    @Query('scope') scope?: 'all' | 'year',
    @Query('year') year?: string,
  ) {
    const history = await this.financialService.getFinancialHistory(
      projectId,
      scope === 'all' ? 'all' : 'year',
      parseInt(year || '') || new Date().getFullYear(),
    );
    return { success: true, data: history };
  }

  // ═══════════════════════════════════════════════════
  // BILLING RATE
  // ═══════════════════════════════════════════════════

  @Get('billing-rate')
  async getBillingRate() {
    const result = await this.financialService.getBillingRate();
    return { success: true, data: result };
  }

  @Patch('billing-rate')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async setBillingRate(@Body() body: { billingRate: number }) {
    const result = await this.financialService.setBillingRate(body.billingRate);
    return { success: true, message: 'Billing rate updated', data: result };
  }

  // ═══════════════════════════════════════════════════
  // YEAR-END ARCHIVE
  // ═══════════════════════════════════════════════════

  @Post('archive-completed')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN)
  async archiveCompletedProjects(@Body() body: { year?: number }) {
    const result = await this.financialService.archiveCompletedProjectsForYear(body.year);
    return { success: true, data: result };
  }

  @Get('archived-summary')
  @UseGuards(RolesGuard, SectionGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE, client.UserRole.EMPLOYEE)
  @Section('financials')
  async getArchivedSummary() {
    const summary = await this.financialService.getArchivedProjectsSummary();
    return { success: true, data: summary };
  }

  // ═══════════════════════════════════════════════════
  // MERCURY BANKING
  // ═══════════════════════════════════════════════════

  @Get('mercury/accounts')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async getMercuryAccounts() {
    const accounts = await this.mercuryService.getAccounts();
    return { success: true, data: accounts };
  }

  @Get('mercury/accounts/:accountId/transactions')
  @UseGuards(RolesGuard)
  @Roles(client.UserRole.SUPER_ADMIN, client.UserRole.ADMIN, client.UserRole.FINANCE)
  async getMercuryTransactions(
    @Param('accountId') accountId: string,
    @Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit: number,
    @Query('offset', new DefaultValuePipe(0), ParseIntPipe) offset: number,
  ) {
    const transactions = await this.mercuryService.getTransactions(accountId, limit, offset);
    return { success: true, data: transactions };
  }

}
