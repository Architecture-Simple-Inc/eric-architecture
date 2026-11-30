import {
  expenseChargesIn,
  expenseCostIn,
  expenseMonthsOfYear,
  expenseMonthsSince,
  expenseRunsIn,
} from './financial.service';

// Local-time dates, as the API stores an expense's date (noon on the day).
const day = (y: number, m: number, d: number) => new Date(y, m - 1, d, 12);
const expense = (frequency: string, date: Date, amount = 100) => ({
  amount,
  frequency,
  expenseDate: date,
  createdAt: day(2026, 1, 1),
});

const NOW = day(2026, 11, 29);
const year2026 = expenseMonthsOfYear(2026, NOW); // Jan–Nov: the year in progress
const year2027 = expenseMonthsOfYear(2027, day(2028, 3, 1)); // a closed year

describe('expense months', () => {
  it('stops the year in progress at the current month', () => {
    expect(year2026).toHaveLength(11);
    expect(year2026[10]).toEqual({ year: 2026, month: 10 });
    expect(expenseMonthsOfYear(2025, NOW)).toHaveLength(12);
    expect(expenseMonthsOfYear(2027, NOW)).toHaveLength(0);
  });

  it('counts a one-time expense in its own year only', () => {
    const machine = expense('one-time', day(2026, 4, 30), 5000);
    expect(expenseCostIn(machine, year2026)).toBe(5000);
    expect(expenseCostIn(machine, year2027)).toBe(0);
    expect(expenseRunsIn(machine, year2027)).toBe(false);
  });

  it('counts a yearly expense once a year, from its month', () => {
    const revit = expense('yearly', day(2026, 5, 30), 1200);
    expect(expenseChargesIn(revit, year2026)).toBe(1);
    expect(expenseChargesIn(revit, year2027)).toBe(1);
    // Before the renewal month it is still a running expense, not yet charged.
    const early2027 = expenseMonthsOfYear(2027, day(2027, 3, 15));
    expect(expenseChargesIn(revit, early2027)).toBe(0);
    expect(expenseRunsIn(revit, early2027)).toBe(true);
  });

  it('counts a monthly expense only from the month it started', () => {
    const water = expense('monthly', day(2026, 8, 8), 150);
    expect(expenseChargesIn(water, year2026)).toBe(4); // Aug–Nov
    expect(expenseCostIn(water, year2026)).toBe(600);
    expect(expenseChargesIn(water, year2027)).toBe(12);
    expect(expenseRunsIn(water, expenseMonthsOfYear(2025, NOW))).toBe(false);
  });

  it('counts a semi-annual expense every sixth month', () => {
    const legacy = expense('semi-annually', day(2025, 3, 1));
    expect(expenseChargesIn(legacy, expenseMonthsOfYear(2025, NOW))).toBe(2); // Mar, Sep
    expect(expenseChargesIn(legacy, year2026)).toBe(2);
  });

  it('falls back to the day it was entered when an expense has no date', () => {
    const undated = {
      ...expense('monthly', day(2026, 1, 1)),
      expenseDate: null,
    };
    undated.createdAt = day(2026, 10, 3);
    expect(expenseChargesIn(undated, year2026)).toBe(2); // Oct, Nov
  });

  it('ignores an unrecognised frequency', () => {
    const odd = expense('weekly', day(2026, 1, 1));
    expect(expenseCostIn(odd, year2026)).toBe(0);
    expect(expenseRunsIn(odd, year2026)).toBe(false);
  });

  it('spans every month from the earliest expense for all time', () => {
    const months = expenseMonthsSince(
      [
        expense('monthly', day(2026, 8, 8)),
        expense('one-time', day(2025, 11, 2)),
      ],
      NOW,
    );
    expect(months[0]).toEqual({ year: 2025, month: 10 });
    expect(months).toHaveLength(13); // Nov 2025 – Nov 2026
  });
});
