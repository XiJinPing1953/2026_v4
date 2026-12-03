'use strict'

const { COLLECTION, KEY, ROSTER_SIZE, sha256, validateRoster, readSetting } = require('./customerDirectoryScopeLocal')
const { readComplete } = require('./financialReadLocal')
const hashes = new Set(require('./directoryRosterHashes.json'))

async function resolveRoster(db) {
  const rows = await readComplete(db.collection('crm_customers'), {}, {
    command: db.command, field: { _id: true }, pageSize: 50, source: 'customer_directory_roster'
  })
  const ids = rows.map(row => row._id).filter(id => hashes.has(sha256(id)))
  return validateRoster(ids)
}

function reply(row) {
  return { code: 0, data: { enabled: row.enabled, version: row.version, list_count: ROSTER_SIZE } }
}

async function manageDirectorySetting(db, user, action, data) {
  if (user?.role !== 'superadmin' && user?.role_template !== 'superadmin') return { code: 403, msg: '仅超级管理员可操作' }
  const current = await readSetting(db, { verifyRoster: action === 'setDirectorySettingV1' && data?.enabled === true })
  if (action === 'getDirectorySettingV1') return reply(current)
  if (action !== 'setDirectorySettingV1' || typeof data?.enabled !== 'boolean' || !Number.isSafeInteger(data.expected_version)) {
    return { code: 400, msg: '开关参数无效，请刷新' }
  }
  if (current.enabled === data.enabled) return reply(current)
  const conflict = { code: 409, msg: '开关已由其他操作更新，请刷新' }
  if (current.version !== data.expected_version) return conflict
  const patch = { enabled: data.enabled, version: current.version + 1, updated_by: user._id, updated_at: Date.now() }
  if (data.enabled) patch.allowed_ids = await resolveRoster(db)
  const settings = db.collection(COLLECTION)
  if (!current.version) {
    try {
      await settings.add({ _id: KEY, ...patch })
    } catch (err) {
      if (/duplicate|e11000/i.test(String(err.message))) return conflict
      throw err
    }
  } else {
    const result = await settings.where({ _id: KEY, version: current.version }).update(patch)
    if (result.updated !== 1) return conflict
  }
  return reply(patch)
}

module.exports = { manageDirectorySetting }
