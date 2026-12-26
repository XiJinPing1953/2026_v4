'use strict'

// 五车白名单：严格保留前导零，808 按完整 12 位报文标识精确匹配
const FLEET_WHITELIST = Object.freeze([
  {
    plate: '冀A11MZ2',
    hualanTerminal: '7584487',
    jt808Id: '040257584487',
    color: '#006dbe'
  },
  {
    plate: '冀A19E6T',
    hualanTerminal: '31064338926',
    jt808Id: '031064338926',
    color: '#077555'
  },
  {
    plate: '冀A24036',
    hualanTerminal: '4162530',
    jt808Id: '040021058125',
    color: '#b14908'
  },
  {
    plate: '冀A38U7G',
    hualanTerminal: '4162302',
    jt808Id: '040021058128',
    color: '#7a42bf'
  },
  {
    plate: '冀AB57Y2',
    hualanTerminal: '7581048',
    jt808Id: '040257581048',
    color: '#bb2449'
  }
])

const ALLOWED_PLATES = Object.freeze(FLEET_WHITELIST.map((v) => v.plate))
const ALLOWED_PLATE_SET = new Set(ALLOWED_PLATES)
const FLEET_BY_PLATE = new Map(FLEET_WHITELIST.map((v) => [v.plate, v]))
const FLEET_BY_808_ID = new Map(FLEET_WHITELIST.map((v) => [v.jt808Id, v]))

// 视频仅通过纯链接跳转华兰平台，严禁携带任何账号、密码或会话凭据
const HUALAN_VIDEO_URL = 'http://4g.sjzhlkj.cn:9999/'

// 轨迹与新鲜度判定阈值（秒）
const TRACK_THRESHOLDS = Object.freeze({
  MAX_INTERP_SPAN_SEC: 90,        // 短间隔线性插值上限（秒）
  MAX_INTERP_SPEED_KMH: 140,      // 插值最大合理推算速度（km/h）
  MIN_INTERP_MOVE_M: 5,           // 超过 5 米才标记为估算移动
  GAP_SEC: 360,                   // 超过 6 分钟未上报标记为定位中断（停车常见 300s 心跳）
  SEGMENT_BREAK_SEC: 360,         // 轨迹画线断线阈值（秒）
  FRESH_LIVE_SEC: 120,            // 2 分钟内：实时
  FRESH_PARKED_SEC: 420,          // 7 分钟内：停车心跳正常（车机停放常 300s 上报）
  FRESH_STALE_SEC: 900,           // 15 分钟内：滞后；超过则标记中断
  PRIOR_LOOKBACK_SEC: 24 * 3600,  // 起点前最近一次有效定位最大回溯 24 小时
  MAX_QUERY_SPAN_SEC: 48 * 3600,  // 单次接口查询最大时间跨度 48 小时
  MAX_PAGE_LIMIT: 10000,          // 单次分页最大点数
  DB_LIMIT_BYTES: 1024 * 1024 * 1024 // ECS xt809 LimitFSIZE=1073741824 / max_page_count=262144
})

// 厂站电子围栏（WGS84，基于五车实测驻站坐标标定，含滞回防抖半径用于切分出站/回站趟次）
const STATION_FENCE = Object.freeze({
  name: '无极县新拓能源开发有限公司东丰庄加气站',
  shortName: '东丰庄加气站',
  lon: 114.9075,
  lat: 38.1257,
  enterRadiusM: 260,      // 回到距站 <= 260m 视为回站
  leaveRadiusM: 360,      // 离开距站 > 360m 视为出站
  minTripMaxDistM: 600    // 单趟最远离站 >= 600m 才确认是一次真实出站任务（过滤站口挪车）
})

const DEFAULT_ECS_HOST = 'root@47.94.226.70'
const DEFAULT_ECS_DB_PATH = '/var/lib/xt809/points.db'

function normalizePlate(value) {
  return String(value ?? '').trim().toUpperCase().replace(/\s+/g, '')
}

function normalizeBottleNo(value) {
  return String(value ?? '').trim().toUpperCase().replace(/\s+/g, '')
}

module.exports = {
  FLEET_WHITELIST,
  ALLOWED_PLATES,
  ALLOWED_PLATE_SET,
  FLEET_BY_PLATE,
  FLEET_BY_808_ID,
  HUALAN_VIDEO_URL,
  TRACK_THRESHOLDS,
  STATION_FENCE,
  DEFAULT_ECS_HOST,
  DEFAULT_ECS_DB_PATH,
  normalizePlate,
  normalizeBottleNo
}
