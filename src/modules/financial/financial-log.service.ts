import { Injectable } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InvoiceStatus, InvoiceType, TimecardStatus } from '@prisma/client';
import { PrismaService } from '../../prisma/prisma.service';
import {
  expenseChargesIn,
  expenseCostIn,
  expenseMonthsOfYear,
  expenseRunsIn,
  expenseStartOf,
  FinancialService,
  hourlyRateOf,
  taxPercentageOf,
} from './financial.service';
import {
  buildXlsx,
  colName,
  fStr,
  ref,
  sheetRef,
  type XlsxCell,
  type XlsxSheet,
  type XlsxStyle,
} from './xlsx-writer';

/**
 * The Financial Log: one calendar year of the firm's books as an Excel
 * workbook, for the accountant.
 *
 * Four tabs — Project Financials, Shop Financials, Employee Timecards and
 * General Business Expenses — each listing individual transactions, with
 * calculated columns written as Excel formulas so the accountant can audit
 * them.
 *
 * Every rule below mirrors the Financial Summary (getFinancialOverview), and
 * every tab ends with a reconciliation block that compares its own totals with
 * what the website shows for the same year. If the two ever disagree, the
 * workbook says so on its face rather than quietly differing.
 *
 * No transaction appears on more than one tab: labor lives only on Employee
 * Timecards (Project Financials reads it from there by formula), Shop money
 * only on Shop Financials, and owner contributions, loans and transfers are
 * kept apart from operating expenses.
 */

const DATA_START = 5; // title, note, blank, header — data starts on row 5
const HEADER_ROW = DATA_START - 1;
const OK = '✓ Matches';
const DIFFERS = '✗ Differs';

const T = {
  original: 'Contract payment · original',
  amendment: 'Contract payment · amendment',
  consultation: 'Consultation fee',
  consultationRefund: 'Consultation fee refund',
  refund: 'Refund (approved)',
  invoiceService: 'Invoice · additional service',
  invoiceReimbursable: 'Invoice · reimbursable',
} as const;

const TAB = {
  projects: 'Project Financials',
  shop: 'Shop Financials',
  timecards: 'Employee Timecards',
  expenses: 'General Business Expenses',
} as const;

const DAYS = [
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
  'sunday',
] as const;

const MS_PER_DAY = 86_400_000;

const num = (v: unknown) => Number(v ?? 0) || 0;
const cents = (v: unknown) => Math.round(num(v) * 100);
const fullName = (first?: string | null, last?: string | null) =>
  [first, last].filter(Boolean).join(' ').trim();
const isoDay = (d: Date) =>
  `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const sum = (xs: number[]) => xs.reduce((a, b) => a + b, 0);

/** An absolute column range over the given rows, e.g. $H$5:$H$40. */
const col = (c: number, from: number, to: number, sheet?: string) =>
  `${sheet ? `${sheetRef(sheet)}!` : ''}$${colName(c)}$${from}:$${colName(c)}$${to}`;

const cell = (v: number, s: XlsxStyle, f?: string): XlsxCell => ({ v, s, f });
const money = (v: number, f?: string) => cell(v, 'money', f);
const header = (labels: (string | null)[]): XlsxCell[] =>
  labels.map((v) => ({ v, s: 'header' }));

/** Calendar date for a timecard's stored week start, whatever time zone wrote it. */
const calendarDay = (d: Date, plusDays = 0) => {
  const day =
    Math.floor((d.getTime() + MS_PER_DAY / 2) / MS_PER_DAY) + plusDays;
  const u = new Date(day * MS_PER_DAY);
  return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate());
};

class Sheet {
  rows: XlsxCell[][] = [];
  constructor(readonly name: string) {}
  /** Appends a row and returns its 1-based row number. */
  push(row: XlsxCell[] = []) {
    this.rows.push(row);
    return this.rows.length;
  }
  get next() {
    return this.rows.length + 1;
  }
}

interface Check {
  label: string;
  f: string;
  v: number;
  site: number;
  style?: XlsxStyle;
}

/**
 * The block every tab ends with: each of the tab's totals beside the figure
 * the Financial Summary shows for the year. Labels sit in column A and run
 * across the empty B and C; the figures start in column D.
 */
function reconciliation(
  sheet: Sheet,
  title: string,
  checks: Check[],
  note?: string,
) {
  sheet.push();
  sheet.push([{ v: title, s: 'section' }]);
  if (note) sheet.push([{ v: note, s: 'note' }]);
  sheet.push(
    header([
      'Check',
      null,
      null,
      'This log',
      'Financial Summary',
      'Difference',
      'Result',
    ]),
  );
  let allOk = true;
  for (const c of checks) {
    const r = sheet.next;
    const diff = c.v - c.site;
    const ok = Math.abs(diff) < 0.005;
    allOk &&= ok;
    const s = c.style ?? 'money';
    sheet.push([
      c.label,
      null,
      null,
      cell(c.v, s, c.f),
      cell(c.site, s),
      cell(diff, s, `${ref(3, r)}-${ref(4, r)}`),
      {
        v: ok ? OK : DIFFERS,
        f: `IF(ABS(${ref(5, r)})<0.005,${fStr(OK)},${fStr(DIFFERS)})`,
        s: ok ? 'good' : 'bad',
      },
    ]);
  }
  return allOk;
}

/** The title rows every tab opens with. */
function titleRows(sheet: Sheet, year: number, note: string) {
  sheet.push([
    { v: `Architecture Simple — ${sheet.name} — ${year}`, s: 'title' },
  ]);
  sheet.push([{ v: note, s: 'note' }]);
  sheet.push();
}

export interface FinancialLogFile {
  file: Uint8Array;
  fileName: string;
  /** Whether every reconciliation check matched the Financial Summary. */
  reconciled: boolean;
}

@Injectable()
export class FinancialLogService {
  constructor(
    private prisma: PrismaService,
    private financial: FinancialService,
    private config: ConfigService,
  ) {}

  /**
   * Where a receipt link in the workbook points. Stored receipts are private,
   * so the link opens the dashboard, which signs the viewer in and then hands
   * over a short-lived download — the link keeps working in a file archived
   * for years, and never exposes the receipt to whoever holds the file.
   */
  private receiptLink(e: {
    id: string;
    receiptUrl: string | null;
    receiptPublicId: string | null;
  }) {
    if (!e.receiptPublicId) return e.receiptUrl;
    const base = (this.config.get<string>('FRONTEND_URL') || '').replace(
      /\/+$/,
      '',
    );
    return base ? `${base}/dashboard/financials/receipts/${e.id}` : null;
  }

  async build(year: number): Promise<FinancialLogFile> {
    const yearStart = new Date(year, 0, 1);
    const yearEnd = new Date(year, 11, 31, 23, 59, 59, 999);
    const inYear = { gte: yearStart, lte: yearEnd };
    const site = await this.financial.getFinancialOverview('year', year);

    const generated = new Date().toISOString().slice(0, 16).replace('T', ' ');
    const note = (extra: string) =>
      `Calendar year ${year} · generated ${generated} UTC · ${extra}`;

    // The timecards tab is built first: Project Financials reads each
    // project's labor from it by formula, so it needs its row range.
    const timecards = await this.timecardsTab(year, site, note);
    const projects = await this.projectsTab(
      year,
      yearStart,
      yearEnd,
      inYear,
      site,
      note,
      timecards,
    );
    const shop = await this.shopTab(year, inYear, site, note);
    const expenses = await this.expensesTab(year, inYear, site, note);

    const sheets: XlsxSheet[] = [
      projects.sheet,
      shop.sheet,
      timecards.sheet,
      expenses.sheet,
    ];
    return {
      file: buildXlsx(sheets),
      fileName: `architecture-simple-financial-log-${year}.xlsx`,
      reconciled: projects.ok && shop.ok && timecards.ok && expenses.ok,
    };
  }

  // ───────────────────────────────────────────── Employee Timecards

  private async timecardsTab(
    year: number,
    site: Awaited<ReturnType<FinancialService['getFinancialOverview']>>,
    note: (s: string) => string,
  ) {
    // Approved cards of this pay year — the Financial Summary's labor.
    const cards = await this.prisma.timecard.findMany({
      where: { status: TimecardStatus.APPROVED, payYear: year },
      include: {
        user: {
          select: {
            id: true,
            name: true,
            email: true,
            employeeProfile: {
              select: {
                hourlyRate: true,
                taxPercentage: true,
                taxes: { select: { percentage: true } },
              },
            },
          },
        },
        entries: true,
        billableEntries: true,
      },
      orderBy: [{ weekStarting: 'asc' }, { userId: 'asc' }],
    });

    // Non-billable lines carry a project id but not its name.
    const projectIds = new Set<string>();
    for (const c of cards) {
      for (const e of c.entries)
        if (e.projectRequestId) projectIds.add(e.projectRequestId);
      for (const e of c.billableEntries) projectIds.add(e.projectRequestId);
    }
    const projectRows = projectIds.size
      ? await this.prisma.projectRequest.findMany({
          where: { id: { in: [...projectIds] } },
          select: { id: true, projectName: true },
        })
      : [];
    const projectName = new Map(projectRows.map((p) => [p.id, p.projectName]));

    // Employee names are the summary's key, so two people with one name are
    // told apart by email.
    const nameCount = new Map<string, number>();
    const users = new Map(cards.map((c) => [c.userId, c.user]));
    for (const u of users.values()) {
      const n = u?.name || 'Unknown';
      nameCount.set(n, (nameCount.get(n) ?? 0) + 1);
    }
    const employeeLabel = (u: (typeof cards)[number]['user']) => {
      const n = u?.name || 'Unknown';
      return (nameCount.get(n) ?? 0) > 1 && u?.email ? `${n} (${u.email})` : n;
    };

    type Line = {
      date: Date;
      employee: string;
      type: 'Billable' | 'Non-billable' | 'Adjustment';
      project: string;
      projectId: string;
      phase: string;
      description: string;
      hours: number;
      rate: number;
      taxRate: number;
      period: string;
      approvedAt: Date | null;
      timecardId: string;
    };
    const lines: Line[] = [];

    for (const c of cards) {
      const rate = hourlyRateOf(c);
      const taxRate = taxPercentageOf(c) / 100;
      const employee = employeeLabel(c.user);
      const base = {
        employee,
        rate,
        taxRate,
        period: `PP ${c.payPeriod} · ${c.payYear}`,
        approvedAt: c.approvedAt,
        timecardId: c.id,
      };
      let cardHours = 0;

      const addEntry = (
        e: (typeof c.entries)[number] | (typeof c.billableEntries)[number],
        type: 'Billable' | 'Non-billable',
        project: string,
        projectId: string,
        phase: string,
        description: string,
      ) => {
        let dayHours = 0;
        DAYS.forEach((d, i) => {
          const hours = num(e[d]);
          if (!hours) return;
          dayHours += hours;
          lines.push({
            ...base,
            date: calendarDay(c.weekStarting, (e.entryWeek - 1) * 7 + i),
            type,
            project,
            projectId,
            phase,
            description,
            hours,
          });
        });
        // The line's stored total is what the website counts; if the days
        // do not add up to it, the gap is shown rather than lost.
        const stored = num(e.totalHours);
        if (Math.abs(stored - dayHours) > 0.0001) {
          lines.push({
            ...base,
            date: calendarDay(c.weekStarting, (e.entryWeek - 1) * 7 + 6),
            type,
            project,
            projectId,
            phase,
            description: `Line total ${stored} h differs from its days (${dayHours} h)`,
            hours: stored - dayHours,
          });
        }
        cardHours += stored;
      };

      for (const e of c.billableEntries) {
        addEntry(
          e,
          'Billable',
          e.projectName || projectName.get(e.projectRequestId) || '',
          e.projectRequestId,
          [e.proposalNumber, e.phaseName].filter(Boolean).join(' · '),
          e.description || '',
        );
      }
      for (const e of c.entries) {
        addEntry(
          e,
          'Non-billable',
          e.projectRequestId ? projectName.get(e.projectRequestId) || '' : '',
          e.projectRequestId || '',
          [e.category, e.phaseName].filter(Boolean).join(' · '),
          '',
        );
      }
      // Labor is valued on the card's own total.
      const stored = num(c.totalHours);
      if (Math.abs(stored - cardHours) > 0.0001) {
        lines.push({
          ...base,
          date: calendarDay(c.weekEnding),
          type: 'Adjustment',
          project: '',
          projectId: '',
          phase: '',
          description: `Timecard total ${stored} h differs from its lines (${cardHours} h)`,
          hours: stored - cardHours,
        });
      }
    }
    lines.sort(
      (a, b) =>
        a.date.getTime() - b.date.getTime() ||
        a.employee.localeCompare(b.employee),
    );

    const sheet = new Sheet(TAB.timecards);
    titleRows(
      sheet,
      year,
      note(
        'approved timecards of this pay year, one row per day worked, valued at the rates locked on approval.',
      ),
    );
    // A Work date · B Employee · C Type · D Project · E Phase / category ·
    // F Description · G Hours · H Hourly rate · I Labor cost · J Tax rate ·
    // K Tax withheld · L Net pay · M Pay period · N Approved on ·
    // O Timecard ID · P Project ID
    sheet.push(
      header([
        'Work date',
        'Employee',
        'Type',
        'Project',
        'Phase / category',
        'Description',
        'Hours',
        'Hourly rate',
        'Labor cost',
        'Tax rate',
        'Tax withheld',
        'Net pay',
        'Pay period',
        'Approved on',
        'Timecard ID',
        'Project ID',
      ]),
    );
    if (!lines.length)
      sheet.push([{ v: `No approved timecards for ${year}.`, s: 'note' }]);
    for (const l of lines) {
      const r = sheet.next;
      const cost = l.hours * l.rate;
      const tax = cost * l.taxRate;
      sheet.push([
        l.date,
        l.employee,
        l.type,
        l.project,
        l.phase,
        l.description,
        cell(l.hours, 'hours'),
        money(l.rate),
        money(cost, `${ref(6, r)}*${ref(7, r)}`),
        cell(l.taxRate, 'pct'),
        money(tax, `${ref(8, r)}*${ref(9, r)}`),
        money(cost - tax, `${ref(8, r)}-${ref(10, r)}`),
        l.period,
        l.approvedAt ?? '',
        l.timecardId,
        l.projectId,
      ]);
    }
    const last = sheet.rows.length;
    const range = (c: number) => col(c, DATA_START, last);
    const totalHours = sum(lines.map((l) => l.hours));
    const gross = sum(lines.map((l) => l.hours * l.rate));
    const taxes = sum(lines.map((l) => l.hours * l.rate * l.taxRate));
    const totalRow = sheet.next;
    sheet.push([
      { v: 'Total', s: 'totalLabel' },
      ...Array.from({ length: 5 }, () => ({ s: 'totalLabel' as const })),
      cell(totalHours, 'hoursTotal', `SUM(${range(6)})`),
      { s: 'totalLabel' },
      cell(gross, 'moneyTotal', `SUM(${range(8)})`),
      { s: 'totalLabel' },
      cell(taxes, 'moneyTotal', `SUM(${range(10)})`),
      cell(gross - taxes, 'moneyTotal', `SUM(${range(11)})`),
    ]);

    // By employee.
    sheet.push();
    sheet.push([{ v: 'By employee', s: 'section' }]);
    sheet.push(
      header([
        'Employee',
        null,
        null,
        'Billable hours',
        'Non-billable hours',
        'Total hours',
        'Utilization',
        'Gross pay',
        'Tax withheld',
        'Net pay',
      ]),
    );
    const employees = [...new Set(lines.map((l) => l.employee))].sort();
    for (const name of employees) {
      const r = sheet.next;
      const mine = lines.filter((l) => l.employee === name);
      const billable = sum(
        mine.filter((l) => l.type === 'Billable').map((l) => l.hours),
      );
      const nonBillable = sum(
        mine.filter((l) => l.type === 'Non-billable').map((l) => l.hours),
      );
      const hours = sum(mine.map((l) => l.hours));
      const g = sum(mine.map((l) => l.hours * l.rate));
      const t = sum(mine.map((l) => l.hours * l.rate * l.taxRate));
      const by = (c: number, extra = '') =>
        `SUMIFS(${range(c)},${range(1)},${ref(0, r)}${extra})`;
      sheet.push([
        name,
        null,
        null,
        cell(billable, 'hours', by(6, `,${range(2)},${fStr('Billable')}`)),
        cell(
          nonBillable,
          'hours',
          by(6, `,${range(2)},${fStr('Non-billable')}`),
        ),
        cell(hours, 'hours', by(6)),
        cell(
          hours > 0 ? billable / hours : 0,
          'pct',
          `IF(${ref(5, r)}>0,${ref(3, r)}/${ref(5, r)},0)`,
        ),
        money(g, by(8)),
        money(t, by(10)),
        money(g - t, by(11)),
      ]);
    }

    // By project.
    sheet.push();
    sheet.push([{ v: 'By project', s: 'section' }]);
    sheet.push([
      {
        v: 'Labor overhead is the non-billable time booked to a project. It is part of the labor cost above, not an extra cost.',
        s: 'note',
      },
    ]);
    sheet.push(
      header([
        'Project',
        null,
        null,
        'Billable hours',
        'Non-billable hours',
        'Labor cost (billable)',
        'Labor overhead (non-billable)',
        'Total labor',
        'Project ID',
      ]),
    );
    const projectsInTab = [
      ...new Set(lines.filter((l) => l.projectId).map((l) => l.projectId)),
    ];
    const projectLabel = (id: string) =>
      lines.find((l) => l.projectId === id)?.project || id;
    projectsInTab.sort((a, b) =>
      projectLabel(a).localeCompare(projectLabel(b)),
    );
    for (const id of projectsInTab) {
      const r = sheet.next;
      const mine = lines.filter((l) => l.projectId === id);
      const of = (type: Line['type']) => mine.filter((l) => l.type === type);
      const by = (c: number, type: string) =>
        `SUMIFS(${range(c)},${range(15)},${ref(8, r)},${range(2)},${fStr(type)})`;
      const billCost = sum(of('Billable').map((l) => l.hours * l.rate));
      const ohCost = sum(of('Non-billable').map((l) => l.hours * l.rate));
      sheet.push([
        projectLabel(id),
        null,
        null,
        cell(
          sum(of('Billable').map((l) => l.hours)),
          'hours',
          by(6, 'Billable'),
        ),
        cell(
          sum(of('Non-billable').map((l) => l.hours)),
          'hours',
          by(6, 'Non-billable'),
        ),
        money(billCost, by(8, 'Billable')),
        money(ohCost, by(8, 'Non-billable')),
        money(billCost + ohCost, `${ref(5, r)}+${ref(6, r)}`),
        id,
      ]);
    }

    const laborOverhead = sum(
      lines
        .filter((l) => l.type === 'Non-billable' && l.projectId)
        .map((l) => l.hours * l.rate),
    );
    const billableHours = sum(
      lines.filter((l) => l.type === 'Billable').map((l) => l.hours),
    );
    const ok = reconciliation(
      sheet,
      'Reconciliation with the Financial Summary',
      [
        {
          label: 'Labor (gross pay)',
          f: ref(8, totalRow),
          v: gross,
          site: site.labor.total,
        },
        {
          label: 'Tax withheld',
          f: ref(10, totalRow),
          v: taxes,
          site: site.labor.totalTaxes,
        },
        {
          label: 'Net pay',
          f: ref(11, totalRow),
          v: gross - taxes,
          site: site.labor.totalNetPay,
        },
        {
          label: 'Total hours',
          f: ref(6, totalRow),
          v: totalHours,
          site: site.labor.totalHours,
          style: 'hours',
        },
        {
          label: 'Billable hours',
          f: `SUMIFS(${range(6)},${range(2)},${fStr('Billable')})`,
          v: billableHours,
          site: site.labor.billableHours,
          style: 'hours',
        },
        {
          label:
            'Labor overhead (non-billable hours booked to projects; already in Labor, not added to Overhead)',
          f: `SUMIFS(${range(8)},${range(2)},${fStr('Non-billable')},${range(15)},${fStr('<>')})`,
          v: laborOverhead,
          site: site.overhead.laborOverhead,
        },
      ],
    );

    return {
      ok,
      sheet: {
        name: sheet.name,
        rows: sheet.rows,
        widths: [11, 22, 13, 28, 26, 34, 9, 12, 13, 9, 13, 13, 13, 12, 38, 38],
        freezeBelowRow: DATA_START,
        autoFilter: `A${HEADER_ROW}:P${last}`,
      } satisfies XlsxSheet,
      /** For Project Financials' labor-by-project formulas. */
      laborCostRange: col(8, DATA_START, last, TAB.timecards),
      projectIdRange: col(15, DATA_START, last, TAB.timecards),
      laborByProject: (id: string) =>
        sum(
          lines.filter((l) => l.projectId === id).map((l) => l.hours * l.rate),
        ),
      projects: new Map(projectsInTab.map((id) => [id, projectLabel(id)])),
    };
  }

  // ───────────────────────────────────────────── Project Financials

  private async projectsTab(
    year: number,
    yearStart: Date,
    yearEnd: Date,
    inYear: { gte: Date; lte: Date },
    site: Awaited<ReturnType<FinancialService['getFinancialOverview']>>,
    note: (s: string) => string,
    timecards: Awaited<ReturnType<FinancialLogService['timecardsTab']>>,
  ) {
    const projectSelect = {
      id: true,
      projectName: true,
      clientFirstName: true,
      clientLastName: true,
    } as const;

    type Row = {
      date: Date;
      type: string;
      project: string;
      client: string;
      projectId: string;
      reference: string;
      status: string;
      amount: number;
      revenue: number;
      /** How the revenue column is worked out from this row's own cells. */
      revenueFormula?: (r: number) => string;
      invoiced?: number;
      invoicePaid?: number;
      reimbursableUnpaid?: number;
      share?: number;
      notes: string;
      id: string;
      stripeId: string;
    };
    const rows: Row[] = [];

    // Contract payments, by the day the money arrived.
    const payments = await this.prisma.payment.findMany({
      where: { paymentStatus: 'COMPLETED', createdAt: inYear },
      include: { projectRequest: { select: projectSelect } },
    });
    const proposalIds = [
      ...new Set(payments.map((p) => p.proposalId).filter(Boolean)),
    ];
    const proposals = proposalIds.length
      ? await this.prisma.proposal.findMany({
          where: { id: { in: proposalIds } },
          select: { id: true, proposalType: true, proposalNumber: true },
        })
      : [];
    const proposalById = new Map(proposals.map((p) => [p.id, p]));
    for (const p of payments) {
      const proposal = proposalById.get(p.proposalId);
      const amendment = proposal?.proposalType === 'AMENDMENT';
      rows.push({
        date: p.createdAt,
        type: amendment ? T.amendment : T.original,
        project: p.projectRequest?.projectName || '',
        client: fullName(
          p.projectRequest?.clientFirstName,
          p.projectRequest?.clientLastName,
        ),
        projectId: p.projectRequestId,
        reference: [
          proposal?.proposalNumber,
          p.stageName || (p.paymentType === 'LUMP_SUM' ? 'Lump sum' : ''),
        ]
          .filter(Boolean)
          .join(' · '),
        status: 'Received',
        amount: num(p.amount),
        revenue: num(p.amount),
        revenueFormula: (r) => ref(6, r),
        notes: proposal
          ? ''
          : 'Contract no longer on file; counted as original, as on the website.',
        id: p.id,
        stripeId: p.stripePaymentIntentId || '',
      });
    }

    // Consultation fees: counted at the fee in Settings, in the year the
    // inquiry (and with it the fee) came in — the website's rule.
    const fee = site.revenue.consultationFeeUsd;
    const consultations = await this.prisma.projectRequest.findMany({
      where: {
        deletedAt: null,
        consultationPaymentId: { not: null },
        // As the Financial Summary: only fees that have cleared.
        consultationPaymentStatus: 'PAID',
        createdAt: inYear,
      },
      select: {
        ...projectSelect,
        createdAt: true,
        consultationPaymentId: true,
      },
    });
    for (const c of consultations) {
      rows.push({
        date: c.createdAt,
        type: T.consultation,
        project: c.projectName,
        client: fullName(c.clientFirstName, c.clientLastName),
        projectId: c.id,
        reference: 'Consultation fee',
        status: 'Received',
        amount: fee,
        revenue: fee,
        revenueFormula: (r) => ref(6, r),
        notes: '',
        id: c.id,
        stripeId: c.consultationPaymentId || '',
      });
    }
    const consultationRefunds = await this.prisma.consultationRefund.findMany({
      where: {
        status: 'PROCESSED',
        projectRequest: { deletedAt: null, createdAt: inYear },
      },
      include: {
        projectRequest: { select: { ...projectSelect, createdAt: true } },
      },
    });
    for (const c of consultationRefunds) {
      const actual = num(c.amount);
      rows.push({
        date: c.processedAt ?? c.createdAt,
        type: T.consultationRefund,
        project: c.projectRequest.projectName,
        client: fullName(
          c.projectRequest.clientFirstName,
          c.projectRequest.clientLastName,
        ),
        projectId: c.projectRequestId,
        reference: 'Consultation fee refund',
        status: 'Refunded',
        amount: fee,
        revenue: -fee,
        revenueFormula: (r) => `-${ref(6, r)}`,
        notes: [
          `Netted against the fee taken ${isoDay(c.projectRequest.createdAt)}.`,
          cents(actual) !== cents(fee)
            ? `Stripe refunded $${actual.toFixed(2)}.`
            : '',
        ]
          .filter(Boolean)
          .join(' '),
        id: c.id,
        stripeId: c.stripeRefundId || '',
      });
    }

    // Approved refunds, at the share of the project's contract that falls in
    // this year — the same day-overlap split the website applies.
    const todayMs = startOfDayMs(new Date());
    const contractProjects = await this.prisma.projectRequest.findMany({
      where: { deletedAt: null, proposals: { some: { status: 'ACCEPTED' } } },
      select: {
        id: true,
        projectStartedAt: true,
        projectCompletedAt: true,
        createdAt: true,
      },
    });
    const shareByProject = new Map(
      contractProjects.map((p) => [
        p.id,
        yearShare(
          p.projectStartedAt,
          p.projectCompletedAt,
          p.createdAt,
          yearStart,
          yearEnd,
          todayMs,
        ),
      ]),
    );
    const refunds = await this.prisma.refundRequest.findMany({
      where: { refundStatus: 'APPROVED' },
      include: { projectRequest: { select: projectSelect } },
    });
    for (const rf of refunds) {
      const share = shareByProject.get(rf.projectRequestId) ?? 0;
      if (share <= 0) continue;
      const amount = num(rf.amount);
      rows.push({
        date: rf.approvedAt ?? rf.createdAt,
        type: T.refund,
        project: rf.projectRequest?.projectName || '',
        client: fullName(
          rf.projectRequest?.clientFirstName,
          rf.projectRequest?.clientLastName,
        ),
        projectId: rf.projectRequestId,
        reference: [rf.refundName, rf.stageName].filter(Boolean).join(' · '),
        status: rf.refundProcessedAt ? 'Paid out' : 'Approved',
        amount,
        revenue: -amount * share,
        revenueFormula: (r) => `-${ref(6, r)}*${ref(12, r)}`,
        share,
        notes:
          share < 1
            ? `Spread over the project's run like its contract; ${(share * 100).toFixed(1)}% falls in ${year}.`
            : '',
        id: rf.id,
        stripeId: '',
      });
    }

    // Invoices raised or paid this year. Additional services are income;
    // reimbursables are the firm's own money coming back, so never revenue —
    // while unpaid at year end they are a cost instead.
    const invoices = await this.prisma.invoice.findMany({
      where: { OR: [{ createdAt: inYear }, { paidAt: inYear }] },
      include: { projectRequest: { select: projectSelect } },
    });
    const within = (d: Date | null) => !!d && d >= yearStart && d <= yearEnd;
    for (const inv of invoices) {
      const amount = num(inv.amount);
      const raised =
        inv.status !== InvoiceStatus.CANCELLED && within(inv.createdAt);
      const paid = inv.status === InvoiceStatus.PAID && within(inv.paidAt);
      if (!raised && !paid) continue; // cancelled in the year it was raised
      const reimbursable = inv.type === InvoiceType.REIMBURSABLE_EXPENSE;
      const unpaidAtYearEnd =
        reimbursable && raised && (!inv.paidAt || inv.paidAt > yearEnd);
      const invoicePaid = paid ? amount : 0;
      rows.push({
        date: raised ? inv.createdAt : (inv.paidAt as Date),
        type: reimbursable ? T.invoiceReimbursable : T.invoiceService,
        project: inv.projectRequest?.projectName || '',
        client: fullName(
          inv.projectRequest?.clientFirstName,
          inv.projectRequest?.clientLastName,
        ),
        projectId: inv.projectRequestId,
        reference: inv.name,
        status:
          inv.status === InvoiceStatus.PAID
            ? 'Paid'
            : inv.status === InvoiceStatus.CANCELLED
              ? 'Cancelled'
              : 'Unpaid',
        amount,
        revenue: reimbursable ? 0 : invoicePaid,
        revenueFormula: reimbursable ? undefined : (r) => ref(9, r),
        invoiced: raised ? amount : 0,
        invoicePaid,
        reimbursableUnpaid: unpaidAtYearEnd ? amount : 0,
        notes: [
          `Raised ${isoDay(inv.createdAt)}`,
          inv.paidAt ? `paid ${isoDay(inv.paidAt)}` : 'not paid',
          reimbursable ? 'reimbursable: not revenue' : '',
        ]
          .filter(Boolean)
          .join('; '),
        id: inv.id,
        stripeId: inv.stripePaymentIntentId || '',
      });
    }

    rows.sort((a, b) => a.date.getTime() - b.date.getTime());

    const sheet = new Sheet(TAB.projects);
    titleRows(
      sheet,
      year,
      note(
        'project money in and out. Labor is on the Employee Timecards tab and is not repeated here.',
      ),
    );
    // A Date · B Type · C Project · D Client · E Reference · F Status ·
    // G Amount · H Project revenue · I Invoiced · J Invoice paid ·
    // K Outstanding · L Reimbursable unpaid · M Year share · N Notes ·
    // O Transaction ID · P Stripe ID · Q Project ID
    sheet.push(
      header([
        'Date',
        'Type',
        'Project',
        'Client',
        'Reference',
        'Status',
        'Amount',
        'Project revenue',
        'Invoiced',
        'Invoice paid',
        'Outstanding',
        'Reimbursable unpaid (cost)',
        'Year share',
        'Notes',
        'Transaction ID',
        'Stripe ID',
        'Project ID',
      ]),
    );
    if (!rows.length)
      sheet.push([{ v: `No project transactions in ${year}.`, s: 'note' }]);
    for (const row of rows) {
      const r = sheet.next;
      const isInvoice = row.invoiced !== undefined;
      sheet.push([
        row.date,
        row.type,
        row.project,
        row.client,
        row.reference,
        row.status,
        money(row.amount),
        row.revenueFormula
          ? money(row.revenue, row.revenueFormula(r))
          : money(row.revenue),
        isInvoice ? money(row.invoiced!) : null,
        isInvoice ? money(row.invoicePaid!) : null,
        isInvoice
          ? money(row.invoiced! - row.invoicePaid!, `${ref(8, r)}-${ref(9, r)}`)
          : null,
        row.reimbursableUnpaid ? money(row.reimbursableUnpaid) : null,
        row.share !== undefined ? cell(row.share, 'pct') : null,
        row.notes,
        row.id,
        row.stripeId,
        row.projectId,
      ]);
    }
    const last = sheet.rows.length;
    const range = (c: number) => col(c, DATA_START, last);
    const total = (pick: (r: Row) => number) => sum(rows.map(pick));
    const totals = {
      revenue: total((r) => r.revenue),
      invoiced: total((r) => r.invoiced ?? 0),
      invoicePaid: total((r) => r.invoicePaid ?? 0),
      reimbursable: total((r) => r.reimbursableUnpaid ?? 0),
    };
    const totalRow = sheet.next;
    sheet.push([
      { v: 'Total', s: 'totalLabel' },
      ...Array.from({ length: 6 }, () => ({ s: 'totalLabel' as const })),
      cell(totals.revenue, 'moneyTotal', `SUM(${range(7)})`),
      cell(totals.invoiced, 'moneyTotal', `SUM(${range(8)})`),
      cell(totals.invoicePaid, 'moneyTotal', `SUM(${range(9)})`),
      cell(
        totals.invoiced - totals.invoicePaid,
        'moneyTotal',
        `SUM(${range(10)})`,
      ),
      cell(totals.reimbursable, 'moneyTotal', `SUM(${range(11)})`),
    ]);

    // Year-to-date totals by type.
    sheet.push();
    sheet.push([{ v: `Year-to-date totals by type`, s: 'section' }]);
    sheet.push(header(['Type', null, null, 'Transactions', 'Project revenue']));
    for (const type of Object.values(T)) {
      const mine = rows.filter((r) => r.type === type);
      const r = sheet.next;
      sheet.push([
        type,
        null,
        null,
        cell(mine.length, 'int', `COUNTIFS(${range(1)},${ref(0, r)})`),
        money(
          sum(mine.map((m) => m.revenue)),
          `SUMIFS(${range(7)},${range(1)},${ref(0, r)})`,
        ),
      ]);
    }

    // By project.
    sheet.push();
    sheet.push([{ v: 'By project', s: 'section' }]);
    sheet.push([
      {
        v: 'Labor cost is read from the Employee Timecards tab by formula, so it is shown here but counted only once.',
        s: 'note',
      },
    ]);
    sheet.push(
      header([
        'Project',
        null,
        null,
        'Client',
        'Project revenue',
        'Invoiced',
        'Invoice paid',
        'Outstanding',
        'Reimbursable unpaid',
        'Labor cost (timecards)',
        'Revenue less labor and reimbursables',
        'Project ID',
      ]),
    );
    const projectIds = [
      ...new Set([
        ...rows.map((r) => r.projectId).filter(Boolean),
        ...timecards.projects.keys(),
      ]),
    ];
    const nameOf = (id: string) =>
      rows.find((r) => r.projectId === id)?.project ||
      timecards.projects.get(id) ||
      id;
    projectIds.sort((a, b) => nameOf(a).localeCompare(nameOf(b)));
    for (const id of projectIds) {
      const r = sheet.next;
      const mine = rows.filter((x) => x.projectId === id);
      const by = (c: number) =>
        `SUMIFS(${range(c)},${range(16)},${ref(11, r)})`;
      const revenue = sum(mine.map((m) => m.revenue));
      const invoiced = sum(mine.map((m) => m.invoiced ?? 0));
      const paid = sum(mine.map((m) => m.invoicePaid ?? 0));
      const reimb = sum(mine.map((m) => m.reimbursableUnpaid ?? 0));
      const labor = timecards.laborByProject(id);
      sheet.push([
        nameOf(id),
        null,
        null,
        mine[0]?.client || '',
        money(revenue, by(7)),
        money(invoiced, by(8)),
        money(paid, by(9)),
        money(invoiced - paid, `${ref(5, r)}-${ref(6, r)}`),
        money(reimb, by(11)),
        money(
          labor,
          `SUMIFS(${timecards.laborCostRange},${timecards.projectIdRange},${ref(11, r)})`,
        ),
        money(
          revenue - labor - reimb,
          `${ref(4, r)}-${ref(9, r)}-${ref(8, r)}`,
        ),
        id,
      ]);
    }

    const sumType = (...types: string[]) =>
      types.map((t) => `SUMIFS(${range(7)},${range(1)},${fStr(t)})`).join('+');
    const revenueOf = (...types: string[]) =>
      sum(rows.filter((r) => types.includes(r.type)).map((r) => r.revenue));
    const ok = reconciliation(
      sheet,
      'Reconciliation with the Financial Summary',
      [
        {
          label: 'Original contract paid (incl. consultation fees)',
          f: sumType(T.original, T.consultation, T.consultationRefund),
          v: revenueOf(T.original, T.consultation, T.consultationRefund),
          site: site.revenue.originalClientPaid,
        },
        {
          label: 'Consultation fees (net of refunds)',
          f: sumType(T.consultation, T.consultationRefund),
          v: revenueOf(T.consultation, T.consultationRefund),
          site: site.revenue.consultationFees,
        },
        {
          label: 'Amendments paid',
          f: sumType(T.amendment),
          v: revenueOf(T.amendment),
          site: site.revenue.amendmentClientPaid,
        },
        {
          label: 'Additional-service invoices paid (revenue)',
          f: sumType(T.invoiceService),
          v: revenueOf(T.invoiceService),
          site: site.revenue.invoiceRevenue,
        },
        {
          label: 'Approved refunds (this year’s share)',
          f: `-(${sumType(T.refund)})`,
          v: -revenueOf(T.refund),
          site: site.revenue.totalRefunds,
        },
        {
          label: 'Project revenue (net)',
          f: ref(7, totalRow),
          v: totals.revenue,
          site: site.revenue.projectNet,
        },
        {
          label: 'Invoiced this year',
          f: ref(8, totalRow),
          v: totals.invoiced,
          site: site.revenue.invoiceBilled,
        },
        {
          label: 'Invoices paid this year (all types)',
          f: ref(9, totalRow),
          v: totals.invoicePaid,
          site: site.revenue.invoiceClientPaid,
        },
        {
          label: 'Invoices outstanding',
          f: ref(10, totalRow),
          v: totals.invoiced - totals.invoicePaid,
          site: site.revenue.invoiceOutstanding,
        },
        {
          label: 'Reimbursables unpaid at year end (cost)',
          f: ref(11, totalRow),
          v: totals.reimbursable,
          site: site.reimbursable.total,
        },
      ],
    );

    return {
      ok,
      sheet: {
        name: sheet.name,
        rows: sheet.rows,
        widths: [
          11, 28, 28, 22, 28, 12, 13, 15, 13, 13, 13, 15, 10, 48, 38, 30, 38,
        ],
        freezeBelowRow: DATA_START,
        autoFilter: `A${HEADER_ROW}:Q${last}`,
      } satisfies XlsxSheet,
    };
  }

  // ───────────────────────────────────────────── Shop Financials

  private async shopTab(
    year: number,
    inYear: { gte: Date; lte: Date },
    site: Awaited<ReturnType<FinancialService['getFinancialOverview']>>,
    note: (s: string) => string,
  ) {
    const orders = await this.prisma.shopOrder.findMany({
      where: { paidAt: { not: null, ...inYear } },
      include: {
        items: {
          select: { title: true, quantity: true, size: true, color: true },
        },
      },
      orderBy: { paidAt: 'asc' },
    });
    const expenses = await this.prisma.shopExpense.findMany({
      where: { date: inYear },
      include: {
        order: { select: { number: true } },
        createdBy: { select: { name: true } },
        products: { select: { title: true } },
      },
      orderBy: { date: 'asc' },
    });
    // Linked to a product, an expense bought its stock. Shop Cost counts that
    // as the items sell, through cost of goods, so it is listed but not
    // counted again here.
    const isStock = (e: (typeof expenses)[number]) => e.products.length > 0;

    const sheet = new Sheet(TAB.shop);
    titleRows(
      sheet,
      year,
      note(
        'orders by the day they were paid. Refunds reduce an order in proportion; sales tax is held for the state and is not revenue.',
      ),
    );
    // A Paid date · B Order # · C Customer · D Items · E Status ·
    // F Product subtotal · G Discount · H Net product sales · I Shipping ·
    // J Sales tax · K Grand total · L Refunded · M Kept share ·
    // N Shop revenue · O Shipping revenue · P Sales tax held ·
    // Q Goods cost (at sale) · R Cost of goods (kept) · S Card processing fee ·
    // T Order profit · U Discount code · V Order ID · W Stripe payment ID
    sheet.push(
      header([
        'Paid date',
        'Order #',
        'Customer',
        'Items',
        'Status',
        'Product subtotal',
        'Discount',
        'Net product sales',
        'Shipping charged',
        'Sales tax',
        'Grand total',
        'Refunded',
        'Kept share',
        'Shop revenue',
        'Shipping revenue',
        'Sales tax held (liability)',
        'Goods cost (at sale)',
        'Cost of goods (kept)',
        'Card processing fee',
        'Order profit',
        'Discount code',
        'Order ID',
        'Stripe payment ID',
      ]),
    );
    if (!orders.length)
      sheet.push([{ v: `No paid Shop orders in ${year}.`, s: 'note' }]);

    // Worked in cents, as the website does, so rounding lands identically.
    const t = {
      revenue: 0,
      shipping: 0,
      tax: 0,
      goods: 0,
      fees: 0,
      grand: 0,
      refunded: 0,
    };
    for (const o of orders) {
      const r = sheet.next;
      const grand = cents(o.grandTotal);
      const refunded = Math.min(cents(o.refundedTotal), grand);
      const kept = grand > 0 ? 1 - refunded / grand : 1;
      const net = cents(o.subtotal) - cents(o.discountTotal);
      const revenue = Math.round(net * kept);
      const shipping = Math.round(cents(o.shippingTotal) * kept);
      const tax = Math.round(cents(o.taxTotal) * kept);
      const goods = Math.round(cents(o.costTotal) * kept);
      const fee = cents(o.stripeFee);
      t.revenue += revenue;
      t.shipping += shipping;
      t.tax += tax;
      t.goods += goods;
      t.fees += fee;
      t.grand += grand;
      t.refunded += refunded;
      const d = (c: number) => c / 100;
      const items = o.items
        .map((i) => {
          const variant = [i.size, i.color].filter(Boolean).join(', ');
          return `${i.title}${variant ? ` (${variant})` : ''} × ${i.quantity}`;
        })
        .join('; ');
      sheet.push([
        o.paidAt as Date,
        cell(o.number, 'int'),
        o.customerName,
        items,
        o.status.replace(/_/g, ' ').toLowerCase(),
        money(num(o.subtotal)),
        money(num(o.discountTotal)),
        money(d(net), `${ref(5, r)}-${ref(6, r)}`),
        money(num(o.shippingTotal)),
        money(num(o.taxTotal)),
        money(num(o.grandTotal)),
        money(num(o.refundedTotal)),
        cell(
          kept,
          'pct',
          `IF(${ref(10, r)}>0,1-MIN(${ref(11, r)},${ref(10, r)})/${ref(10, r)},1)`,
        ),
        money(d(revenue), `ROUND(${ref(7, r)}*${ref(12, r)},2)`),
        money(d(shipping), `ROUND(${ref(8, r)}*${ref(12, r)},2)`),
        money(d(tax), `ROUND(${ref(9, r)}*${ref(12, r)},2)`),
        money(num(o.costTotal)),
        money(d(goods), `ROUND(${ref(16, r)}*${ref(12, r)},2)`),
        money(d(fee)),
        money(
          d(revenue + shipping - goods - fee),
          `${ref(13, r)}+${ref(14, r)}-${ref(17, r)}-${ref(18, r)}`,
        ),
        o.discountCodeText || '',
        o.id,
        o.stripePaymentIntentId || '',
      ]);
    }
    const last = sheet.rows.length;
    const range = (c: number) => col(c, DATA_START, last);
    const d = (c: number) => c / 100;
    const orderTotalRow = sheet.next;
    sheet.push([
      { v: 'Total', s: 'totalLabel' },
      cell(orders.length, 'intTotal', `COUNT(${range(1)})`),
      ...Array.from({ length: 8 }, () => ({ s: 'totalLabel' as const })),
      cell(d(t.grand), 'moneyTotal', `SUM(${range(10)})`),
      cell(
        sum(orders.map((o) => num(o.refundedTotal))),
        'moneyTotal',
        `SUM(${range(11)})`,
      ),
      { s: 'totalLabel' },
      cell(d(t.revenue), 'moneyTotal', `SUM(${range(13)})`),
      cell(d(t.shipping), 'moneyTotal', `SUM(${range(14)})`),
      cell(d(t.tax), 'moneyTotal', `SUM(${range(15)})`),
      { s: 'totalLabel' },
      cell(d(t.goods), 'moneyTotal', `SUM(${range(17)})`),
      cell(d(t.fees), 'moneyTotal', `SUM(${range(18)})`),
      cell(
        d(t.revenue + t.shipping - t.goods - t.fees),
        'moneyTotal',
        `SUM(${range(19)})`,
      ),
    ]);

    // Shop expenses — costs no order carries (production runs, packaging) —
    // and stock purchases, which reach Shop Cost through cost of goods.
    sheet.push();
    sheet.push([{ v: 'Shop expenses and stock purchases', s: 'section' }]);
    sheet.push([
      {
        v: 'Stock: an expense linked to a product bought its stock. It reaches Shop Cost as the items sell (cost of goods above), so it is not counted as an expense as well.',
        s: 'note',
      },
    ]);
    sheet.push(
      header([
        'Date',
        'Order #',
        'Category',
        'Description',
        'Recorded by',
        'Amount',
        'Counted as',
        'Stock for',
        'Expense ID',
      ]),
    );
    const expStart = sheet.next;
    if (!expenses.length)
      sheet.push([{ v: `No Shop expenses in ${year}.`, s: 'note' }]);
    for (const e of expenses) {
      sheet.push([
        e.date,
        e.order ? cell(e.order.number, 'int') : null,
        e.category.replace(/_/g, ' ').toLowerCase(),
        e.description,
        e.createdBy?.name || '',
        money(num(e.amount)),
        isStock(e) ? 'Stock' : 'Expense',
        e.products.map((p) => p.title).join(', '),
        e.id,
      ]);
    }
    const expEnd = sheet.rows.length;
    const expenseCents = sum(
      expenses.filter((e) => !isStock(e)).map((e) => cents(e.amount)),
    );
    const stockCents = sum(
      expenses.filter(isStock).map((e) => cents(e.amount)),
    );
    const countedAs = (what: string) =>
      `SUMIFS(${col(5, expStart, expEnd)},${col(6, expStart, expEnd)},${fStr(what)})`;
    const expTotalRow = sheet.next;
    sheet.push([
      { v: 'Total Shop expenses', s: 'totalLabel' },
      ...Array.from({ length: 4 }, () => ({ s: 'totalLabel' as const })),
      cell(d(expenseCents), 'moneyTotal', countedAs('Expense')),
    ]);
    sheet.push([
      'Stock bought (counted as the items sell)',
      null,
      null,
      null,
      null,
      money(d(stockCents), countedAs('Stock')),
    ]);

    // The Shop panel on the Financial Summary.
    const at = (c: number, row: number) => ref(c, row);
    const shopCost = d(t.goods + expenseCents);
    const profit = d(t.revenue + t.shipping - t.goods - t.fees - expenseCents);
    sheet.push();
    sheet.push([{ v: 'Shop totals', s: 'section' }]);
    sheet.push(header(['Line', null, null, 'Amount']));
    const lines: [string, number, string, XlsxStyle?][] = [
      ['Paid orders', orders.length, at(1, orderTotalRow), 'int'],
      [
        'Shop revenue (products, after discounts and refunds)',
        d(t.revenue),
        at(13, orderTotalRow),
      ],
      ['Shipping revenue', d(t.shipping), at(14, orderTotalRow)],
      ['Shop Cost: cost of goods', d(t.goods), at(17, orderTotalRow)],
      ['Shop Cost: Shop expenses', d(expenseCents), at(5, expTotalRow)],
      [
        'Shop Cost (goods + expenses)',
        shopCost,
        `${at(17, orderTotalRow)}+${at(5, expTotalRow)}`,
      ],
      ['Card processing fees', d(t.fees), at(18, orderTotalRow)],
      [
        'Shop profit (revenue + shipping − Shop Cost − card fees)',
        profit,
        `${at(13, orderTotalRow)}+${at(14, orderTotalRow)}-${at(17, orderTotalRow)}-${at(5, expTotalRow)}-${at(18, orderTotalRow)}`,
      ],
      [
        'Sales tax collected — held for the state, not profit or loss',
        d(t.tax),
        at(15, orderTotalRow),
      ],
    ];
    const lineRow: Record<string, number> = {};
    for (const [label, v, f, s] of lines) {
      lineRow[label] = sheet.next;
      sheet.push([label, null, null, cell(v, s ?? 'money', f)]);
    }

    const ok = reconciliation(
      sheet,
      'Reconciliation with the Financial Summary',
      [
        {
          label: 'Paid orders',
          f: at(1, orderTotalRow),
          v: orders.length,
          site: site.shop.orderCount,
          style: 'int',
        },
        {
          label: 'Shop revenue',
          f: at(13, orderTotalRow),
          v: d(t.revenue),
          site: site.shop.revenue,
        },
        {
          label: 'Shipping revenue',
          f: at(14, orderTotalRow),
          v: d(t.shipping),
          site: site.shop.shippingRevenue,
        },
        {
          label: 'Shop Cost (goods + expenses)',
          f: `${at(17, orderTotalRow)}+${at(5, expTotalRow)}`,
          v: shopCost,
          site: site.shop.cost.goods + site.shop.cost.expenses,
        },
        {
          label: 'Card processing fees',
          f: at(18, orderTotalRow),
          v: d(t.fees),
          site: site.shop.cost.processingFees,
        },
        {
          label: 'Stock bought (not counted as an expense)',
          f: at(5, expTotalRow + 1),
          v: d(stockCents),
          site: site.shop.stockPurchases,
        },
        {
          label: 'Shop profit',
          f: at(
            3,
            lineRow['Shop profit (revenue + shipping − Shop Cost − card fees)'],
          ),
          v: profit,
          site: site.shop.profit,
        },
        {
          label: 'Sales tax collected',
          f: at(15, orderTotalRow),
          v: d(t.tax),
          site: site.shop.salesTaxCollected,
        },
        {
          label: 'Customer payments received',
          f: at(10, orderTotalRow),
          v: d(t.grand),
          site: site.shop.paymentsReceived,
        },
        {
          label: 'Refunds paid',
          f: `SUMPRODUCT((${range(11)}<${range(10)})*${range(11)}+(${range(11)}>=${range(10)})*${range(10)})`,
          v: d(t.refunded),
          site: site.shop.refundsPaid,
        },
      ],
    );

    return {
      ok,
      sheet: {
        name: sheet.name,
        rows: sheet.rows,
        widths: [
          11, 9, 24, 44, 14, 13, 12, 13, 13, 12, 13, 12, 10, 13, 13, 14, 13, 13,
          13, 13, 14, 38, 30,
        ],
        freezeBelowRow: DATA_START,
        autoFilter: `A${HEADER_ROW}:W${last}`,
      } satisfies XlsxSheet,
    };
  }

  // ───────────────────────────────────────────── General Business Expenses

  private async expensesTab(
    year: number,
    inYear: { gte: Date; lte: Date },
    site: Awaited<ReturnType<FinancialService['getFinancialOverview']>>,
    note: (s: string) => string,
  ) {
    // The website's rule: each charge counts in the month it falls due, from
    // the expense's date, and a year in progress runs to the current month.
    const months = expenseMonthsOfYear(year);
    const operating = (
      await this.prisma.overheadExpense.findMany({
        where: { entryType: 'EXPENSE' },
      })
    ).filter((e) => expenseRunsIn(e, months));
    const dateOf = expenseStartOf;
    operating.sort((a, b) => dateOf(a).getTime() - dateOf(b).getTime());
    // Money between the owner and the company, dated within the year.
    const nonOperating = (
      await this.prisma.overheadExpense.findMany({
        where: { entryType: { not: 'EXPENSE' } },
      })
    )
      .filter((e) => {
        const d = dateOf(e);
        return d >= inYear.gte && d <= inYear.lte;
      })
      .sort((a, b) => dateOf(a).getTime() - dateOf(b).getTime());

    const frequencyLabel = (f: string) =>
      ({
        monthly: 'Monthly',
        'semi-annually': 'Semi-annually',
        yearly: 'Yearly',
        'one-time': 'One-time',
      })[f] ?? f;
    const entryLabel: Record<string, string> = {
      OWNER_CONTRIBUTION: 'Owner contribution',
      LOAN: 'Loan',
      TRANSFER: 'Transfer',
    };

    const sheet = new Sheet(TAB.expenses);
    titleRows(
      sheet,
      year,
      note(
        `operating expenses, each charge counted in the month it falls due from the expense's date (one-time once, yearly once a year, monthly every month)${months.length < 12 ? ', through the current month' : ''}, as the Financial Summary counts them. Owner contributions, loans and transfers are listed separately and are not expenses.`,
      ),
    );
    // A Date · B Vendor · C Description · D Category · E Frequency · F Amount ·
    // G Charges this year · H Counted this year · I Payment method · J Status ·
    // K Paid personally · L Receipt · M Notes · N Recorded on · O Expense ID
    sheet.push(
      header([
        'Date',
        'Vendor',
        'Description',
        'Category',
        'Frequency',
        'Amount',
        `Charges in ${year}`,
        'Counted this year',
        'Payment method',
        'Status',
        'Paid personally',
        'Receipt',
        'Notes',
        'Recorded on',
        'Expense ID',
      ]),
    );
    if (!operating.length)
      sheet.push([{ v: `No operating expenses for ${year}.`, s: 'note' }]);
    const counted = (e: (typeof operating)[number]) => expenseCostIn(e, months);
    for (const e of operating) {
      const r = sheet.next;
      const times = expenseChargesIn(e, months);
      sheet.push([
        dateOf(e),
        e.vendor || '',
        e.name,
        e.category,
        frequencyLabel(e.frequency),
        money(num(e.amount)),
        cell(times, 'int'),
        money(counted(e), `${ref(5, r)}*${ref(6, r)}`),
        e.paymentMethod || '',
        e.paymentStatus === 'UNPAID' ? 'Unpaid' : 'Paid',
        e.paidPersonally ? 'Yes' : 'No',
        this.receiptLink(e)
          ? {
              v: e.receiptFileName || 'View receipt',
              s: 'link',
              link: this.receiptLink(e)!,
            }
          : '',
        [
          e.notes,
          times ? '' : `Not yet charged in ${year}: next charge falls later.`,
        ]
          .filter(Boolean)
          .join(' '),
        e.createdAt,
        e.id,
      ]);
    }
    const last = sheet.rows.length;
    const range = (c: number) => col(c, DATA_START, last);
    const annual = sum(operating.map(counted));
    const totalRow = sheet.next;
    sheet.push([
      { v: 'Total', s: 'totalLabel' },
      ...Array.from({ length: 6 }, () => ({ s: 'totalLabel' as const })),
      cell(annual, 'moneyTotal', `SUM(${range(7)})`),
    ]);

    // By category.
    sheet.push();
    sheet.push([{ v: 'By category', s: 'section' }]);
    sheet.push(
      header([
        'Category',
        null,
        null,
        'Counted this year',
        'Financial Summary',
        'Difference',
        'Result',
      ]),
    );
    const categories = [...new Set(operating.map((e) => e.category))].sort();
    let categoriesOk = true;
    for (const c of categories) {
      const r = sheet.next;
      const v = sum(operating.filter((e) => e.category === c).map(counted));
      const siteV = site.overhead.categoryBreakdown[c] ?? 0;
      const ok = Math.abs(v - siteV) < 0.005;
      categoriesOk &&= ok;
      sheet.push([
        c,
        null,
        null,
        money(v, `SUMIFS(${range(7)},${range(3)},${ref(0, r)})`),
        money(siteV),
        money(v - siteV, `${ref(3, r)}-${ref(4, r)}`),
        {
          v: ok ? OK : DIFFERS,
          f: `IF(ABS(${ref(5, r)})<0.005,${fStr(OK)},${fStr(DIFFERS)})`,
          s: ok ? 'good' : 'bad',
        },
      ]);
    }

    // Payables and owner-paid.
    sheet.push();
    sheet.push([{ v: 'Of which', s: 'section' }]);
    sheet.push(header(['Line', null, null, 'Counted this year']));
    sheet.push([
      'Unpaid (still owed to vendors)',
      null,
      null,
      money(
        sum(operating.filter((e) => e.paymentStatus === 'UNPAID').map(counted)),
        `SUMIFS(${range(7)},${range(9)},${fStr('Unpaid')})`,
      ),
    ]);
    sheet.push([
      'Paid personally by the owner (owed back to them)',
      null,
      null,
      money(
        sum(operating.filter((e) => e.paidPersonally).map(counted)),
        `SUMIFS(${range(7)},${range(10)},${fStr('Yes')})`,
      ),
    ]);

    // Owner contributions, loans and transfers.
    sheet.push();
    sheet.push([
      {
        v: 'Owner contributions, loans and transfers — not expenses',
        s: 'section',
      },
    ]);
    sheet.push(
      header([
        'Date',
        'Type',
        'Description',
        'Counterparty',
        'Payment method',
        'Amount',
        'Notes',
        null,
        null,
        null,
        null,
        'Receipt',
        null,
        'Recorded on',
        'Entry ID',
      ]),
    );
    const nonStart = sheet.next;
    if (!nonOperating.length)
      sheet.push([{ v: `None recorded in ${year}.`, s: 'note' }]);
    for (const e of nonOperating) {
      sheet.push([
        dateOf(e),
        entryLabel[e.entryType] ?? e.entryType,
        e.name,
        e.vendor || '',
        e.paymentMethod || '',
        money(num(e.amount)),
        e.notes || '',
        null,
        null,
        null,
        null,
        this.receiptLink(e)
          ? {
              v: e.receiptFileName || 'View receipt',
              s: 'link',
              link: this.receiptLink(e)!,
            }
          : '',
        null,
        e.createdAt,
        e.id,
      ]);
    }
    const nonEnd = sheet.rows.length;
    sheet.push();
    sheet.push(header(['Type', null, null, 'Total']));
    for (const [type, label] of Object.entries(entryLabel)) {
      const r = sheet.next;
      sheet.push([
        label,
        null,
        null,
        money(
          sum(
            nonOperating
              .filter((e) => e.entryType === type)
              .map((e) => num(e.amount)),
          ),
          `SUMIFS(${col(5, nonStart, nonEnd)},${col(1, nonStart, nonEnd)},${ref(0, r)})`,
        ),
      ]);
    }

    const ok =
      reconciliation(sheet, 'Reconciliation with the Financial Summary', [
        {
          label: `Operating expenses charged in ${year}`,
          f: ref(7, totalRow),
          v: annual,
          site: site.overhead.expenses,
        },
        {
          label: 'Overhead total',
          f: ref(7, totalRow),
          v: annual,
          site: site.overhead.total,
        },
        {
          label: 'Expenses counted',
          f: `COUNTIFS(${range(6)},">=0")`,
          v: operating.length,
          site: site.overhead.expenseCount,
          style: 'int',
        },
      ]) && categoriesOk;

    return {
      ok,
      sheet: {
        name: sheet.name,
        rows: sheet.rows,
        widths: [11, 22, 36, 18, 14, 13, 10, 15, 16, 10, 10, 26, 40, 12, 38],
        freezeBelowRow: DATA_START,
        autoFilter: `A${HEADER_ROW}:O${last}`,
      } satisfies XlsxSheet,
    };
  }
}

// ───────────────────────────────────────────── Contract year share
// Copied rule for rule from getFinancialOverview's yearShareOf, which is a
// closure there. The Project Financials reconciliation is what proves the two
// still agree.

function startOfDayMs(d: Date) {
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

function yearShare(
  startedAt: Date | null,
  completedAt: Date | null,
  createdAt: Date,
  yearStart: Date,
  yearEnd: Date,
  todayMs: number,
): number {
  const days = (a: number, b: number) => Math.round((b - a) / MS_PER_DAY) + 1;
  const spanStart = startOfDayMs(startedAt || createdAt);
  const spanEnd = Math.max(
    spanStart,
    completedAt ? startOfDayMs(completedAt) : todayMs,
  );
  const total = days(spanStart, spanEnd);
  const oStart = Math.max(spanStart, startOfDayMs(yearStart));
  const oEnd = Math.min(spanEnd, startOfDayMs(yearEnd));
  if (oEnd < oStart) return 0;
  return total > 0 ? days(oStart, oEnd) / total : 0;
}
