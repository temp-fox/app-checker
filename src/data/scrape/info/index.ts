import dayjs from 'dayjs'
import parallel, { refreshRssAppInfos } from './parallel'
import { regionTimezoneMap } from 'appinfo.config'

export { refreshRssAppInfos }

export default async function (
  appIds: Array<string | number>,
  regions: Region[],
) {
  const hour = dayjs().tz(regionTimezoneMap.cn).hour()
  const envConcurrency = Number(process.env.SCRAPE_CONCURRENCY)
  const limitCount =
    Number.isFinite(envConcurrency) && envConcurrency >= 1
      ? Math.min(Math.floor(envConcurrency), 12)
      : 5
  let scrapeType: InAppPurchasesScrapeType = 'fetch'

  if (hour % 4 === 0) {
    scrapeType = 'playwright'
  }

  const regionAppInfo = await parallel(appIds, regions, limitCount, scrapeType)

  return {
    regionAppInfo,
    limitCount,
    scrapeType,
  }
}
