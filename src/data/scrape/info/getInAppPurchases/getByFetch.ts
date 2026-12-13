import parseInAppPurchases from './parseInAppPurchases'
import { GetInAppPurchasesProps, GetInAppPurchasesResult } from './types'
import { IN_APP_PURCHASE_MAX_TIMES } from './constants'
import { fetchTextWithTimeout } from '../../../utils'

const IAP_FETCH_TIMEOUT_MS = 15_000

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

  // 使用无应用名 slug 的稳定 URL，避免 App Store 对旧 slug/特殊字符应用反复重定向。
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
        resolve(
          getInAppPurchases({
            appInfo,
            region,
            log,
            times: times + 1,
          }),
        )
      }, delayMs)
    })
  }

  try {
    const { ok, status, headers, text: tempRes } = await fetchTextWithTimeout(
      url,
      {
        method: 'GET',
        headers: {
          Accept: '*/*',
        },
      },
      IAP_FETCH_TIMEOUT_MS,
    )

    // 下架应用或明确的访问拒绝不是可重试故障。
    if (status === 404 || status === 410 || status === 401 || status === 403) {
      if (status === 401 || status === 403) {
        console.warn(`${log} App Store 页面返回 HTTP ${status}，本次不再重试`)
      }
      return {
        inAppPurchases: inAppPurchasesRes,
        times,
        checkedAt: Date.now(),
        failed: true,
      }
    }

    if (!ok) {
      if (times >= IN_APP_PURCHASE_MAX_TIMES) {
        console.error(`${log} App Store 页面最终返回 HTTP ${status}`)
        return {
          inAppPurchases: inAppPurchasesRes,
          times,
          checkedAt: Date.now(),
          failed: true,
        }
      }

      const retryAfterHeader = headers.get('retry-after')
      const retryAfterSeconds = Number(retryAfterHeader)
      const retryAfterDate = retryAfterHeader ? Date.parse(retryAfterHeader) : NaN
      const retryDelayMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0
        ? Math.min(retryAfterSeconds * 1000, 15_000)
        : Number.isFinite(retryAfterDate) && retryAfterDate > Date.now()
          ? Math.min(retryAfterDate - Date.now(), 15_000)
          : Math.min(1000 * 2 ** (times - 1), 8_000)
      console.warn(`${log} App Store 页面返回 HTTP ${status}，${retryDelayMs}ms 后重试`)
      return retry(retryDelayMs)
    }

    const { inAppPurchases, needRetry } = parseInAppPurchases({
      appInfo,
      region,
      htmlContent: tempRes,
      log,
      times,
    })

    inAppPurchasesRes = inAppPurchases

    if (needRetry) {
      return retry()
    }
  } catch (error) {
    const errMsg = String((error as Error)?.message || error)
    if (times >= IN_APP_PURCHASE_MAX_TIMES) {
      console.error(`${log} 内购获取失败: ${errMsg}`)
    }
    // 网络、解析和重定向错误统一使用有限重试；稳定 ID URL 避免原 slug 导致重定向循环。
    return retry()
  }

  return {
    inAppPurchases: inAppPurchasesRes,
    times,
    checkedAt: Date.now(),
  }
}
