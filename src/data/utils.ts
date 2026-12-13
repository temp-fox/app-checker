import dayjs from 'dayjs'
import utcPlugin from 'dayjs/plugin/utc'
import timezonePlugin from 'dayjs/plugin/timezone'
import nodeFetch from 'node-fetch'
import type { RequestInit, Response } from 'node-fetch'
import { regionTimezoneMap } from 'appinfo.config'

dayjs.extend(utcPlugin)
dayjs.extend(timezonePlugin)

export function getRegionDate(region: Region, timestamp: number) {
  const timezone = regionTimezoneMap[region]
  return dayjs(timestamp).tz(timezone).format('YYYY/MM/DD')
}

export function getAppStoreUrl(region: Region, id: string | number) {
  return `https://apps.apple.com/${region}/app/id${id}`
}

/**
 * 带完整生命周期超时控制的 fetch 包装：
 * 超时覆盖从发起请求到自定义读体回调（如 res.text()/res.json()）全部结束，
 * 避免仅在收到响应头时清除定时器导致读响应体阶段永久挂起。
 */
export async function withFetchTimeout<T>(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = 15_000,
  consume: (res: Response) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)

  try {
    const response = await nodeFetch(url, {
      ...init,
      signal: controller.signal as any,
    })
    return await consume(response)
  } finally {
    clearTimeout(timeoutId)
  }
}

export async function fetchTextWithTimeout(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = 15_000,
): Promise<{ ok: boolean; status: number; statusText: string; headers: Response['headers']; text: string }> {
  return withFetchTimeout(url, init, timeoutMs, async (res) => {
    const text = await res.text()
    return {
      ok: res.ok,
      status: res.status,
      statusText: res.statusText,
      headers: res.headers,
      text,
    }
  })
}

export async function fetchJsonWithTimeout<T = any>(
  url: string | URL,
  init: RequestInit = {},
  timeoutMs = 15_000,
): Promise<{ ok: boolean; status: number; statusText: string; data: T | null; rawText: string }> {
  return withFetchTimeout(url, init, timeoutMs, async (res) => {
    const rawText = await res.text()
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        statusText: res.statusText,
        data: null,
        rawText,
      }
    }
    const data = JSON.parse(rawText) as T
    return {
      ok: true,
      status: res.status,
      statusText: res.statusText,
      data,
      rawText,
    }
  })
}
