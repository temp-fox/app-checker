import React, { render, H3, Bold, Link } from 'jsx-to-md'
import { start, end } from './timer'
import { isEmpty } from 'lodash'
import { getTranslate } from './i18n'
import { fetchJsonWithTimeout } from './utils'

const DINGTALK_TIMEOUT_MS = 15_000
const DINGTALK_MAX_BYTES = 18_000

function getMessages(region: Region, discountInfos: DiscountInfo[]): string[] {
  const t = getTranslate(region)
  const br = `

  `

  const header = render(
    <>
      <H3>
        {t(
          '{0}有{p1款应用}正在打折',
          `App Store（${region.toUpperCase()}）`,
          discountInfos.length,
        )}
      </H3>
      <br />
    </>,
  )

  const messages: string[] = []
  let current = header

  for (const discountInfo of discountInfos) {
    const { trackName, trackViewUrl, discounts = [] } = discountInfo

    const { price, inAppPurchase } = discounts.reduce(
      (res, discount) => {
        const { type, name, from, to, range } = discount
        function getContent() {
          return (
            <>
              <Bold>{name}</Bold>: <s>{from}</s> → {to} {range}
              {br}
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
                <Bold>{t('App 内购买项目')}</Bold>:{br}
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

    const itemText = render(
      <>
        {br}
        <Bold>{render(<Link href={trackViewUrl}>{trackName}</Link>)}</Bold>
        {br}
        {inAppPurchase}
      </>,
    )

    if (
      Buffer.byteLength(current + itemText, 'utf-8') > DINGTALK_MAX_BYTES &&
      current !== header
    ) {
      messages.push(current)
      current = itemText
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
  dingTalkAccessToken: string,
  title: string,
  message: string,
) {
  try {
    const { ok, status, data: res, rawText } = await fetchJsonWithTimeout<{
      errcode: number
      errmsg: string
    }>(
      `https://oapi.dingtalk.com/robot/send?access_token=${dingTalkAccessToken}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          msgtype: 'markdown',
          markdown: {
            title,
            text: message,
          },
        }),
      },
      DINGTALK_TIMEOUT_MS,
    )

    if (!ok || !res) {
      throw `HTTP ${status}: ${rawText.slice(0, 200)}`
    }

    const { errcode, errmsg } = res

    if (errcode !== 0) {
      throw errmsg
    }
  } catch (error) {
    console.error('DingTalk sendMessage failed：\n', error)
  }
}

export default async function pushDingTalkNotification(
  regionDiscountInfos: RegionDiscountInfo,
) {
  start('pushDingTalkNotification')
  const dingTalkBotToken = process.env.DING_TALK_BOT_TOKEN?.trim()
  if (!dingTalkBotToken) {
    console.info('未配置 DING_TALK_BOT_TOKEN，跳过钉钉通知推送')
    end('pushDingTalkNotification')
    return
  }

  const tempRegionDiscountInfos = Object.entries(regionDiscountInfos)
  for (let i = 0; i < tempRegionDiscountInfos.length; i++) {
    const [region, discountInfos] = tempRegionDiscountInfos[i]
    if (isEmpty(discountInfos)) continue
    const messages = getMessages(region as Region, discountInfos)
    const t = getTranslate(region as Region)
    const title = t(
      '{0}有{p1款应用}正在打折',
      `App Store（${region.toUpperCase()}）`,
      discountInfos.length,
    )

    for (const msg of messages) {
      await sendMessage(dingTalkBotToken, title, msg)
    }
  }
  end('pushDingTalkNotification')
}
