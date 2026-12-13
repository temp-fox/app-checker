import { regionInAppPurchasesTextMap } from 'appinfo.config'
import { load } from 'cheerio'
import { isEmpty, pick } from 'lodash'

export type ParseInAppPurchasesProps = {
  appInfo: RequestAppInfo
  region: Region
  htmlContent: string
  log: string
  times: number
}

export type ParseInAppPurchasesReturnType = {
  needRetry: boolean
  inAppPurchases: AppInfo['inAppPurchases']
}

export default function parseInAppPurchases(
  props: ParseInAppPurchasesProps,
): ParseInAppPurchasesReturnType {
  const { htmlContent, region, log, times } = props

  const inAppPurchasesText = regionInAppPurchasesTextMap[region]

  const $ = load(htmlContent)

  const inAppPurchases: AppInfo['inAppPurchases'] = {}
  let informationLoadError = false
  let inAppPurchasesError = false

  const getReturn = () => {
    const res = {
      inAppPurchases,
      informationLoadError,
      inAppPurchasesError,
      needRetry: informationLoadError || inAppPurchasesError,
    }

    return pick(res, [
      'needRetry',
      'inAppPurchases',
    ]) as ParseInAppPurchasesReturnType
  }

  const informationElement = $('#information')

  if (!informationElement?.html()) {
    informationLoadError = true
    return getReturn()
  }

  // Apple 页面可能按请求地区或账号语言返回标题，不能只匹配当前地区的一种文案。
  const labels = Array.from(
    new Set([
      inAppPurchasesText,
      ...Object.values(regionInAppPurchasesTextMap),
      'App 内购买项目',
      'App 内购买',
      'App 內購買項目',
      'In-App Purchases',
      'In App Purchases',
      'Compras integradas',
    ]),
  ).map((label) => label.replace(/[\s \-]/g, '').toLowerCase())

  const inAppPurchasesElements = $(informationElement)
    .find('dt')
    .filter((_, element) => {
      const title = $(element).text().replace(/[\s \-]/g, '').toLowerCase()
      return labels.some((label) => title.includes(label))
    })

  inAppPurchasesElements.each((_, titleElement) => {
    $(titleElement)
      .parent()
      .find('div.text-pair')
      .each((divIndex, div) => {
        let name = ''
        let price = ''
        $(div)
          .find('span')
          .each((spanIndex, span) => {
            const element = $(span)
            if (spanIndex === 0) {
              name = element.text().trim()
            } else if (spanIndex === 1) {
              price = element.text().trim()
            }

            if (name && price) {
              inAppPurchases[name] = price
            }
          })
      })
  })

  if (inAppPurchasesElements.length > 0 && isEmpty(inAppPurchases)) {
    inAppPurchasesError = true
  }

  return getReturn()
}
