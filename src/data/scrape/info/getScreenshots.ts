import nodeFetch from 'node-fetch'
import { chromium, Browser } from 'playwright'
import { fetchJsonWithTimeout, fetchTextWithTimeout } from '../../utils'

const AMP_API_TIMEOUT_MS = 15_000
const PAGE_FALLBACK_TIMEOUT_MS = 15_000

export interface ScreenshotResult {
  screenshotUrls: string[]
  ipadScreenshotUrls: string[]
}

export interface AppMetadataResult {
  screenshotUrls: string[]
  ipadScreenshotUrls: string[]
  hasInAppPurchases: boolean | undefined
}

const EMPTY_RESULT: ScreenshotResult = {
  screenshotUrls: [],
  ipadScreenshotUrls: [],
}

// Module-level token cache — keyed by region.
const tokenCache = new Map<Region, string>()
// 同进程内已尝试失败的地区不再重复启动浏览器，避免反复阻塞或刷屏报错
const tokenFailedRegions = new Set<Region>()

// Shared Playwright browser instance for token extraction.
let tokenBrowser: Browser | null = null

/**
 * Absolute maximum wall-clock time we will spend trying to get a token.
 * After this the function returns false and the caller proceeds without amp-api.
 */
const TOKEN_ACQUIRE_TIMEOUT_MS = 45_000

/**
 * Wait up to `timeoutMs` for a single `Authorization: Bearer <JWT>` header
 * headed to any amp-api URL.  The caller wires this into a Promise.race so a
 * total-deadline is always enforced.
 */
function raceTokenOnPage(page: any, url: string, timeoutMs: number): Promise<string | null> {
  return new Promise<string | null>((resolve) => {
    let settled = false

    const finish = (token: string | null) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      page.removeListener('request', onRequest)
      resolve(token)
    }

    const timer = setTimeout(() => finish(null), timeoutMs)

    const onRequest = (request: any) => {
      const reqUrl = request.url()
      if (reqUrl.includes('amp-api') || reqUrl.includes('amp-api-edge') || reqUrl.includes('amp-api-search-edge')) {
        const auth = request.headers()['authorization']
        if (auth && auth.startsWith('Bearer ')) {
          finish(auth.slice(7))
        }
      }
    }

    page.on('request', onRequest)

    // 发起导航；不阻塞监听，超时或失败由 finish 统一收敛
    page.goto(url, { waitUntil: 'domcontentloaded', timeout: Math.min(timeoutMs, 25_000) }).catch(() => {})
  })
}

/**
 * Return a human-readable JWT for Apple's amp-api or null.
 *
 * The browser is launched with anti-detection flags so that Apple's WAF doesn't
 * serve challenge pages that lack real amp-api calls.
 *
 * A hard total-deadline (Promise.race) guarantees this function returns within
 * TOKEN_ACQUIRE_TIMEOUT_MS milliseconds — regardless of hung navigations, lost
 * Playwright events, or network stalls.
 */
async function extractTokenFromBrowser(region: Region): Promise<string | null> {
  let context: any = null
  let page: any = null

  try {
    if (!tokenBrowser) {
      tokenBrowser = await chromium.launch({
        headless: true,
        args: [
          '--disable-blink-features=AutomationControlled',
          '--disable-features=IsolateOrigins,site-per-process',
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      })
    }

    context = await tokenBrowser.newContext({
      userAgent:
        'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
      locale: 'zh-CN',
      viewport: { width: 1440, height: 900 },
      deviceScaleFactor: 2,
    })

    page = await context.newPage()

    // -- anti-detection (runs before any page JS) ----------------------------
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'webdriver', { get: () => false })
      ;(window as any).chrome = { runtime: {} }
      const orig = window.navigator.permissions.query.bind(window.navigator.permissions)
      window.navigator.permissions.query = (p: any) =>
        p.name === 'notifications'
          ? Promise.resolve({ state: Notification.permission } as PermissionStatus)
          : orig(p)
    })

    // -- first attempt -------------------------------------------------------
    const race1 = raceTokenOnPage(page, `https://apps.apple.com/${region}/app/id1163682613`, 20_000)
    const winner1 = await Promise.race([race1, sleep(25_000).then(() => null)])
    if (winner1) return winner1

    // -- second attempt: a different app ------------------------------------
    const race2 = raceTokenOnPage(page, `https://apps.apple.com/${region}/app/id835599320`, 20_000)
    const winner2 = await Promise.race([race2, sleep(25_000).then(() => null)])
    return winner2 || null
  } finally {
    if (page) {
      try { await closeWithTimeout(page.close(), 5_000, 'token page') } catch (_) { /* */ }
    }
    if (context) {
      try { await closeWithTimeout(context.close(), 5_000, 'token context') } catch (_) { /* */ }
    }
  }
}

function sleep(ms: number) {
  return new Promise<void>((r) => setTimeout(r, ms))
}

async function closeWithTimeout(closePromise: Promise<unknown>, timeoutMs: number, label: string): Promise<boolean> {
  let timeoutId: ReturnType<typeof setTimeout> | null = null

  try {
    return await Promise.race([
      closePromise.then(() => true),
      new Promise<boolean>((resolve) => {
        timeoutId = setTimeout(() => {
          console.warn(`${label} close 超过 ${timeoutMs / 1000}s，跳过等待`)
          resolve(false)
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timeoutId) clearTimeout(timeoutId)
  }
}

// ---- public API ------------------------------------------------------------

/**
 * Fetch a real JWT token from Apple's amp-api.  Returns false if the token
 * could not be acquired within the hard deadline — callers should gracefully
 * fall back to non-amp-api paths.
 */
export async function initAmpApiToken(region: Region): Promise<boolean> {
  if (tokenCache.has(region)) {
    return true
  }
  if (tokenFailedRegions.has(region)) {
    return false
  }

  const race = extractTokenFromBrowser(region).catch((error) => {
    console.warn(`amp-api: token 获取异常 (${region}):`, error)
    return null
  })
  const timeout = sleep(TOKEN_ACQUIRE_TIMEOUT_MS).then(() => null)

  try {
    const token = await Promise.race([race, timeout])
    if (token) {
      tokenCache.set(region, token)
      console.log(`amp-api: token 获取成功 (${region}, Playwright)`)
      return true
    }
  } catch (error) {
    console.warn(`amp-api: token 获取异常 (${region}):`, error)
  }

  tokenFailedRegions.add(region)
  console.warn(`amp-api: ${TOKEN_ACQUIRE_TIMEOUT_MS / 1000}s 内未获取到 token (${region})，本轮后续跳过 amp-api`)
  return false
}

const TOKEN_BROWSER_CLOSE_TIMEOUT_MS = 10_000

/** Cleanup the shared token browser (call once at process exit). */
export async function closeTokenBrowser(): Promise<void> {
  if (!tokenBrowser) return

  const browser = tokenBrowser
  const browserProcess = typeof (browser as any).process === 'function'
    ? (browser as any).process()
    : null
  tokenBrowser = null

  console.log('closeTokenBrowser 开始')
  const closed = await closeWithTimeout(browser.close(), TOKEN_BROWSER_CLOSE_TIMEOUT_MS, 'closeTokenBrowser')
  if (!closed && browserProcess && !browserProcess.killed) {
    console.warn('closeTokenBrowser 超时，强制结束浏览器进程')
    browserProcess.kill()
  }
  console.log('closeTokenBrowser 结束')
}

/** Return the token previously cached by initAmpApiToken or null. */
export function getAmpApiToken(region: Region): string | null {
  return tokenCache.get(region) || null
}

function resolveTemplateUrl(template: string, width: number, height: number): string {
  return template
    .replace('{w}', String(width))
    .replace('{h}', String(height))
    .replace('{c}', 'bb')
    .replace('{f}', 'png')
}

function extractTemplateScreenshotsFromJsonSection(section: string) {
  const templateRegexp = /"template":"(https:\/\/is\d+-ssl\.mzstatic\.com\/image\/thumb\/[^\"]+)","width":(\d+),"height":(\d+)/g
  const screenshotUrls: string[] = []
  let match: RegExpExecArray | null = null

  while ((match = templateRegexp.exec(section))) {
    const [, template, widthStr, heightStr] = match
    const templateUrl = template.replace(/\\\//g, '/')
    const width = parseInt(widthStr, 10)
    const height = parseInt(heightStr, 10)

    if (!Number.isNaN(width) && !Number.isNaN(height)) {
      screenshotUrls.push(resolveTemplateUrl(templateUrl, width, height))
    }
  }

  return screenshotUrls
}

function normalizeScreenshotIdentity(url: string) {
  return url
    .replace(/\/\d+x\d+bb(?:-\d+)?\.(webp|jpg|png)$/i, '')
    .replace(/\/\d+x\d+bb\.(webp|jpg|png)$/i, '')
}

function pickPreferredSrcFromSrcset(srcset: string) {
  const candidates = srcset
    .split(',')
    .map((item) => item.trim().split(' ')[0])
    .filter((url) => url.startsWith('https://is'))

  if (candidates.length === 0) return null

  const webp = candidates.find((url) => url.endsWith('.webp'))
  return webp || candidates[0]
}

function extractSrcsetScreenshotsFromHtmlSection(section: string) {
  const screenshotUrls: string[] = []
  const seen = new Set<string>()
  const itemRegexp = /<li class="shelf-grid__list-item[\s\S]*?<\/li>/g
  let itemMatch: RegExpExecArray | null = null

  while ((itemMatch = itemRegexp.exec(section))) {
    const itemHtml = itemMatch[0]
    if (!itemHtml.includes('<picture')) continue

    const srcsetMatch = itemHtml.match(/<source[^>]+srcset="([^"]+)"[^>]*type="image\/webp"/)
      || itemHtml.match(/<source[^>]+srcset="([^"]+)"[^>]*>/)

    if (!srcsetMatch) continue

    const pickedUrl = pickPreferredSrcFromSrcset(srcsetMatch[1])
    if (!pickedUrl) continue

    const identity = normalizeScreenshotIdentity(pickedUrl)
    if (seen.has(identity)) continue
    seen.add(identity)
    screenshotUrls.push(pickedUrl)
  }

  return screenshotUrls
}

function extractPageScreenshots(html: string, mediaKey: 'product_media_phone_' | 'product_media_pad_') {
  const screenshotUrls: string[] = []

  const jsonKeyIndex = html.indexOf(`"${mediaKey}"`)
  if (jsonKeyIndex !== -1) {
    const nextJsonKeyIndex = html.indexOf('"product_media_', jsonKeyIndex + mediaKey.length)
    const jsonSection = html.slice(
      jsonKeyIndex,
      nextJsonKeyIndex === -1 ? html.length : nextJsonKeyIndex,
    )
    screenshotUrls.push(...extractTemplateScreenshotsFromJsonSection(jsonSection))
  }

  const htmlKey = mediaKey === 'product_media_phone_'
    ? 'shelf-grid__list--grid-type-ScreenshotPhone'
    : 'shelf-grid__list--grid-type-ScreenshotPad'
  const htmlKeyIndex = html.indexOf(htmlKey)
  if (htmlKeyIndex !== -1) {
    const nextHtmlKeyIndex = html.indexOf('shelf-grid__list--grid-type-', htmlKeyIndex + htmlKey.length)
    const htmlSection = html.slice(
      htmlKeyIndex,
      nextHtmlKeyIndex === -1 ? html.length : nextHtmlKeyIndex,
    )
    screenshotUrls.push(...extractSrcsetScreenshotsFromHtmlSection(htmlSection))
  }

  return [...new Set(screenshotUrls)]
}

function extractScreenshotsFromAttributes(attributes: any): ScreenshotResult {
  const platformAttrs = attributes?.platformAttributes
  const ios = platformAttrs?.ios
  if (!ios?.screenshotsByType) return EMPTY_RESULT

  const screenshotsByType = ios.screenshotsByType
  const screenshotUrls: string[] = []
  const ipadScreenshotUrls: string[] = []

  // iPhone screenshots: prefer iphone_6_5 (6.5"), fallback to iphone6+ (5.5")
  const iphoneKey =
    screenshotsByType.iphone_6_5 ? 'iphone_6_5'
    : screenshotsByType['iphone6+'] ? 'iphone6+'
    : screenshotsByType.iphone_6_7 ? 'iphone_6_7'
    : null

  if (iphoneKey && Array.isArray(screenshotsByType[iphoneKey])) {
    for (const item of screenshotsByType[iphoneKey]) {
      const url = item?.url
      if (typeof url === 'string' && url.includes('{w}')) {
        const { width, height } = item
        screenshotUrls.push(
          resolveTemplateUrl(url, width || 392, height || 696),
        )
      }
    }
  }

  // iPad screenshots: prefer ipadPro_2018, fallback to ipadPro
  const ipadKey =
    screenshotsByType.ipadPro_2018 ? 'ipadPro_2018'
    : screenshotsByType.ipadPro ? 'ipadPro'
    : null

  if (ipadKey && Array.isArray(screenshotsByType[ipadKey])) {
    for (const item of screenshotsByType[ipadKey]) {
      const url = item?.url
      if (typeof url === 'string' && url.includes('{w}')) {
        const { width, height } = item
        ipadScreenshotUrls.push(
          resolveTemplateUrl(url, width || 576, height || 768),
        )
      }
    }
  }

  return { screenshotUrls, ipadScreenshotUrls }
}

/**
 * Batch-fetch screenshots for multiple apps via amp-api.
 * Returns a Map from trackId to ScreenshotResult.
 */
export async function getScreenshotsByAmpApi(
  appIds: Array<string | number>,
  region: Region,
  maxRetries = 2,
): Promise<Map<number, ScreenshotResult>> {
  const result = new Map<number, ScreenshotResult>()

  const token = getAmpApiToken(region)
  if (!token) {
    console.warn('amp-api: token 未初始化，跳过截图获取')
    return result
  }

  const idsParam = appIds.join(',')
  const url = `https://amp-api-edge.apps.apple.com/v1/catalog/${region}/apps?ids=${idsParam}&platform=web&additionalPlatforms=iphone,ipad&extend=screenshotsByType`

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const { ok, status, data: json, rawText } = await fetchJsonWithTimeout<any>(
        url,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Origin: 'https://apps.apple.com',
            Accept: 'application/json',
            'User-Agent': 'Mozilla/5.0',
          },
        },
        AMP_API_TIMEOUT_MS,
      )

      if (!ok) {
        if (rawText.includes('API capacity exceeded') && attempt < maxRetries) {
          console.warn(
            `amp-api: API 容量超限，${3}s 后重试 (${attempt + 1}/${maxRetries})`,
          )
          await new Promise((resolve) => setTimeout(resolve, 3000))
          continue
        }
        console.warn(`amp-api: HTTP ${status} - ${rawText.slice(0, 200)}`)
        return result
      }

      const data = json?.data
      if (!Array.isArray(data)) return result

      for (const item of data) {
        const id = parseInt(item.id, 10)
        if (isNaN(id)) continue
        const screenshots = extractScreenshotsFromAttributes(item.attributes)
        if (
          screenshots.screenshotUrls.length > 0 ||
          screenshots.ipadScreenshotUrls.length > 0
        ) {
          result.set(id, screenshots)
        }
      }

      return result
    } catch (error) {
      if (attempt < maxRetries) {
        console.warn(
          `amp-api: 请求失败，${3}s 后重试 (${attempt + 1}/${maxRetries}):`,
          error,
        )
        await new Promise((resolve) => setTimeout(resolve, 3000))
        continue
      }
      console.warn('amp-api: 请求最终失败:', error)
      return result
    }
  }

  return result
}

/**
 * Batch-fetch app metadata (screenshots + hasInAppPurchases) via amp-api.
 * Returns a Map from trackId to AppMetadataResult.
 */
export async function getAppMetadataByAmpApi(
  appIds: Array<string | number>,
  region: Region,
  maxRetries = 2,
): Promise<Map<number, AppMetadataResult>> {
  const result = new Map<number, AppMetadataResult>()

  const token = getAmpApiToken(region)
  if (!token) {
    console.warn('amp-api: token 未初始化，跳过元数据获取')
    return result
  }

  const idsParam = appIds.join(',')
  const url = `https://amp-api-edge.apps.apple.com/v1/catalog/${region}/apps?ids=${idsParam}&platform=web&additionalPlatforms=iphone,ipad&extend=screenshotsByType`

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const { ok, status, data: json, rawText } = await fetchJsonWithTimeout<any>(
        url,
        {
          headers: {
            Authorization: `Bearer ${token}`,
            Origin: 'https://apps.apple.com',
            Accept: 'application/json',
            'User-Agent': 'Mozilla/5.0',
          },
        },
        AMP_API_TIMEOUT_MS,
      )

      if (!ok) {
        if (rawText.includes('API capacity exceeded') && attempt < maxRetries) {
          console.warn(
            `amp-api: API 容量超限，${3}s 后重试 (${attempt + 1}/${maxRetries})`,
          )
          await new Promise((resolve) => setTimeout(resolve, 3000))
          continue
        }
        console.warn(`amp-api: HTTP ${status} - ${rawText.slice(0, 200)}`)
        return result
      }

      const data = json?.data
      if (!Array.isArray(data)) return result

      for (const item of data) {
        const id = parseInt(item.id, 10)
        if (isNaN(id)) continue

        const attributes = item.attributes
        const ios = attributes?.platformAttributes?.ios
        const screenshots = extractScreenshotsFromAttributes(attributes)
        const hasInAppPurchases: boolean | undefined = ios?.hasInAppPurchases

        result.set(id, {
          screenshotUrls: screenshots.screenshotUrls,
          ipadScreenshotUrls: screenshots.ipadScreenshotUrls,
          hasInAppPurchases,
        })
      }

      return result
    } catch (error) {
      if (attempt < maxRetries) {
        console.warn(
          `amp-api: 请求失败，${3}s 后重试 (${attempt + 1}/${maxRetries}):`,
          error,
        )
        await new Promise((resolve) => setTimeout(resolve, 3000))
        continue
      }
      console.warn('amp-api: 元数据请求最终失败:', error)
      return result
    }
  }

  return result
}

const SCREENSHOT_LOOKUP_BATCH_SIZE = 200
const SCREENSHOT_LOOKUP_MAX_ATTEMPTS = 3
const SCREENSHOT_LOOKUP_TIMEOUT_MS = 15_000
const SCREENSHOT_LOOKUP_RETRY_DELAY_MS = 1_000
const SCREENSHOT_LOOKUP_REGIONS: Record<Region, Region[]> = {
  cn: ['cn', 'hk', 'us'],
  hk: ['hk', 'cn', 'us'],
  mo: ['mo', 'hk', 'us'],
  tw: ['tw', 'hk', 'us'],
  us: ['us', 'cn', 'hk'],
  tr: ['tr', 'us', 'cn'],
  pt: ['pt', 'us', 'cn'],
}

type ScreenshotLookupFetch = typeof nodeFetch

function hasScreenshots(item: any): boolean {
  return (Array.isArray(item?.screenshotUrls) && item.screenshotUrls.length > 0) ||
    (Array.isArray(item?.ipadScreenshotUrls) && item.ipadScreenshotUrls.length > 0)
}

/**
 * Fallback: Batch-fetch screenshots via the public iTunes Lookup API.
 * Try the requested storefront first, then a small set of nearby/global stores
 * for IDs that are unavailable there or have no screenshot metadata.
 */
export async function getScreenshotsByLookup(
  appIds: Array<string | number>,
  region: Region,
  fetchImpl: ScreenshotLookupFetch = nodeFetch,
): Promise<Map<number, ScreenshotResult>> {
  const result = new Map<number, ScreenshotResult>()
  const countryStats: Record<string, { queried: number; hits: number }> = {}
  const lookupRegions = SCREENSHOT_LOOKUP_REGIONS[region]
  const appIdBatches: Array<Array<string | number>> = []

  for (let i = 0; i < appIds.length; i += SCREENSHOT_LOOKUP_BATCH_SIZE) {
    appIdBatches.push(appIds.slice(i, i + SCREENSHOT_LOOKUP_BATCH_SIZE))
  }

  let stopAfterServiceError = false

  for (const country of lookupRegions) {
    if (stopAfterServiceError) break

    for (const batch of appIdBatches) {
      const unresolvedIds = batch.filter((id) => !result.has(Number(id)))
      if (unresolvedIds.length === 0) continue

      countryStats[country] ||= { queried: 0, hits: 0 }
      countryStats[country].queried += unresolvedIds.length
      const idsParam = unresolvedIds.join(',')
      const url = `https://itunes.apple.com/lookup?id=${idsParam}&country=${country}`
      let json: any = null
      let lastStatus = 0
      let lastError = ''

      for (let attempt = 1; attempt <= SCREENSHOT_LOOKUP_MAX_ATTEMPTS; attempt++) {
        const controller = new AbortController()
        const timeoutId = setTimeout(
          () => controller.abort(),
          SCREENSHOT_LOOKUP_TIMEOUT_MS,
        )

        try {
          const response = await fetchImpl(url, {
            headers: {
              Accept: 'application/json',
              'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
            },
            signal: controller.signal,
          })

          if (!response.ok) {
            lastStatus = response.status
            lastError = `HTTP ${response.status}`
            if (
              attempt < SCREENSHOT_LOOKUP_MAX_ATTEMPTS &&
              (response.status === 429 || response.status >= 500)
            ) {
              await sleep(SCREENSHOT_LOOKUP_RETRY_DELAY_MS * attempt)
              continue
            }
            break
          }

          json = await response.json()
          lastError = ''
          break
        } catch (error) {
          lastError = String((error as Error)?.message || error)
          if (attempt < SCREENSHOT_LOOKUP_MAX_ATTEMPTS) {
            await sleep(SCREENSHOT_LOOKUP_RETRY_DELAY_MS * attempt)
          }
        } finally {
          clearTimeout(timeoutId)
        }
      }

      if (!Array.isArray(json?.results)) {
        console.warn(
          `iTunes lookup 截图回退失败 (${country}, ${unresolvedIds.length} IDs): ${lastError || `invalid response${lastStatus ? ` HTTP ${lastStatus}` : ''}`}`,
        )
        if (lastStatus === 429 || lastStatus >= 500) {
          stopAfterServiceError = true
          break
        }
        continue
      }

      for (const item of json.results) {
        const id = Number(item?.trackId)
        if (!Number.isFinite(id) || !hasScreenshots(item)) continue

        const screenshotUrls = Array.isArray(item.screenshotUrls)
          ? item.screenshotUrls
          : []
        const ipadScreenshotUrls = Array.isArray(item.ipadScreenshotUrls)
          ? item.ipadScreenshotUrls
          : []
        result.set(id, { screenshotUrls, ipadScreenshotUrls })
        countryStats[country].hits++
      }
    }
  }

  const stats = lookupRegions
    .map((country) => {
      const countryStat = countryStats[country]
      return countryStat
        ? `${country}: 查询 ${countryStat.queried}, 补图 ${countryStat.hits}`
        : ''
    })
    .filter(Boolean)
    .join(' | ')
  console.log(`iTunes lookup 截图回退统计: ${stats || '无待查询应用'}`)

  return result
}

export async function getScreenshotsByAppStorePage(
  appIds: Array<string | number>,
  region: Region,
): Promise<Map<number, ScreenshotResult>> {
  const result = new Map<number, ScreenshotResult>()

  for (const appId of appIds) {
    const url = `https://apps.apple.com/${region}/app/id${appId}`

    try {
      const { ok, status, text: html } = await fetchTextWithTimeout(
        url,
        {
          headers: {
            Accept: 'text/html',
            'User-Agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
          },
        },
        PAGE_FALLBACK_TIMEOUT_MS,
      )

      if (!ok) {
        console.warn(`App Store 页面截图兜底返回 HTTP ${status} (${region}/${appId})`)
        continue
      }

      const screenshotUrls = extractPageScreenshots(html, 'product_media_phone_')
      const ipadScreenshotUrls = extractPageScreenshots(html, 'product_media_pad_')

      if (screenshotUrls.length > 0 || ipadScreenshotUrls.length > 0) {
        result.set(Number(appId), {
          screenshotUrls,
          ipadScreenshotUrls,
        })
      }
    } catch (error) {
      console.warn(`App Store 页面截图兜底失败 (${region}/${appId}):`, error)
    }
  }

  return result
}
