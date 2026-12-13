const state: Record<
  string,
  {
    start: number
    end: number
    accumulatedMs: number
    running: boolean
  }
> = {}

function start(key: string) {
  const timestamp = Date.now()
  const existing = state[key]
  if (existing && existing.running) {
    console.warn(`${key}已经在运行，重置本次开始时间`)
    existing.start = timestamp
    return
  }
  console.info(`${key} 开始`)

  state[key] = {
    start: timestamp,
    end: timestamp,
    accumulatedMs: existing ? existing.accumulatedMs : 0,
    running: true,
  }
}

function end(key: string) {
  const existing = state[key]
  if (!existing || !existing.running) {
    console.error(`${key}并未开始`)
    return
  }
  console.info(`${key} 结束`)
  const now = Date.now()
  existing.end = now
  existing.accumulatedMs += Math.max(0, now - existing.start)
  existing.running = false
}

function getDistance(difference: number) {
  if (difference <= 0) return `0s`

  // 将差值转换为小时、分钟和秒
  const hours = Math.floor(difference / (1000 * 60 * 60))
  const minutes = Math.floor((difference % (1000 * 60 * 60)) / (1000 * 60))
  const seconds = (difference % (1000 * 60)) / 1000

  let res = ''

  if (hours !== 0) {
    res += `${hours}h`
  }

  if (minutes !== 0) {
    res += `${minutes}m`
  }

  if (seconds !== 0) {
    res += `${seconds}s`
  }

  return res
}

function summarize() {
  const sum = Object.entries(state).reduce((res, [key, time]) => {
    const totalMs = time.running
      ? time.accumulatedMs + Math.max(0, Date.now() - time.start)
      : time.accumulatedMs
    res[key] = getDistance(totalMs)
    console.info(`${key} 耗时：${res[key]}`)
    return res
  }, {})

  return sum as Record<string, string>
}

export { start, end, summarize }
