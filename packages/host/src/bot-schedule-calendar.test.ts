import { describe, expect, it } from "vitest";
import {
  buildExpressionFromPreset,
  classifyRecurringExpression,
  isKnownTimeZone,
  latestScheduleOccurrenceAtOrBefore,
  nextScheduleOccurrenceAfter,
  resolveDefaultTimeZone,
  validateRecurringExpression,
} from "./bot-schedule-calendar.js";

describe("bot-schedule-calendar (ADR-0118 BOT-SCHED-01)", () => {
  it("validates IANA timezones and resolves default timezone", () => {
    expect(isKnownTimeZone("UTC")).toBe(true);
    expect(isKnownTimeZone("Asia/Shanghai")).toBe(true);
    expect(isKnownTimeZone("America/Los_Angeles")).toBe(true);
    expect(isKnownTimeZone("America/New_York")).toBe(true);
    expect(isKnownTimeZone("")).toBe(false);
    expect(isKnownTimeZone("Mars/Olympus_Mons")).toBe(false);
    expect(isKnownTimeZone(resolveDefaultTimeZone())).toBe(true);
  });

  it("builds and classifies preset expressions across Cron and RRULE", () => {
    expect(buildExpressionFromPreset({ preset: "hourly", minute: 15 })).toBe("15 * * * *");
    expect(buildExpressionFromPreset({ preset: "daily", hour: 9, minute: 30 })).toBe("30 9 * * *");
    expect(buildExpressionFromPreset({ preset: "weekdays", hour: 10, minute: 0 })).toBe("0 10 * * 1-5");
    expect(buildExpressionFromPreset({ preset: "weekly", hour: 18, minute: 45, dayOfWeek: 5 })).toBe("45 18 * * 5");
    expect(buildExpressionFromPreset({ preset: "weekly", hour: 8, minute: 0, dayOfWeek: 7 })).toBe("0 8 * * 0");

    expect(classifyRecurringExpression("15 * * * *")).toEqual({ preset: "hourly", minute: 15 });
    expect(classifyRecurringExpression("30 9 * * *")).toEqual({ preset: "daily", hour: 9, minute: 30 });
    expect(classifyRecurringExpression("0 10 * * MON-FRI")).toEqual({ preset: "weekdays", hour: 10, minute: 0 });
    expect(classifyRecurringExpression("45 18 * * FRI")).toEqual({
      preset: "weekly",
      hour: 18,
      minute: 45,
      dayOfWeek: 5,
    });
    expect(classifyRecurringExpression("0 8 * * 7")).toEqual({
      preset: "weekly",
      hour: 8,
      minute: 0,
      dayOfWeek: 0,
    });
    expect(classifyRecurringExpression("*/15 9-18 * * 1-5")).toEqual({ preset: "custom" });

    // RRULE classification + ignored no-op parameters
    expect(classifyRecurringExpression("FREQ=HOURLY;BYMINUTE=20;INTERVAL=1;BYSECOND=0")).toEqual({
      preset: "hourly",
      minute: 20,
    });
    expect(classifyRecurringExpression("RRULE:FREQ=DAILY;BYHOUR=8;BYMINUTE=5;WKST=MO")).toEqual({
      preset: "daily",
      hour: 8,
      minute: 5,
    });
    expect(classifyRecurringExpression("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0")).toEqual({
      preset: "weekdays",
      hour: 9,
      minute: 0,
    });
    expect(classifyRecurringExpression("FREQ=WEEKLY;BYDAY=SU;BYHOUR=21;BYMINUTE=15")).toEqual({
      preset: "weekly",
      hour: 21,
      minute: 15,
      dayOfWeek: 0,
    });
    expect(classifyRecurringExpression("FREQ=WEEKLY;BYDAY=MO,WE,FR;BYHOUR=9;BYMINUTE=0")).toEqual({
      preset: "custom",
    });
  });

  it("parses POSIX/vixie Cron features and rejects impossible dates & unsupported RRULE keys", () => {
    // Valid Cron & leap-day Feb 29
    expect(validateRecurringExpression("0 9 29 FEB *")).toEqual({ ok: true });
    expect(validateRecurringExpression("15/20 0-23/2 * JAN-DEC SUN,WED,7")).toEqual({ ok: true });

    // Impossible calendar dates
    expect(validateRecurringExpression("0 9 31 2 *").ok).toBe(false);
    expect(validateRecurringExpression("0 9 30 FEB *").ok).toBe(false);
    expect(validateRecurringExpression("0 9 31 APR,JUN,SEP,NOV *").ok).toBe(false);

    // Invalid Cron syntax / oversized step / non-decimal
    expect(validateRecurringExpression("0 9 * *").ok).toBe(false);
    expect(validateRecurringExpression("0 9 * * * *").ok).toBe(false);
    expect(validateRecurringExpression("*/61 * * * *").ok).toBe(false);
    expect(validateRecurringExpression("0 0 * * */8").ok).toBe(false);
    expect(validateRecurringExpression("0x10 9 * * *").ok).toBe(false);

    // Unsupported RRULE keys
    expect(validateRecurringExpression("FREQ=DAILY;INTERVAL=2;BYHOUR=9;BYMINUTE=0").ok).toBe(false);
    expect(validateRecurringExpression("FREQ=DAILY;COUNT=5;BYHOUR=9;BYMINUTE=0").ok).toBe(false);
    expect(validateRecurringExpression("FREQ=MONTHLY;BYHOUR=9;BYMINUTE=0").ok).toBe(false);
    expect(validateRecurringExpression("FREQ=HOURLY;BYHOUR=9;BYMINUTE=0").ok).toBe(false);
    expect(validateRecurringExpression("FREQ=WEEKLY;BYDAY=1MO;BYHOUR=9;BYMINUTE=0").ok).toBe(false);
  });

  it("handles open-ended N/step and lexical star restriction (DOM/DOW OR vs AND)", () => {
    const start = Date.parse("2026-12-18T00:00:00Z"); // Friday, Dec 18, 2026
    // Open-ended `10/20 * * * *` -> :10, :30, :50 (never wraps to :00)
    const t1 = nextScheduleOccurrenceAfter("10/20 * * * *", start, start, "UTC");
    expect(new Date(t1).toISOString()).toBe("2026-12-18T00:10:00.000Z");
    const t2 = nextScheduleOccurrenceAfter("10/20 * * * *", start, t1, "UTC");
    expect(new Date(t2).toISOString()).toBe("2026-12-18T00:30:00.000Z");
    const t3 = nextScheduleOccurrenceAfter("10/20 * * * *", start, t2, "UTC");
    expect(new Date(t3).toISOString()).toBe("2026-12-18T00:50:00.000Z");
    const t4 = nextScheduleOccurrenceAfter("10/20 * * * *", start, t3, "UTC");
    expect(new Date(t4).toISOString()).toBe("2026-12-18T01:10:00.000Z");

    // Both DOM (`15`) and DOW (`FRI`) restricted -> OR semantics:
    // Friday Dec 18 matches DOW=FRI even though DOM != 15!
    const anchor = Date.parse("2026-12-18T08:00:00Z");
    const orNext = nextScheduleOccurrenceAfter("0 9 15 * FRI", anchor, anchor, "UTC");
    expect(new Date(orNext).toISOString()).toBe("2026-12-18T09:00:00.000Z");

    // `*/2` has leading `*`, so DOM is NOT restricted -> AND semantics (`day % 2 === 1 && FRI`):
    // Dec 18 is Friday (even day 18 -> skipped!), Dec 25 is Friday (odd day 25 -> matches!)
    const andNext = nextScheduleOccurrenceAfter("0 9 */2 * FRI", anchor, anchor, "UTC");
    expect(new Date(andNext).toISOString()).toBe("2026-12-25T09:00:00.000Z");
  });

  it("evaluates wall-clock schedules in explicit IANA timezone and handles DST spring-forward & fall-back cleanly", () => {
    // Asia/Shanghai (UTC+8): 09:00 CST = 01:00 UTC
    const shAnchor = Date.parse("2026-12-18T00:30:00Z");
    const shNext = nextScheduleOccurrenceAfter("0 9 * * *", shAnchor, shAnchor, "Asia/Shanghai");
    expect(new Date(shNext).toISOString()).toBe("2026-12-18T01:00:00.000Z");

    // DST Spring-Forward in America/New_York: Sunday 2026-03-08 02:00 EST jumps to 03:00 EDT (07:00 UTC).
    // A 02:30 daily schedule advances cleanly across the skipped hour (07:30 UTC / 03:30 EDT) once,
    // then next day fires at 2026-03-09 02:30 EDT (06:30 UTC).
    const springAnchor = Date.parse("2026-03-08T05:00:00Z"); // 00:00 EST
    const springFirst = nextScheduleOccurrenceAfter("30 2 * * *", springAnchor, springAnchor, "America/New_York");
    expect(new Date(springFirst).toISOString()).toBe("2026-03-08T07:30:00.000Z");
    const springSecond = nextScheduleOccurrenceAfter("30 2 * * *", springAnchor, springFirst, "America/New_York");
    expect(new Date(springSecond).toISOString()).toBe("2026-03-09T06:30:00.000Z");

    // DST Fall-Back in America/New_York: Sunday 2026-11-01 01:00-01:59 repeats twice:
    // First pass: 01:30 EDT = 05:30 UTC; second pass: 01:30 EST = 06:30 UTC.
    // Fixed-time daily schedule fires ONCE on the first pass (05:30 UTC) and next fires Monday 2026-11-02 01:30 EST (06:30 UTC).
    const fallAnchor = Date.parse("2026-11-01T04:00:00Z"); // 00:00 EDT
    const fallFirst = nextScheduleOccurrenceAfter("30 1 * * *", fallAnchor, fallAnchor, "America/New_York");
    expect(new Date(fallFirst).toISOString()).toBe("2026-11-01T05:30:00.000Z");
    const fallSecond = nextScheduleOccurrenceAfter("30 1 * * *", fallAnchor, fallFirst, "America/New_York");
    expect(new Date(fallSecond).toISOString()).toBe("2026-11-02T06:30:00.000Z");

    // latestScheduleOccurrenceAtOrBefore during the second pass (06:45 UTC on Nov 1) resolves to the 05:30 UTC pass
    const latestDuringFall = latestScheduleOccurrenceAtOrBefore(
      "30 1 * * *",
      fallAnchor,
      Date.parse("2026-11-01T06:45:00Z"),
      "America/New_York",
    );
    expect(latestDuringFall).toBe(fallFirst);

    // Android/JVM GMT±HH:MM & UTC±HH:MM offset timezone normalization
    expect(isKnownTimeZone("GMT+00:00")).toBe(true);
    expect(isKnownTimeZone("GMT+08:00")).toBe(true);
    expect(isKnownTimeZone("UTC-08:00")).toBe(true);
    const gmt8Next = nextScheduleOccurrenceAfter("0 9 * * *", shAnchor, shAnchor, "GMT+08:00");
    expect(new Date(gmt8Next).toISOString()).toBe("2026-12-18T01:00:00.000Z");
  });
});
