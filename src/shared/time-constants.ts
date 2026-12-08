/**
 * 时间换算常量（2026-12-04）。
 *
 * `24 * 3600 * 1000` 在本仓库出现过两处（audit/coverage.ts 与 policy/config.ts），
 * 各写一遍就会各自被读成"随手写的乘积"。具名后，`DAY_MS` 的语义和他的用途一处可查。
 */
export const SECONDS_PER_MINUTE = 60;
export const MINUTES_PER_HOUR = 60;
export const HOURS_PER_DAY = 24;
export const MS_PER_SECOND = 1000;

/** 一小时（毫秒）。 */
export const HOUR_MS = MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MS_PER_SECOND;

/** 一天（毫秒）。 */
export const DAY_MS = HOURS_PER_DAY * MINUTES_PER_HOUR * SECONDS_PER_MINUTE * MS_PER_SECOND;
