import { HttpsProxyAgent } from 'https-proxy-agent'
import React, { render } from 'jsx-to-md'
import { start, end } from './timer'
import { isEmpty } from 'lodash'
import { getTranslate } from './i18n'
import { fetchJsonWithTimeout } from './utils'

const TELEGRAM_TIMEOUT_MS = 15_000
const TELEGRAM_MAX_MESSAGE_LEN = 3800

function escapeHtml(text?: string): string {
  if (!text) return ''
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

function renderDiscountItem(region: Region, discountInfo: DiscountInfo): string {
  const t = getTranslate(region)
  const { trackName, trackViewUrl, discounts = [] } = discountInfo

  const { price, inAppPurchase } = discounts.reduce(
    (res, discount) => {
      const { type, name, from, to, range } = discount
      function getContent() {
        return (
          <>
            <b>{escapeHtml(name)}</b>: <s>{escapeHtml(from)}</s> →{' '}
            {escapeHtml(to)} {escapeHtml(range)}
            {'\n'}
          </>
        )
      }

      const content = getContent()

      if (type === 'price') {
        res.price = content
      } else {
        res.inAppPurchase.push(
          res.inAppPurchase.length === 0 ? (
            <>
              {t('App 内购买项目')}:{'\n'}
              {content}
            </>
          ) : (
            content
          ),
        )
      }

      return res
    },
    {
      price: '' as any,
      inAppPurchase: [],
    },
  )

  if (price) {
    inAppPurchase.unshift(price)
  }

  return render(
    <>
      {'\n'}
      <a href={escapeHtml(trackViewUrl)}>
        <b>{escapeHtml(trackName)}</b>
      </a>
      {'\n'}
      {inAppPurchase}
    </>,
  )
}

function getMessages(region: Region, discountInfos: DiscountInfo[]): string[] {
  const t = getTranslate(region)
  const header = render(
    <>
      <b>
        {t(
          '{0}有{p1款应用}正在打折',
          `App Store（${region.toUpperCase()}）`,
          discountInfos.length,
        )}
      </b>
      {'\n'}
    </>,
  )

  const messages: string[] = []
  let current = header

  for (const discountInfo of discountInfos) {
    const itemText = renderDiscountItem(region, discountInfo)
    if (
      current.length + itemText.length > TELEGRAM_MAX_MESSAGE_LEN &&
      current !== header
    ) {
      messages.push(current)
      current = itemText.trimStart()
    } else {
      current += itemText
    }
  }

  if (current) {
    messages.push(current)
  }

  return messages
}

async function sendMessage(
  telegramBotToken: string,
  chatId: string,
  message: string,
  disabledLinkPreview: boolean,
  proxy?: string,
) {
  try {
    const { ok, status, data: res, rawText } = await fetchJsonWithTimeout<{
      ok: boolean
      description: string
    }>(
      `https://api.telegram.org/bot${telegramBotToken}/sendMessage`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        agent: proxy ? new HttpsProxyAgent(proxy) : undefined,
        body: JSON.stringify({
          chat_id: chatId,
          text: message,
          parse_mode: 'HTML',
          link_preview_options: {
            is_disabled: disabledLinkPreview,
          },
        }),
      },
      TELEGRAM_TIMEOUT_MS,
    )

    if (!ok || !res?.ok) {
      throw res?.description || `HTTP ${status}: ${rawText.slice(0, 200)}`
    }
  } catch (error) {
    console.error('Telegram Bot sendMessage failed：\n', error)
  }
}

export default async function pushTelegramNotification(
  regionDiscountInfos: RegionDiscountInfo,
) {
  start('pushTelegramNotification')
  const telegramBotToken = process.env.TELEGRAM_BOT_TOKEN?.trim()
  if (!telegramBotToken) {
    console.info('未配置 TELEGRAM_BOT_TOKEN，跳过 Telegram 通知推送')
    end('pushTelegramNotification')
    return
  }

  const chatId = process.env.TELEGRAM_CHAT_ID?.trim() || '@appstore_discounts'
  const isLocalDev = process.env.IS_LOCAL_DEV
  const tempRegionDiscountInfos = Object.entries(regionDiscountInfos)
  for (let i = 0; i < tempRegionDiscountInfos.length; i++) {
    const [region, discountInfos] = tempRegionDiscountInfos[i]
    if (isEmpty(discountInfos)) continue
    const messages = getMessages(region as Region, discountInfos)
    for (const msg of messages) {
      await sendMessage(
        telegramBotToken,
        chatId,
        msg,
        discountInfos.length > 1,
        isLocalDev ? 'http://127.0.0.1:7997' : undefined,
      )
    }
  }
  end('pushTelegramNotification')
}
