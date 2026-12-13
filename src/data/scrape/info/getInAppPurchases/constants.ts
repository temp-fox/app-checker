const envMaxTimes = Number(process.env.IN_APP_PURCHASE_MAX_TIMES)
export const IN_APP_PURCHASE_MAX_TIMES =
  Number.isFinite(envMaxTimes) && envMaxTimes >= 1 ? Math.floor(envMaxTimes) : 3