'use strict'

// WGS84 <-> GCJ-02（高德火星坐标）精确转换与防双重转换模块
const PI = Math.PI
const A = 6378245.0
const EE = 0.00669342162296594323

function outOfChina(lon, lat) {
  return lon < 72.004 || lon > 137.8347 || lat < 0.8293 || lat > 55.8271
}

function transformLat(x, y) {
  let ret = -100.0 + 2.0 * x + 3.0 * y + 0.2 * y * y + 0.1 * x * y + 0.2 * Math.sqrt(Math.abs(x))
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  ret += ((20.0 * Math.sin(y * PI) + 40.0 * Math.sin((y / 3.0) * PI)) * 2.0) / 3.0
  ret += ((160.0 * Math.sin((y / 12.0) * PI) + 320.0 * Math.sin((y * PI) / 30.0)) * 2.0) / 3.0
  return ret
}

function transformLon(x, y) {
  let ret = 300.0 + x + 2.0 * y + 0.1 * x * x + 0.1 * x * y + 0.1 * Math.sqrt(Math.abs(x))
  ret += ((20.0 * Math.sin(6.0 * x * PI) + 20.0 * Math.sin(2.0 * x * PI)) * 2.0) / 3.0
  ret += ((20.0 * Math.sin(x * PI) + 40.0 * Math.sin((x / 3.0) * PI)) * 2.0) / 3.0
  ret += ((150.0 * Math.sin((x / 12.0) * PI) + 300.0 * Math.sin((x / 30.0) * PI)) * 2.0) / 3.0
  return ret
}

function wgs84ToGcj02(lon, lat) {
  if (outOfChina(lon, lat)) return { lon, lat }
  let dLat = transformLat(lon - 105.0, lat - 35.0)
  let dLon = transformLon(lon - 105.0, lat - 35.0)
  const radLat = (lat / 180.0) * PI
  let magic = Math.sin(radLat)
  magic = 1 - EE * magic * magic
  const sqrtMagic = Math.sqrt(magic)
  dLat = (dLat * 180.0) / (((A * (1 - EE)) / (magic * sqrtMagic)) * PI)
  dLon = (dLon * 180.0) / ((A / sqrtMagic) * Math.cos(radLat) * PI)
  return { lon: lon + dLon, lat: lat + dLat }
}

// 迭代高精度反解 GCJ-02 -> WGS84（误差 < 0.01 米）
function gcj02ToWgs84(lon, lat) {
  if (outOfChina(lon, lat)) return { lon, lat }
  let wLon = lon
  let wLat = lat
  for (let i = 0; i < 6; i += 1) {
    const g = wgs84ToGcj02(wLon, wLat)
    const dLon = g.lon - lon
    const dLat = g.lat - lat
    wLon -= dLon
    wLat -= dLat
    if (Math.abs(dLon) < 1e-9 && Math.abs(dLat) < 1e-9) break
  }
  return { lon: wLon, lat: wLat }
}

function haversineMeters(lon1, lat1, lon2, lat2) {
  const R = 6371000
  const toRad = (deg) => (deg * PI) / 180
  const dLat = toRad(lat2 - lat1)
  const dLon = toRad(lon2 - lon1)
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2
  return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a))
}

/**
 * 依据源点 coord_flag 转换为目标地图坐标系，严格避免双重转换。
 * coordFlag:
 *   0 -> 原始 WGS84（JT/T 808 状态位 bit5=0）
 *   1 -> 已加密 GCJ-02（JT/T 808 状态位 bit5=1）
 * targetDatum: 'gcj02'（高德底图） | 'wgs84'（OSM 底图）
 */
function toMapCoords(lon, lat, coordFlag = 0, targetDatum = 'gcj02') {
  const srcDatum = Number(coordFlag) === 1 ? 'gcj02' : 'wgs84'
  if (srcDatum === targetDatum) {
    return { lon, lat, srcDatum, targetDatum, converted: false, shiftMeters: 0 }
  }
  const out = targetDatum === 'gcj02' ? wgs84ToGcj02(lon, lat) : gcj02ToWgs84(lon, lat)
  return {
    lon: Number(out.lon.toFixed(6)),
    lat: Number(out.lat.toFixed(6)),
    srcDatum,
    targetDatum,
    converted: true,
    shiftMeters: Number(haversineMeters(lon, lat, out.lon, out.lat).toFixed(1))
  }
}

module.exports = {
  wgs84ToGcj02,
  gcj02ToWgs84,
  haversineMeters,
  toMapCoords
}
