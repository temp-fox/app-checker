import parseInAppPurchases from '../parseInAppPurchases'
import browserManager from './browserManager'
import { GetInAppPurchasesProps, GetInAppPurchasesResult } from '../types'
import { IN_APP_PURCHASE_MAX_TIMES } from '../constants'

export default async function getInAppPurchases(
  props: GetInAppPurchasesProps,
): Promise<GetInAppPurchasesResult> {
  const { appInfo, region, log, times = 1 } = props
  const { trackViewUrl } = appInfo
  let inAppPurchasesRes: AppInfo['inAppPurchases'] = {}

  if (!trackViewUrl) {
    return {
      inAppPurchases: inAppPurchasesRes,
      times,
      checkedAt: Date.now(),
      failed: true,
    }
  }

  // 使用无应用名 slug 的稳定 URL，避免旧 slug 或特殊字符导致重定向循环。
  const url = `https://apps.apple.com/${region}/app/id${appInfo.trackId}`

  function retry(
    delayMs = Math.min(1000 * 2 ** (times - 1), 8_000),
  ): GetInAppPurchasesResult | Promise<GetInAppPurchasesResult> {
    if (times >= IN_APP_PURCHASE_MAX_TIMES) {
      return {
        inAppPurchases: inAppPurchasesRes,
        times,
        checkedAt: Date.now(),
        failed: true,
      }
    }
    return new Promise((resolve) => {
      setTimeout(() => {
        resolve(getInAppPurchases({ appInfo, region, log, times: times + 1 }))
      }, 1000)
    })
  }

  try {
    const page = await browserManager.getPage()
    let hasReleasePage = false

    try {
      const response = await page.goto(url, {
        waitUntil: 'domcontentloaded',
        timeout: 10_000,
      })
      const status = response?.status() || 0
      if ([401, 403, 404, 410].includes(status)) {
        return {
          inAppPurchases: inAppPurchasesRes,
          times,
          checkedAt: Date.now(),
          failed: true,
        }
      }
      if (status === 429 || status >= 500) {
        await browserManager.releasePage(page)
        hasReleasePage = true
        return retry()
      }

      try {
        await page.locator('#information').waitFor({ state: 'attached', timeout: 5000 })
      } catch {
        // 允许页面结构变动时由解析器判断是否需要有限重试。
      }
      const tempRes = await page.content()

      const { inAppPurchases, needRetry } = parseInAppPurchases({
        appInfo,
        region,
        htmlContent: tempRes,
        log,
        times,
      })

      inAppPurchasesRes = inAppPurchases

      if (needRetry) {
        await browserManager.releasePage(page)
        hasReleasePage = true
        return retry()
      }
    } finally {
      if (!hasReleasePage) {
        await browserManager.releasePage(page)
      }
    }
  } catch (error) {
    const errMsg = String((error as Error)?.message || error)
    if (times >= IN_APP_PURCHASE_MAX_TIMES) {
      console.error(`${log} 内购获取失败: ${errMsg}`)
    }
    // 稳定 ID URL 已避免 slug 重定向循环；其余导航失败使用有限重试。
    return retry()
  }

  return {
    inAppPurchases: inAppPurchasesRes,
    times,
    checkedAt: Date.now(),
  }
}
