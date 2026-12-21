/**
 * ADR-0118 (BOT-SCHED-01): Zero-dependency 5-field POSIX/vixie Cron + RFC 5545 RRULE subset
 * and IANA timezone wall-clock calendar with quarter-hour offset caching and deterministic DST handling.
 */

export type RecurringSchedulePreset = "hourly" | "daily" | "weekdays" | "weekly";
export type ClassifiedRecurringPreset = RecurringSchedulePreset | "custom";

export interface RecurringScheduleClassification {
  preset: ClassifiedRecurringPreset;
  hour?: number;
  minute?: number;
  dayOfWeek?: number;
}

export type ScheduleValidationResult =
  | { ok: true }
  | { ok: false; error: string };

export interface ScheduleWallTime {
  year: number;
  month: number;
  day: number;
  weekday: number;
  hour: number;
  minute: number;
}

export interface ScheduleCalendar {
  fields(timestamp: number): ScheduleWallTime;
  startOfDay(timestamp: number): number;
  /** Steps by calendar days (not 24h) so DST 23h/25h days stay aligned to midnight. */
  addDays(day: number, days: number): number;
  atTime(day: number, hour: number, minute: number): number;
}

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const OFFSET_BUCKET_MS = 15 * MINUTE_MS;
const OFFSET_CACHE_SIZE = 1024;
const CALENDAR_CACHE_SIZE = 64;
/** Feb 29 can span 8 years across non-leap century boundaries (e.g. 2096 -> 2104). */
const CRON_SCAN_DAYS = 9 * 366;
const CRON_SCAN_MINUTES = CRON_SCAN_DAYS * 24 * 60;
const MAX_EXPRESSION_LENGTH = 512;

export const MONTH_NAMES: Readonly<Record<string, number>> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

export const DAY_NAMES: Readonly<Record<string, number>> = {
  SU: 0,
  MO: 1,
  TU: 2,
  WE: 3,
  TH: 4,
  FR: 5,
  SA: 6,
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const DAY_CODES = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"] as const;
const WEEKDAY_CODES = ["MO", "TU", "WE", "TH", "FR"] as const;

const RRULE_PARTS_BY_FREQ = {
  HOURLY: ["FREQ", "BYMINUTE"],
  DAILY: ["FREQ", "BYHOUR", "BYMINUTE"],
  WEEKLY: ["FREQ", "BYDAY", "BYHOUR", "BYMINUTE"],
} as const;

const NO_OP_RRULE_PARTS = new Set<string>([
  "INTERVAL=1",
  "BYSECOND=0",
  ...DAY_CODES.map((day) => `WKST=${day}`),
]);

export type ParsedCron = {
  kind: "cron";
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  dayOfMonthRestricted: boolean;
  dayOfWeekRestricted: boolean;
  /** Neither minute nor hour contains a `*` term: resolves wall-clock instants cleanly across DST. */
  fixedTime: boolean;
};

export type ParsedRrule = {
  kind: "rrule";
  freq: "HOURLY" | "DAILY" | "WEEKLY";
  byDay: string[];
  byHour: number;
  byMinute: number;
};

export type ParsedRecurringSchedule = ParsedCron | ParsedRrule;

const calendarCache = new Map<string, ScheduleCalendar>();

export function normalizeTimeZone(raw: string): string {
  const trimmed = raw.trim();
  const offsetMatch = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/i.exec(trimmed);
  if (offsetMatch) {
    const sign = offsetMatch[1]!;
    const hh = Number(offsetMatch[2]);
    const mm = offsetMatch[3] !== undefined ? Number(offsetMatch[3]) : 0;
    if (hh === 0 && mm === 0) return "UTC";
    if (hh <= 23 && mm <= 59) {
      return `${sign}${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
    }
  }
  return trimmed;
}

export function isKnownTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== "string") return false;
  const normalized = normalizeTimeZone(timeZone);
  if (!normalized || normalized.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: normalized });
    return true;
  } catch {
    return false;
  }
}

export function resolveDefaultTimeZone(): string {
  try {
    const resolved = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (resolved && isKnownTimeZone(resolved)) {
      return resolved;
    }
  } catch {
    // Fallback to UTC
  }
  return "UTC";
}

function createZonedCalendar(timeZone: string): ScheduleCalendar {
  const format = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  });
  const offsets = new Map<number, number>();

  const offsetAt = (timestamp: number): number => {
    const bucket = Math.floor(timestamp / OFFSET_BUCKET_MS);
    let offset = offsets.get(bucket);
    if (offset === undefined) {
      const bucketTs = bucket * OFFSET_BUCKET_MS;
      let year = 1970;
      let month = 1;
      let day = 1;
      let hour = 0;
      let minute = 0;
      for (const part of format.formatToParts(bucketTs)) {
        if (part.type === "year") year = Number(part.value);
        else if (part.type === "month") month = Number(part.value);
        else if (part.type === "day") day = Number(part.value);
        else if (part.type === "hour") hour = Number(part.value) % 24;
        else if (part.type === "minute") minute = Number(part.value);
      }
      const wall = Date.UTC(year, month - 1, day, hour, minute);
      offset = wall - bucketTs;
      if (offsets.size >= OFFSET_CACHE_SIZE) {
        offsets.clear();
      }
      offsets.set(bucket, offset);
    }
    return offset;
  };

  const wallOf = (timestamp: number): Date => new Date(timestamp + offsetAt(timestamp));

  // Skipped spring-forward time advances across the gap; repeated fall-back time fires on first pass.
  const instantOf = (wall: number): number => {
    const before = offsetAt(wall - DAY_MS);
    const after = offsetAt(wall + DAY_MS);
    const early = wall - before;
    const late = wall - after;
    const earlyFits = offsetAt(early) === before;
    const lateFits = offsetAt(late) === after;
    if (earlyFits && lateFits) {
      return Math.min(early, late);
    }
    return lateFits && !earlyFits ? late : early;
  };

  const wallMidnight = (timestamp: number): number => {
    const wall = timestamp + offsetAt(timestamp);
    return wall - (((wall % DAY_MS) + DAY_MS) % DAY_MS);
  };

  return {
    fields: (timestamp) => {
      const wall = wallOf(timestamp);
      return {
        year: wall.getUTCFullYear(),
        month: wall.getUTCMonth() + 1,
        day: wall.getUTCDate(),
        weekday: wall.getUTCDay(),
        hour: wall.getUTCHours(),
        minute: wall.getUTCMinutes(),
      };
    },
    startOfDay: (timestamp) => instantOf(wallMidnight(timestamp)),
    addDays: (day, days) => instantOf(wallMidnight(day) + days * DAY_MS),
    atTime: (day, hour, minute) =>
      instantOf(wallMidnight(day) + hour * 60 * MINUTE_MS + minute * MINUTE_MS),
  };
}

export function getScheduleCalendar(timeZone?: string): ScheduleCalendar {
  const effective =
    timeZone && isKnownTimeZone(timeZone) ? normalizeTimeZone(timeZone) : resolveDefaultTimeZone();
  let cached = calendarCache.get(effective);
  if (!cached) {
    if (calendarCache.size >= CALENDAR_CACHE_SIZE) {
      calendarCache.clear();
    }
    cached = createZonedCalendar(effective);
    calendarCache.set(effective, cached);
  }
  return cached;
}

function parseStrictDecimal(value: string): number {
  return /^\d+$/.test(value) ? Number(value) : Number.NaN;
}

function parseCronToken(
  value: string,
  names: Readonly<Record<string, number>> | undefined,
  fieldLabel: string,
): number {
  const normalized = value.toUpperCase();
  const named = names?.[normalized];
  const parsed = named ?? parseStrictDecimal(normalized);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Cron ${fieldLabel} 字段取值无效: "${value}"`);
  }
  return parsed;
}

export function isCronFieldRestricted(field: string): boolean {
  return !field.split(",").some((term) => term.split("/")[0]!.trim() === "*");
}

export function parseCronField(args: {
  value: string;
  min: number;
  max: number;
  field: string;
  names?: Readonly<Record<string, number>>;
  normalize?: (value: number) => number;
  distinctValueCount?: number;
}): Set<number> {
  const result = new Set<number>();
  for (const rawPart of args.value.split(",")) {
    const part = rawPart.trim();
    if (!part) {
      throw new Error(`Cron ${args.field} 字段存在空项`);
    }
    const stepParts = part.split("/");
    if (stepParts.length > 2) {
      throw new Error(`Cron ${args.field} 字段步进语法无效: "${part}"`);
    }
    const [rangePart, stepPart] = stepParts;
    if (!rangePart) {
      throw new Error(`Cron ${args.field} 字段范围无效: "${part}"`);
    }
    const step = stepPart === undefined ? 1 : parseStrictDecimal(stepPart);
    const domainSize = args.distinctValueCount ?? args.max - args.min + 1;
    if (!Number.isInteger(step) || step < 1 || step > domainSize) {
      throw new Error(`Cron ${args.field} 字段步进值须在 1 到 ${domainSize} 之间`);
    }

    let start: number;
    let end: number;
    if (rangePart === "*") {
      start = args.min;
      end = args.max;
    } else if (rangePart.includes("-")) {
      const rangeParts = rangePart.split("-");
      if (rangeParts.length !== 2 || !rangeParts[0] || !rangeParts[1]) {
        throw new Error(`Cron ${args.field} 字段区间语法无效: "${rangePart}"`);
      }
      start = parseCronToken(rangeParts[0], args.names, args.field);
      end = parseCronToken(rangeParts[1], args.names, args.field);
    } else {
      start = parseCronToken(rangePart, args.names, args.field);
      // POSIX/vixie open-ended `N/step` -> `N-max/step`; bare `N` is only itself.
      end = stepPart === undefined ? start : args.max;
    }

    const normalizedStart = args.normalize ? args.normalize(start) : start;
    const normalizedEnd = args.normalize ? args.normalize(end) : end;
    if (
      start < args.min ||
      start > args.max ||
      end < args.min ||
      end > args.max ||
      normalizedStart < args.min ||
      normalizedStart > args.max ||
      normalizedEnd < args.min ||
      normalizedEnd > args.max ||
      start > end
    ) {
      throw new Error(`Cron ${args.field} 字段超出有效范围 (${args.min}-${args.max}): "${part}"`);
    }
    for (let value = start; value <= end; value += step) {
      result.add(args.normalize ? args.normalize(value) : value);
    }
  }
  if (result.size === 0) {
    throw new Error(`Cron ${args.field} 字段未匹配任何有效值`);
  }
  return result;
}

function cronWallDateMatches(
  rule: ParsedCron,
  wall: { month: number; day: number; weekday: number },
): boolean {
  if (!rule.months.has(wall.month)) {
    return false;
  }
  const domMatches = rule.daysOfMonth.has(wall.day);
  const dowMatches = rule.daysOfWeek.has(wall.weekday);
  if (rule.dayOfMonthRestricted && rule.dayOfWeekRestricted) {
    return domMatches || dowMatches;
  }
  return domMatches && dowMatches;
}

export function cronHasPossibleOccurrence(rule: ParsedCron, anchor = Date.now()): boolean {
  const anchorDate = new Date(anchor);
  let utcDay = Date.UTC(
    anchorDate.getUTCFullYear(),
    anchorDate.getUTCMonth(),
    anchorDate.getUTCDate(),
  );
  for (let i = 0; i < CRON_SCAN_DAYS; i += 1) {
    const d = new Date(utcDay);
    if (
      cronWallDateMatches(rule, {
        month: d.getUTCMonth() + 1,
        day: d.getUTCDate(),
        weekday: d.getUTCDay(),
      })
    ) {
      return true;
    }
    utcDay += DAY_MS;
  }
  return false;
}

export function parseCronExpression(expression: string): ParsedCron {
  const trimmed = expression.trim();
  if (!trimmed || trimmed.length > MAX_EXPRESSION_LENGTH) {
    throw new Error("Cron 表达式为空或超出长度限制");
  }
  const parts = trimmed.split(/\s+/u);
  if (parts.length !== 5) {
    throw new Error("Cron 表达式必须包含 5 个字段（分 时 日 月 周）");
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts as [
    string,
    string,
    string,
    string,
    string,
  ];
  const parsed: ParsedCron = {
    kind: "cron",
    minutes: parseCronField({ value: minute, min: 0, max: 59, field: "minute" }),
    hours: parseCronField({ value: hour, min: 0, max: 23, field: "hour" }),
    daysOfMonth: parseCronField({ value: dayOfMonth, min: 1, max: 31, field: "dayOfMonth" }),
    months: parseCronField({
      value: month,
      min: 1,
      max: 12,
      field: "month",
      names: MONTH_NAMES,
    }),
    daysOfWeek: parseCronField({
      value: dayOfWeek,
      min: 0,
      max: 7,
      field: "dayOfWeek",
      names: DAY_NAMES,
      normalize: (v) => (v === 7 ? 0 : v),
      distinctValueCount: 7,
    }),
    dayOfMonthRestricted: isCronFieldRestricted(dayOfMonth),
    dayOfWeekRestricted: isCronFieldRestricted(dayOfWeek),
    fixedTime: isCronFieldRestricted(minute) && isCronFieldRestricted(hour),
  };
  if (!cronHasPossibleOccurrence(parsed)) {
    throw new Error(`Cron 表达式不存在任何可触发的日历日期: "${trimmed}"`);
  }
  return parsed;
}

export function parseRruleExpression(rawRrule: string): ParsedRrule {
  let body = rawRrule.trim();
  if (!body || body.length > MAX_EXPRESSION_LENGTH) {
    throw new Error("RRULE 表达式为空或超出长度限制");
  }
  if (/^RRULE:/i.test(body)) {
    body = body.slice(6).trim();
  }
  const entries = new Map<string, string>();
  for (const rawPart of body.split(";")) {
    const part = rawPart.trim();
    if (!part) continue;
    const eqPieces = part.split("=");
    if (eqPieces.length !== 2 || !eqPieces[0]?.trim() || !eqPieces[1]?.trim()) {
      throw new Error(`不支持或格式错误的 RRULE 片段: "${part}"`);
    }
    const key = eqPieces[0].trim().toUpperCase();
    const value = eqPieces[1].trim().toUpperCase();
    if (entries.has(key)) {
      throw new Error(`RRULE 存在重复字段: "${key}"`);
    }
    entries.set(key, value);
  }

  const freq = entries.get("FREQ");
  if (freq !== "HOURLY" && freq !== "DAILY" && freq !== "WEEKLY") {
    throw new Error("RRULE 仅支持 FREQ=HOURLY、DAILY 或 WEEKLY");
  }

  const supported: readonly string[] = RRULE_PARTS_BY_FREQ[freq];
  for (const [key, value] of entries) {
    const normalizedPair = `${key}=${value}`;
    if (!supported.includes(key) && !NO_OP_RRULE_PARTS.has(normalizedPair)) {
      throw new Error(`不支持的 RRULE 参数: "${normalizedPair}"`);
    }
  }

  const rawByHour = entries.get("BYHOUR");
  const byHour = rawByHour === undefined ? 9 : parseStrictDecimal(rawByHour);
  if (!Number.isInteger(byHour) || byHour < 0 || byHour > 23) {
    throw new Error(`RRULE BYHOUR 无效: "${rawByHour}"`);
  }

  const rawByMinute = entries.get("BYMINUTE");
  const byMinute = rawByMinute === undefined ? 0 : parseStrictDecimal(rawByMinute);
  if (!Number.isInteger(byMinute) || byMinute < 0 || byMinute > 59) {
    throw new Error(`RRULE BYMINUTE 无效: "${rawByMinute}"`);
  }

  const rawByDay = entries.get("BYDAY") ?? "";
  const byDay: string[] = [];
  if (freq === "WEEKLY") {
    const tokens = rawByDay.split(",").map((s) => s.trim()).filter(Boolean);
    if (tokens.length === 0 || rawByDay.split(",").some((s) => !s.trim())) {
      throw new Error("RRULE FREQ=WEEKLY 必须指定有效的 BYDAY（SU..SA）");
    }
    for (const token of tokens) {
      if (!DAY_CODES.includes(token as (typeof DAY_CODES)[number])) {
        throw new Error(`RRULE BYDAY 取值无效: "${token}"`);
      }
      if (!byDay.includes(token)) {
        byDay.push(token);
      }
    }
  }

  return {
    kind: "rrule",
    freq,
    byDay,
    byHour,
    byMinute,
  };
}

export function parseRecurringExpression(expression: string): ParsedRecurringSchedule {
  if (typeof expression !== "string") {
    throw new Error("周期表达式必须是字符串");
  }
  const trimmed = expression.trim();
  if (!trimmed) {
    throw new Error("周期表达式不能为空");
  }
  if (trimmed.includes("=") || /^RRULE:/i.test(trimmed)) {
    return parseRruleExpression(trimmed);
  }
  return parseCronExpression(trimmed);
}

export function validateRecurringExpression(expression: string): ScheduleValidationResult {
  try {
    parseRecurringExpression(expression);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

export function buildExpressionFromPreset(input: {
  preset: RecurringSchedulePreset;
  hour?: number;
  minute?: number;
  dayOfWeek?: number;
}): string {
  const minute = input.minute ?? 0;
  if (!Number.isInteger(minute) || minute < 0 || minute > 59) {
    throw new Error(`无效的分钟数: ${String(input.minute)}`);
  }
  if (input.preset === "hourly") {
    return `${minute} * * * *`;
  }
  const hour = input.hour ?? 9;
  if (!Number.isInteger(hour) || hour < 0 || hour > 23) {
    throw new Error(`无效的小时数: ${String(input.hour)}`);
  }
  if (input.preset === "daily") {
    return `${minute} ${hour} * * *`;
  }
  if (input.preset === "weekdays") {
    return `${minute} ${hour} * * 1-5`;
  }
  if (input.preset === "weekly") {
    const rawDow = input.dayOfWeek ?? 1;
    const normalizedDow = rawDow === 7 ? 0 : rawDow;
    if (!Number.isInteger(normalizedDow) || normalizedDow < 0 || normalizedDow > 6) {
      throw new Error(`无效的星期取值: ${String(input.dayOfWeek)}`);
    }
    return `${minute} ${hour} * * ${normalizedDow}`;
  }
  throw new Error(`不支持的预设频率: ${String(input.preset)}`);
}

function getSingleSetValue(values: Set<number>): number | null {
  if (values.size !== 1) return null;
  return values.values().next().value as number;
}

function setContainsRange(values: Set<number>, min: number, max: number): boolean {
  if (values.size !== max - min + 1) return false;
  for (let v = min; v <= max; v += 1) {
    if (!values.has(v)) return false;
  }
  return true;
}

function setContainsExactly(values: Set<number>, expected: readonly number[]): boolean {
  if (values.size !== expected.length) return false;
  return expected.every((v) => values.has(v));
}

export function classifyRecurringExpression(expression: string): RecurringScheduleClassification {
  const parsed = parseRecurringExpression(expression);
  if (parsed.kind === "rrule") {
    if (parsed.freq === "HOURLY") {
      return { preset: "hourly", minute: parsed.byMinute };
    }
    if (parsed.freq === "DAILY") {
      return { preset: "daily", hour: parsed.byHour, minute: parsed.byMinute };
    }
    if (
      parsed.byDay.length === WEEKDAY_CODES.length &&
      WEEKDAY_CODES.every((code) => parsed.byDay.includes(code))
    ) {
      return { preset: "weekdays", hour: parsed.byHour, minute: parsed.byMinute };
    }
    if (parsed.byDay.length === 1) {
      const dow = DAY_CODES.indexOf(parsed.byDay[0] as (typeof DAY_CODES)[number]);
      if (dow >= 0) {
        return { preset: "weekly", hour: parsed.byHour, minute: parsed.byMinute, dayOfWeek: dow };
      }
    }
    return { preset: "custom" };
  }

  const minute = getSingleSetValue(parsed.minutes);
  const hour = getSingleSetValue(parsed.hours);
  const unrestrictedMonth = setContainsRange(parsed.months, 1, 12);
  const everyDayOfMonth = setContainsRange(parsed.daysOfMonth, 1, 31);
  const everyDayOfWeek = setContainsRange(parsed.daysOfWeek, 0, 6);
  const matchesEitherDayField = parsed.dayOfMonthRestricted && parsed.dayOfWeekRestricted;
  const everyDay = matchesEitherDayField
    ? everyDayOfMonth || everyDayOfWeek
    : everyDayOfMonth && everyDayOfWeek;

  if (minute !== null && setContainsRange(parsed.hours, 0, 23) && unrestrictedMonth && everyDay) {
    return { preset: "hourly", minute };
  }
  if (minute !== null && hour !== null && unrestrictedMonth && everyDay) {
    return { preset: "daily", hour, minute };
  }
  if (minute !== null && hour !== null && everyDayOfMonth && unrestrictedMonth && !matchesEitherDayField) {
    if (setContainsExactly(parsed.daysOfWeek, [1, 2, 3, 4, 5])) {
      return { preset: "weekdays", hour, minute };
    }
    const dayOfWeek = getSingleSetValue(parsed.daysOfWeek);
    if (dayOfWeek !== null) {
      return { preset: "weekly", hour, minute, dayOfWeek };
    }
  }
  return { preset: "custom" };
}

function floorToMinute(timestamp: number): number {
  return Math.floor(timestamp / MINUTE_MS) * MINUTE_MS;
}

function cronMatchesInstant(
  rule: ParsedCron,
  timestamp: number,
  calendar: ScheduleCalendar,
): boolean {
  const wall = calendar.fields(timestamp);
  return (
    cronWallDateMatches(rule, wall) &&
    rule.hours.has(wall.hour) &&
    rule.minutes.has(wall.minute)
  );
}

function rruleDayMatches(
  rule: ParsedRrule,
  calendar: ScheduleCalendar,
  timestamp: number,
): boolean {
  if (rule.freq === "DAILY") return true;
  const code = DAY_CODES[calendar.fields(timestamp).weekday]!;
  return rule.byDay.includes(code);
}

function rruleTimesOnDay(
  rule: ParsedRrule,
  calendar: ScheduleCalendar,
  day: number,
): number[] {
  const candidate = calendar.atTime(day, rule.byHour, rule.byMinute);
  return rruleDayMatches(rule, calendar, candidate) ? [candidate] : [];
}

function fixedCronTimesOnDay(
  rule: ParsedCron,
  calendar: ScheduleCalendar,
  day: number,
): number[] {
  if (!cronWallDateMatches(rule, calendar.fields(day))) {
    return [];
  }
  const times: number[] = [];
  for (const hour of rule.hours) {
    for (const minute of rule.minutes) {
      times.push(calendar.atTime(day, hour, minute));
    }
  }
  return times;
}

function scanDayCandidates(
  calendar: ScheduleCalendar,
  anchor: number,
  direction: 1 | -1,
  days: number,
  timesOn: (day: number) => number[],
): number | null {
  let day = calendar.startOfDay(anchor);
  for (let i = 0; i < days; i += 1) {
    let nearest: number | null = null;
    for (const candidate of timesOn(day)) {
      const inRange = direction === 1 ? candidate > anchor : candidate <= anchor;
      if (inRange && (nearest === null || (candidate - nearest) * direction < 0)) {
        nearest = candidate;
      }
    }
    if (nearest !== null) {
      return nearest;
    }
    day = calendar.addDays(day, direction);
  }
  return null;
}

function nextMatchingMinute(
  dtstart: number,
  after: number,
  matches: (timestamp: number) => boolean,
): number {
  let candidate = floorToMinute(Math.max(dtstart, after));
  if (candidate <= after || candidate < dtstart) {
    candidate += MINUTE_MS;
  }
  for (let i = 0; i < CRON_SCAN_MINUTES; i += 1) {
    if (matches(candidate)) {
      return candidate;
    }
    candidate += MINUTE_MS;
  }
  throw new Error("无法计算下一次定时触发时间");
}

function latestMatchingMinute(
  dtstart: number,
  now: number,
  matches: (timestamp: number) => boolean,
): number | null {
  let candidate = floorToMinute(now);
  for (let i = 0; i < CRON_SCAN_MINUTES && candidate >= dtstart; i += 1) {
    if (matches(candidate)) {
      return candidate;
    }
    candidate -= MINUTE_MS;
  }
  return null;
}

export function nextScheduleOccurrenceAfter(
  expression: string,
  dtstart: number,
  after: number,
  timezone?: string,
): number {
  const rule = parseRecurringExpression(expression);
  const calendar = getScheduleCalendar(timezone);
  if (rule.kind === "cron" && !rule.fixedTime) {
    return nextMatchingMinute(dtstart, after, (candidate) =>
      cronMatchesInstant(rule, candidate, calendar),
    );
  }
  if (rule.kind === "rrule" && rule.freq === "HOURLY") {
    return nextMatchingMinute(dtstart, after, (candidate) =>
      calendar.fields(candidate).minute === rule.byMinute,
    );
  }
  const timesOn =
    rule.kind === "cron"
      ? (day: number) => fixedCronTimesOnDay(rule, calendar, day)
      : (day: number) => rruleTimesOnDay(rule, calendar, day);
  const candidate = scanDayCandidates(
    calendar,
    Math.max(dtstart - 1, after),
    1,
    CRON_SCAN_DAYS,
    timesOn,
  );
  if (candidate === null) {
    throw new Error("无法计算下一次定时触发时间");
  }
  return candidate;
}

export function latestScheduleOccurrenceAtOrBefore(
  expression: string,
  dtstart: number,
  now: number,
  timezone?: string,
): number | null {
  if (now < dtstart) {
    return null;
  }
  const rule = parseRecurringExpression(expression);
  const calendar = getScheduleCalendar(timezone);
  if (rule.kind === "cron" && !rule.fixedTime) {
    return latestMatchingMinute(dtstart, now, (candidate) =>
      cronMatchesInstant(rule, candidate, calendar),
    );
  }
  if (rule.kind === "rrule" && rule.freq === "HOURLY") {
    return latestMatchingMinute(dtstart, now, (candidate) =>
      calendar.fields(candidate).minute === rule.byMinute,
    );
  }
  const timesOn =
    rule.kind === "cron"
      ? (day: number) => fixedCronTimesOnDay(rule, calendar, day)
      : (day: number) => rruleTimesOnDay(rule, calendar, day);
  const days = Math.min(CRON_SCAN_DAYS, Math.ceil((now - dtstart) / DAY_MS) + 2);
  const candidate = scanDayCandidates(calendar, now, -1, days, timesOn);
  return candidate !== null && candidate >= dtstart ? candidate : null;
}
