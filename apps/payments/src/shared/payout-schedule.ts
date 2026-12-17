const hourMs = 3_600_000;
const dayMs = 24 * hourMs;
const manilaOffsetMs = 8 * hourMs;
const payoutGeneratedHour = 9;

export function parsePayoutWeekdays(raw: string | undefined): ReadonlySet<number> {
  const days = (raw ?? '').split(',').map(day => day.trim()).filter(Boolean).map(Number);
  if (days.some(day => !Number.isInteger(day) || day < 1 || day > 7)) {
    throw new Error('PAYMONGO_PAYOUT_WEEKDAYS must list ISO weekdays from 1 to 7');
  }
  return new Set(days);
}

export const payoutWeekdays = parsePayoutWeekdays(process.env.PAYMONGO_PAYOUT_WEEKDAYS);

export function expectedDepositAt(availableAt: Date | string | null, weekdays: ReadonlySet<number>): string | null {
  if (availableAt === null || weekdays.size === 0) return null;
  const available = new Date(availableAt).getTime();
  if (!Number.isFinite(available)) return null;
  const manilaMidnight = Math.floor((available + manilaOffsetMs) / dayMs) * dayMs;
  for (let offset = 0; offset <= 7; offset++) {
    const day = manilaMidnight + offset * dayMs;
    const isoWeekday = ((new Date(day).getUTCDay() + 6) % 7) + 1;
    const generatedAt = day + payoutGeneratedHour * hourMs - manilaOffsetMs;
    if (generatedAt > available && weekdays.has(isoWeekday)) return new Date(generatedAt).toISOString();
  }
  return null;
}
