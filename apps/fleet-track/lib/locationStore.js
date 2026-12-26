'use strict'

const { spawn } = require('child_process')
const {
  ALLOWED_PLATES,
  ALLOWED_PLATE_SET,
  TRACK_THRESHOLDS,
  DEFAULT_ECS_HOST,
  DEFAULT_ECS_DB_PATH,
  normalizePlate
} = require('./constants')
const { parseBjTimeToSec, secToBjIso, nowBjSec } = require('./clock')
const { normalizeFixRow, freshnessStatus } = require('./trackEngine')

// 受控参数化只读 SQLite 查询 Python 脚本（兼容 Python 3.6.8+）
// 严禁拼接 SQL、严禁写库、严禁读取 /etc/xt809/config.json 或任何凭据
const RO_SQLITE_PYTHON = `
import sys, json, sqlite3, os, datetime, subprocess, re, ast, collections

req = json.loads(sys.stdin.read() or '{}')
db_path = req.get('db_path') or '/var/lib/xt809/points.db'
op = req.get('op')
allowed = ['冀A11MZ2', '冀A19E6T', '冀A24036', '冀A38U7G', '冀AB57Y2']
allowed_set = set(allowed)

if not os.path.exists(db_path):
    print(json.dumps({'ok': False, 'error': 'db_not_found'}))
    sys.exit(0)

conn = sqlite3.connect('file:' + db_path + '?mode=ro', uri=True, timeout=3)
conn.row_factory = sqlite3.Row
cur = conn.cursor()

def row_dict(r):
    return {
        'plate': r['plate'],
        'local_time': r['local_time'],
        'lon_e6': r['lon_e6'],
        'lat_e6': r['lat_e6'],
        'speed': r['speed'],
        'coord_flag': r['coord_flag'],
        'source': r['source']
    }

def read_service_status():
    if not req.get('include_service_status'):
        return None
    info = {'service_active': 'unknown', 'jt809': {'status': 'paused_password_mismatch', 'last_result': None, 'last_time': None, 'recent_attempts': 0}}
    try:
        p = subprocess.run(['systemctl', 'is-active', 'xt809'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=3)
        info['service_active'] = (p.stdout or '').strip() or 'unknown'
    except Exception:
        pass
    try:
        p = subprocess.run(['journalctl', '-u', 'xt809', '--since', '30 min ago', '--no-pager', '-n', '120'], stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=4)
        stats = collections.Counter()
        last_res = None
        last_ts = None
        attempts = 0
        for line in (p.stdout or '').splitlines():
            m = re.search(r'809 login length=(\\d+) result=(\\d+) reply=(\\w+)', line)
            if m:
                attempts += 1
                last_res = int(m.group(2))
                last_ts = line[:15]
                continue
            m2 = re.search(r'minute (\\{.*\\})', line)
            if m2:
                try:
                    for k, v in ast.literal_eval(m2.group(1)).items():
                        stats[k] += v
                except Exception:
                    pass
        info['recent_30m_stats'] = dict(stats)
        info['jt809'] = {
            'status': 'authenticated' if last_res == 0 else ('paused_password_mismatch' if last_res == 4 else ('auth_error_' + str(last_res) if last_res is not None else 'idle')),
            'last_result': last_res,
            'last_log_time': last_ts,
            'recent_30m_attempts': attempts
        }
    except Exception:
        pass
    return info

try:
    if op == 'status':
        file_bytes = os.path.getsize(db_path)
        page_size = cur.execute('PRAGMA page_size').fetchone()[0]
        page_count = cur.execute('PRAGMA page_count').fetchone()[0]
        journal_mode = cur.execute('PRAGMA journal_mode').fetchone()[0]
        total_rows = cur.execute('SELECT count(*) FROM fixes').fetchone()[0]
        sources = dict(cur.execute('SELECT source, count(*) FROM fixes GROUP BY source').fetchall())
        coord_flags = dict(cur.execute('SELECT coord_flag, count(*) FROM fixes GROUP BY coord_flag').fetchall())
        per_plate = []
        now_bj = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
        recent_30m_iso = (now_bj - datetime.timedelta(minutes=30)).strftime('%Y-%m-%dT%H:%M:%S')
        for plate in allowed:
            r = cur.execute(
                'SELECT count(*) AS cnt, min(local_time) AS min_t, max(local_time) AS max_t, max(speed) AS max_spd FROM fixes WHERE plate=?',
                (plate,)
            ).fetchone()
            recent_30m = cur.execute(
                'SELECT count(*) FROM fixes WHERE plate=? AND local_time>=?',
                (plate, recent_30m_iso)
            ).fetchone()[0]
            # 仅抽样最近 1000 条计算间隔统计，避免随数据库增长变为全表扫描
            recent_rows = cur.execute(
                'SELECT local_time FROM fixes WHERE plate=? ORDER BY local_time DESC LIMIT 1000',
                (plate,)
            ).fetchall()
            times = [datetime.datetime.strptime(x[0][:19], '%Y-%m-%dT%H:%M:%S') for x in reversed(recent_rows)]
            gaps = sorted(int((times[i] - times[i-1]).total_seconds()) for i in range(1, len(times)))
            per_plate.append({
                'plate': plate,
                'count': r['cnt'],
                'min_time': r['min_t'],
                'max_time': r['max_t'],
                'max_speed_kmh': (r['max_spd'] / 10.0) if r['max_spd'] is not None else None,
                'recent_30m': recent_30m,
                'gap_median_sec': gaps[len(gaps)//2] if gaps else None,
                'gap_max_sec': gaps[-1] if gaps else None
            })
        out = {
            'ok': True,
            'now_bj': now_bj.strftime('%Y-%m-%dT%H:%M:%S'),
            'db': {
                'file_bytes': file_bytes,
                'page_size': page_size,
                'page_count': page_count,
                'journal_mode': journal_mode,
                'total_rows': total_rows,
                'sources': sources,
                'coord_flags': coord_flags
            },
            'per_plate': per_plate,
            'service': read_service_status()
        }
        print(json.dumps(out, ensure_ascii=False))
    elif op == 'latest':
        plates = [p for p in (req.get('plates') or allowed) if p in allowed_set]
        rows = {}
        for plate in plates:
            r = cur.execute(
                'SELECT plate, local_time, lon_e6, lat_e6, speed, coord_flag, source FROM fixes WHERE plate=? ORDER BY local_time DESC LIMIT 1',
                (plate,)
            ).fetchone()
            rows[plate] = row_dict(r) if r else None
        print(json.dumps({'ok': True, 'rows': rows, 'service': read_service_status()}, ensure_ascii=False))
    elif op == 'history':
        plate = req.get('plate')
        if plate not in allowed_set:
            print(json.dumps({'ok': False, 'error': 'plate_not_allowed'}))
            sys.exit(0)
        from_iso = req['from_iso']
        to_iso = req['to_iso']
        limit = min(max(int(req.get('limit', 5000)), 1), 10000)
        offset = max(int(req.get('offset', 0)), 0)
        include_prior = bool(req.get('include_prior', True))
        prior_floor = req.get('prior_floor_iso') or '2000-01-01T00:00:00'
        total = cur.execute(
            'SELECT count(*) FROM fixes WHERE plate=? AND local_time>=? AND local_time<=?',
            (plate, from_iso, to_iso)
        ).fetchone()[0]
        pts = [row_dict(r) for r in cur.execute(
            'SELECT plate, local_time, lon_e6, lat_e6, speed, coord_flag, source FROM fixes WHERE plate=? AND local_time>=? AND local_time<=? ORDER BY local_time ASC LIMIT ? OFFSET ?',
            (plate, from_iso, to_iso, limit, offset)
        ).fetchall()]
        prior = None
        if include_prior and offset == 0:
            pr = cur.execute(
                'SELECT plate, local_time, lon_e6, lat_e6, speed, coord_flag, source FROM fixes WHERE plate=? AND local_time<? AND local_time>=? ORDER BY local_time DESC LIMIT 1',
                (plate, from_iso, prior_floor)
            ).fetchone()
            prior = row_dict(pr) if pr else None
        print(json.dumps({'ok': True, 'plate': plate, 'total': total, 'offset': offset, 'limit': limit, 'has_more': offset + len(pts) < total, 'prior': prior, 'points': pts}, ensure_ascii=False))
    elif op == 'range':
        plates = [p for p in (req.get('plates') or allowed) if p in allowed_set]
        from_iso = req['from_iso']
        to_iso = req['to_iso']
        limit_per_plate = min(max(int(req.get('limit_per_plate', 5000)), 1), 10000)
        include_prior = bool(req.get('include_prior', True))
        prior_floor = req.get('prior_floor_iso') or '2000-01-01T00:00:00'
        result = {}
        for plate in plates:
            total = cur.execute(
                'SELECT count(*) FROM fixes WHERE plate=? AND local_time>=? AND local_time<=?',
                (plate, from_iso, to_iso)
            ).fetchone()[0]
            pts = [row_dict(r) for r in cur.execute(
                'SELECT plate, local_time, lon_e6, lat_e6, speed, coord_flag, source FROM fixes WHERE plate=? AND local_time>=? AND local_time<=? ORDER BY local_time ASC LIMIT ?',
                (plate, from_iso, to_iso, limit_per_plate)
            ).fetchall()]
            prior = None
            if include_prior:
                pr = cur.execute(
                    'SELECT plate, local_time, lon_e6, lat_e6, speed, coord_flag, source FROM fixes WHERE plate=? AND local_time<? AND local_time>=? ORDER BY local_time DESC LIMIT 1',
                    (plate, from_iso, prior_floor)
                ).fetchone()
                prior = row_dict(pr) if pr else None
            result[plate] = {
                'total': total,
                'truncated': total > len(pts),
                'prior': prior,
                'points': pts
            }
        print(json.dumps({'ok': True, 'by_plate': result}, ensure_ascii=False))
    elif op == 'delta':
        since_map = req.get('since_map') or {}
        day_start = req.get('day_start_iso') or '2000-01-01T00:00:00'
        day_end = req.get('day_end_iso') or '2099-12-31T23:59:59'
        plates = [p for p in (req.get('plates') or allowed) if p in allowed_set]
        now_bj = datetime.datetime.utcnow() + datetime.timedelta(hours=8)
        by_plate = {}
        for plate in plates:
            since_iso = since_map.get(plate) or day_start
            if since_iso < day_start:
                since_iso = day_start
            today_count = cur.execute(
                'SELECT count(*) FROM fixes WHERE plate=? AND local_time>=? AND local_time<=?',
                (plate, day_start, day_end)
            ).fetchone()[0]
            raw_pts = cur.execute(
                'SELECT plate, local_time, lon_e6, lat_e6, speed, coord_flag, source FROM fixes WHERE plate=? AND local_time>=? AND local_time<=? ORDER BY local_time ASC LIMIT 2001',
                (plate, since_iso, day_end)
            ).fetchall()
            truncated = len(raw_pts) > 2000
            pts = [row_dict(r) for r in raw_pts[:2000]]
            latest_r = cur.execute(
                'SELECT plate, local_time, lon_e6, lat_e6, speed, coord_flag, source FROM fixes WHERE plate=? ORDER BY local_time DESC LIMIT 1',
                (plate,)
            ).fetchone()
            by_plate[plate] = {
                'points': pts,
                'today_count': today_count,
                'truncated': truncated,
                'latest': row_dict(latest_r) if latest_r else None
            }
        total_rows = cur.execute('SELECT count(*) FROM fixes').fetchone()[0]
        print(json.dumps({
            'ok': True,
            'now_bj': now_bj.strftime('%Y-%m-%dT%H:%M:%S'),
            'total_rows': total_rows,
            'by_plate': by_plate,
            'service': read_service_status()
        }, ensure_ascii=False))
    else:
        print(json.dumps({'ok': False, 'error': 'unknown_op'}))
finally:
    conn.close()
`.trim()

const RO_SQLITE_PYTHON_B64 = Buffer.from(RO_SQLITE_PYTHON, 'utf8').toString('base64')

function runPythonQuery({ mode, dbPath, sshHost, timeoutMs = 10000 }, payload) {
  return new Promise((resolve, reject) => {
    const input = JSON.stringify({ ...payload, db_path: dbPath })
    let cmd, args
    if (mode === 'ssh-ro') {
      cmd = 'ssh'
      args = [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=6',
        '-o', 'ServerAliveInterval=5',
        sshHost,
        `python3 -IB -c "import base64;exec(base64.b64decode('${RO_SQLITE_PYTHON_B64}').decode('utf-8'))"`
      ]
    } else {
      cmd = 'python3'
      args = ['-IB', '-c', RO_SQLITE_PYTHON]
    }

    const child = spawn(cmd, args, { stdio: ['pipe', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    let settled = false

    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      child.kill('SIGTERM')
      reject(new Error(`定位只读查询超时(${timeoutMs}ms)`))
    }, timeoutMs)

    child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8') })
    child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8') })
    child.on('error', (err) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code !== 0) {
        return reject(new Error(`定位查询进程退出(${code}): ${stderr.trim().slice(0, 240)}`))
      }
      try {
        const parsed = JSON.parse(stdout.trim())
        if (!parsed.ok) return reject(new Error(parsed.error || '定位查询失败'))
        resolve(parsed)
      } catch (e) {
        reject(new Error(`定位查询返回解析失败: ${stdout.slice(0, 200)}`))
      }
    })
    child.stdin.end(input)
  })
}

function validatePlateList(plates) {
  if (!plates || !plates.length) return [...ALLOWED_PLATES]
  const out = []
  for (const raw of plates) {
    const p = normalizePlate(raw)
    if (!ALLOWED_PLATE_SET.has(p)) {
      const err = new Error(`车牌 ${raw} 不在五车白名单内`)
      err.statusCode = 400
      throw err
    }
    if (!out.includes(p)) out.push(p)
  }
  return out
}

function validateTimeRange(fromInput, toInput) {
  const fromSec = parseBjTimeToSec(fromInput)
  const toSec = parseBjTimeToSec(toInput)
  if (fromSec == null || toSec == null) {
    const err = new Error('起止时间格式无效，请使用北京时间 YYYY-MM-DDTHH:MM:SS')
    err.statusCode = 400
    throw err
  }
  if (toSec <= fromSec) {
    const err = new Error('结束时间必须晚于开始时间')
    err.statusCode = 400
    throw err
  }
  if (toSec - fromSec > TRACK_THRESHOLDS.MAX_QUERY_SPAN_SEC) {
    const err = new Error(`单次查询跨度超过上限(${TRACK_THRESHOLDS.MAX_QUERY_SPAN_SEC / 3600}小时)，请分段查询`)
    err.statusCode = 400
    throw err
  }
  return { fromSec, toSec, fromIso: secToBjIso(fromSec), toIso: secToBjIso(toSec) }
}

function createLocationStore(options = {}) {
  const mode = options.mode || (options.dbPath && !options.sshHost ? 'sqlite' : 'ssh-ro')
  const dbPath = options.dbPath || DEFAULT_ECS_DB_PATH
  const sshHost = options.sshHost || DEFAULT_ECS_HOST
  const timeoutMs = options.timeoutMs || 10000
  const cacheTtlMs = options.cacheTtlMs ?? 4000
  const includeServiceStatus =
    options.includeServiceStatus ?? (mode === 'ssh-ro' || process.env.FLEET_TRACK_READ_SYSTEMD === '1')

  let statusCache = { at: 0, data: null }
  let latestCache = { at: 0, data: null }
  let statusInFlight = null
  let latestInFlight = null
  const deltaInFlight = new Map()

  async function getStatus({ bypassCache = false } = {}) {
    if (!bypassCache && statusCache.data && Date.now() - statusCache.at < cacheTtlMs) {
      return statusCache.data
    }
    if (!bypassCache && statusInFlight) return statusInFlight
    const run = (async () => {
      const raw = await runPythonQuery(
        { mode, dbPath, sshHost, timeoutMs },
        { op: 'status', include_service_status: includeServiceStatus }
      )
      const nowSec = parseBjTimeToSec(raw.now_bj) || nowBjSec()
      const totalRows = raw.db.total_rows || 0
      const bytesPerRow = totalRows > 0 ? raw.db.file_bytes / totalRows : 76
      const limitBytes = TRACK_THRESHOLDS.DB_LIMIT_BYTES
      const usedRatio = Number(((raw.db.file_bytes / limitBytes) * 100).toFixed(3))
      // 估算白天 5 车正常行驶日增约 10,000 点
      const estDailyBytes = 10000 * Math.max(bytesPerRow, 64)
      const estDaysRemaining = Math.floor((limitBytes - raw.db.file_bytes) / estDailyBytes)

      const perPlate = raw.per_plate.map((item) => {
        const maxSec = parseBjTimeToSec(item.max_time)
        const minSec = parseBjTimeToSec(item.min_time)
        const fresh = freshnessStatus(maxSec, nowSec)
        return {
          plate: item.plate,
          count: item.count,
          minTime: item.min_time,
          maxTime: item.max_time,
          coverageMinutes: minSec != null && maxSec != null ? Number(((maxSec - minSec) / 60).toFixed(1)) : 0,
          maxSpeedKmh: item.max_speed_kmh,
          recent30m: item.recent_30m,
          gapMedianSec: item.gap_median_sec,
          gapMaxSec: item.gap_max_sec,
          freshness: fresh
        }
      })

      const activeCount = perPlate.filter((p) => ['live', 'parked_ok'].includes(p.freshness.code)).length
      const minAll = perPlate.map((p) => p.minTime).filter(Boolean).sort()[0] || null
      const maxAll = perPlate.map((p) => p.maxTime).filter(Boolean).sort().slice(-1)[0] || null

      const data = {
        mode,
        nowBj: raw.now_bj,
        jt808: {
          status: activeCount === 5 ? 'healthy' : activeCount > 0 ? 'partial' : 'interrupted',
          activeVehicles: activeCount,
          totalVehicles: ALLOWED_PLATES.length,
          totalRows,
          sources: raw.db.sources,
          coordFlags: raw.db.coord_flags,
          earliestTime: minAll,
          latestTime: maxAll
        },
        jt809: raw.service?.jt809 || {
          status: 'paused_password_mismatch',
          note: '华兰待修正 809 密码，暂缓联调，不影响 808 定位采集'
        },
        serviceActive: raw.service?.service_active || (mode === 'sqlite' ? 'local-sqlite' : 'unknown'),
        recent30mStats: raw.service?.recent_30m_stats || null,
        capacity: {
          fileBytes: raw.db.file_bytes,
          limitBytes,
          usedPercent: usedRatio,
          pageSize: raw.db.page_size,
          pageCount: raw.db.page_count,
          journalMode: raw.db.journal_mode,
          estBytesPerRow: Math.round(bytesPerRow),
          estDaysRemainingAt10kRowsPerDay: estDaysRemaining,
          warning: usedRatio >= 70 ? `数据库已接近 ${limitBytes / 1048576} MiB 上限，请尽快归档` : null
        },
        perPlate
      }
      statusCache = { at: Date.now(), data }
      return data
    })()
    statusInFlight = run
    try {
      return await run
    } finally {
      if (statusInFlight === run) statusInFlight = null
    }
  }

  async function getLatest({ plates, bypassCache = false } = {}) {
    const validPlates = validatePlateList(plates)
    const isAll = validPlates.length === ALLOWED_PLATES.length
    if (isAll && !bypassCache && latestCache.data && Date.now() - latestCache.at < cacheTtlMs) {
      return latestCache.data
    }
    if (isAll && !bypassCache && latestInFlight) return latestInFlight
    const run = (async () => {
      const raw = await runPythonQuery(
        { mode, dbPath, sshHost, timeoutMs },
        { op: 'latest', plates: validPlates, include_service_status: includeServiceStatus }
      )
      const nowSec = nowBjSec()
      const vehicles = validPlates.map((plate) => {
        const fix = raw.rows[plate] ? normalizeFixRow(raw.rows[plate]) : null
        const freshness = freshnessStatus(fix ? fix.t : null, nowSec)
        return { plate, fix, freshness }
      })
      const result = {
        queriedAt: secToBjIso(nowSec),
        jt809: raw.service?.jt809 || { status: 'paused_password_mismatch' },
        vehicles
      }
      if (isAll) latestCache = { at: Date.now(), data: result }
      return result
    })()
    if (isAll) latestInFlight = run
    try {
      return await run
    } finally {
      if (isAll && latestInFlight === run) latestInFlight = null
    }
  }

  async function getHistory({ plate, from, to, includePrior = true, limit = 5000, offset = 0 } = {}) {
    const [validPlate] = validatePlateList([plate])
    const range = validateTimeRange(from, to)
    const safeLimit = Math.min(Math.max(Number(limit) || 5000, 1), TRACK_THRESHOLDS.MAX_PAGE_LIMIT)
    const safeOffset = Math.max(Number(offset) || 0, 0)
    const priorFloorIso = secToBjIso(range.fromSec - TRACK_THRESHOLDS.PRIOR_LOOKBACK_SEC)

    const raw = await runPythonQuery(
      { mode, dbPath, sshHost, timeoutMs },
      {
        op: 'history',
        plate: validPlate,
        from_iso: range.fromIso,
        to_iso: range.toIso,
        include_prior: Boolean(includePrior),
        prior_floor_iso: priorFloorIso,
        limit: safeLimit,
        offset: safeOffset
      }
    )

    const points = (raw.points || []).map(normalizeFixRow)
    const prior = raw.prior ? normalizeFixRow(raw.prior) : null
    return {
      plate: validPlate,
      from: range.fromIso,
      to: range.toIso,
      fromSec: range.fromSec,
      toSec: range.toSec,
      total: raw.total,
      offset: raw.offset,
      limit: raw.limit,
      hasMore: Boolean(raw.has_more),
      prior,
      points
    }
  }

  async function getRange({ plates, from, to, includePrior = true, limitPerPlate = 5000 } = {}) {
    const validPlates = validatePlateList(plates)
    const range = validateTimeRange(from, to)
    const safeLimit = Math.min(Math.max(Number(limitPerPlate) || 5000, 1), TRACK_THRESHOLDS.MAX_PAGE_LIMIT)
    const priorFloorIso = secToBjIso(range.fromSec - TRACK_THRESHOLDS.PRIOR_LOOKBACK_SEC)

    const raw = await runPythonQuery(
      { mode, dbPath, sshHost, timeoutMs },
      {
        op: 'range',
        plates: validPlates,
        from_iso: range.fromIso,
        to_iso: range.toIso,
        include_prior: Boolean(includePrior),
        prior_floor_iso: priorFloorIso,
        limit_per_plate: safeLimit
      }
    )

    const byPlate = {}
    for (const plate of validPlates) {
      const entry = raw.by_plate[plate] || { total: 0, truncated: false, prior: null, points: [] }
      const prior = entry.prior ? normalizeFixRow(entry.prior) : null
      const points = (entry.points || []).map(normalizeFixRow)
      byPlate[plate] = {
        plate,
        total: entry.total,
        truncated: Boolean(entry.truncated),
        prior,
        points
      }
    }

    return {
      from: range.fromIso,
      to: range.toIso,
      fromSec: range.fromSec,
      toSec: range.toSec,
      byPlate
    }
  }

  async function getDelta({ plates, dayStartIso, dayEndIso, sinceMap = {} } = {}) {
    const validPlates = validatePlateList(plates)
    const key = JSON.stringify([validPlates, dayStartIso, dayEndIso, sinceMap])
    if (deltaInFlight.has(key)) return deltaInFlight.get(key)
    const run = (async () => {
      const raw = await runPythonQuery(
        { mode, dbPath, sshHost, timeoutMs },
        {
          op: 'delta',
          plates: validPlates,
          day_start_iso: dayStartIso,
          day_end_iso: dayEndIso,
          since_map: sinceMap,
          include_service_status: includeServiceStatus
        }
      )
      const nowSec = parseBjTimeToSec(raw.now_bj) || nowBjSec()
      const byPlate = {}
      let activeVehicles = 0
      for (const plate of validPlates) {
        const entry = raw.by_plate[plate] || { points: [], today_count: 0, truncated: false, latest: null }
        const latest = entry.latest ? normalizeFixRow(entry.latest) : null
        const freshness = freshnessStatus(latest ? latest.t : null, nowSec)
        if (['live', 'parked_ok'].includes(freshness.code)) activeVehicles += 1
        byPlate[plate] = {
          plate,
          points: (entry.points || []).map(normalizeFixRow),
          todayCount: Number(entry.today_count || 0),
          truncated: Boolean(entry.truncated),
          latest,
          freshness
        }
      }
      return {
        nowBj: raw.now_bj,
        nowSec,
        totalRows: raw.total_rows,
        activeVehicles,
        totalVehicles: validPlates.length,
        jt809: raw.service?.jt809 || { status: 'paused_password_mismatch' },
        byPlate
      }
    })()
    deltaInFlight.set(key, run)
    try {
      return await run
    } finally {
      if (deltaInFlight.get(key) === run) deltaInFlight.delete(key)
    }
  }

  return {
    mode,
    getStatus,
    getLatest,
    getHistory,
    getRange,
    getDelta
  }
}

module.exports = {
  createLocationStore,
  validatePlateList,
  validateTimeRange
}
