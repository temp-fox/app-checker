import { chromium, Browser, Page } from 'playwright'

const maxPages = 5
const CLOSE_TIMEOUT_MS = 10_000
let browser: Browser | null = null
let initializingPromise: Promise<void> | null = null
let pages: Page[] = []
let pagePool: Page[] = []
let waitingQueue: Array<(page: Page) => void> = []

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
  } catch (e) {
    console.error(`${label} close error`, e)
    return false
  } finally {
    if (timeoutId) clearTimeout(timeoutId)
  }
}

async function getNewPage(): Promise<Page> {
  if (!browser || !browser.isConnected()) {
    throw new Error('Playwright browser is not connected')
  }
  const page = await browser.newPage()
  await page.route('**/*', (route) => {
    const resourceType = route.request().resourceType()

    if (resourceType !== 'document') {
      route.abort().catch(() => {})
      return
    }

    route.continue().catch(() => {})
  })

  return page
}

async function initialize(): Promise<void> {
  if (browser && browser.isConnected()) return
  if (initializingPromise) {
    await initializingPromise
    return
  }

  initializingPromise = (async () => {
    browser = await chromium.launch({
      headless: true,
      args: [
        '--no-sandbox',
        '--disable-setuid-sandbox',
        '--disable-dev-shm-usage',
        '--disable-gpu',
      ],
    })

    for (let i = 0; i < maxPages; i++) {
      const page = await getNewPage()
      pages.push(page)
      pagePool.push(page)
    }
  })()

  try {
    await initializingPromise
  } finally {
    initializingPromise = null
  }
}

async function getPage(): Promise<Page> {
  if (!browser || !browser.isConnected()) {
    await initialize()
  }

  while (pagePool.length > 0) {
    const page = pagePool.pop() as Page
    if (!page.isClosed()) {
      return page
    }
    pages = pages.filter((p) => p !== page)
  }

  if (pages.length < maxPages * 2) {
    const page = await getNewPage()
    pages.push(page)
    return page
  }

  return new Promise((resolve) => {
    waitingQueue.push(resolve)
  })
}

async function releasePage(page: Page): Promise<void> {
  // 页面已崩溃或关闭时，不放回池中；若有等待者则补建一个新页面
  if (page.isClosed()) {
    pages = pages.filter((p) => p !== page)
    if (waitingQueue.length > 0 && browser && browser.isConnected()) {
      try {
        const replacement = await getNewPage()
        pages.push(replacement)
        const resolve = waitingQueue.shift()
        if (resolve) {
          resolve(replacement)
          return
        }
        pagePool.push(replacement)
      } catch (e) {
        console.error('重建 Playwright 页面失败:', e)
      }
    }
    return
  }

  if (waitingQueue.length > 0) {
    const resolve = waitingQueue.shift()
    if (resolve) {
      resolve(page)
      return
    }
  }

  if (pages.includes(page) && !pagePool.includes(page)) {
    pagePool.push(page)
  }
}

async function close(): Promise<void> {
  if (browser) {
    const targetBrowser = browser
    const browserProcess =
      typeof (targetBrowser as any).process === 'function'
        ? (targetBrowser as any).process()
        : null
    const targetPages = [...pages]

    browser = null
    pages = []
    pagePool = []
    waitingQueue = []

    for (const page of targetPages) {
      if (!page.isClosed()) {
        await closeWithTimeout(page.close(), 3_000, 'playwright page')
      }
    }

    const closed = await closeWithTimeout(
      targetBrowser.close(),
      CLOSE_TIMEOUT_MS,
      'playwright browser',
    )
    if (!closed && browserProcess && !browserProcess.killed) {
      console.warn('playwright browser close 超时，强制结束浏览器进程')
      browserProcess.kill()
    }
  }
}

// 创建单例实例
export default {
  initialize,
  getPage,
  releasePage,
  close,
}
