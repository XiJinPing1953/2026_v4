'use strict'
const { tokenHash } = require('./mobileSaleEffectsLocal')
const { timingSafeEqual } = require('crypto')
const denied = { ok:false, code:403, msg:'回站补称授权失效，请从原操作继续' }
async function authorize(db,user,action,data,cap) {
  if (action !== 'syncStartLossJobV1' || user.is_active === false ||
      !/^[0-9a-f]{24}$/.test(cap.key || '') || !/^[0-9a-f]{64}$/.test(cap.token || '')) return denied
  const result = await db.collection('crm_deferred_back_weigh_ops').doc(cap.key).get()
  const op = Array.isArray(result.data) ? result.data[0] : result.data
  if (op?.kind !== 'weigh' || op.status !== 'committed' || op.lease_owner !== user._id ||
      !op.lease_id || op.lease_id !== cap.lease || !(op.lease_expires_at > Date.now()) ||
      !/^[0-9a-f]{64}$/.test(op.side_effect_token_hash || '') ||
      !timingSafeEqual(Buffer.from(op.side_effect_token_hash,'hex'),Buffer.from(tokenHash(cap.token),'hex')) ||
      op.start_loss_job_id !== data.job_key || data.date_from !== op.sale_date || data.resume_token !== 0 ||
      JSON.stringify(op.bottle_nos) !== JSON.stringify(data.bottle_nos)) return denied
  return {ok:true,deferred:{sale_id:op.sale_id,operation_id:op.operation_id}}
}
module.exports = { authorize }
