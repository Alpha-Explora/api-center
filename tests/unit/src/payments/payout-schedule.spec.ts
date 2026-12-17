import { expectedDepositAt, parsePayoutWeekdays } from '../../../../apps/payments/src/shared/payout-schedule';

const tuesdayAndFriday = parsePayoutWeekdays('2, 5');

describe('expected PayMongo deposit from the configured payout weekdays', () => {
  it('estimates the next payout day at 9 AM Manila after the payment clears', () => {
    expect(expectedDepositAt('2026-12-17T09:00:00Z', tuesdayAndFriday)).toBe('2026-12-18T01:00:00.000Z');
    expect(expectedDepositAt('2026-11-25T09:00:00Z', tuesdayAndFriday)).toBe('2026-11-27T01:00:00.000Z');
    expect(expectedDepositAt('2026-12-21T09:00:00Z', tuesdayAndFriday)).toBe('2026-12-22T01:00:00.000Z');
  });

  it('uses the same payout day only when the payment clears before 9 AM Manila', () => {
    expect(expectedDepositAt('2026-12-18T00:00:00Z', tuesdayAndFriday)).toBe('2026-12-18T01:00:00.000Z');
    expect(expectedDepositAt('2026-12-18T01:00:00Z', tuesdayAndFriday)).toBe('2026-12-22T01:00:00.000Z');
  });

  it('estimates the next banking day on a daily schedule', () => {
    expect(expectedDepositAt('2026-12-18T09:00:00Z', parsePayoutWeekdays('1,2,3,4,5'))).toBe('2026-12-21T01:00:00.000Z');
  });

  it('returns no estimate without a schedule or a clearing time', () => {
    expect(expectedDepositAt('2026-12-17T09:00:00Z', parsePayoutWeekdays(undefined))).toBeNull();
    expect(expectedDepositAt(null, tuesdayAndFriday)).toBeNull();
    expect(expectedDepositAt(new Date(Number.NaN), tuesdayAndFriday)).toBeNull();
  });

  it('rejects weekdays outside ISO 1 to 7', () => {
    expect(() => parsePayoutWeekdays('0,5')).toThrow('PAYMONGO_PAYOUT_WEEKDAYS');
    expect(() => parsePayoutWeekdays('fri')).toThrow('PAYMONGO_PAYOUT_WEEKDAYS');
  });
});
