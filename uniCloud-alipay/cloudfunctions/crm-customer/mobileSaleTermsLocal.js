'use strict'
const keys = ['mobile_back_weight_deferred', 'mobile_hide_price_on_receipt']
const unit = row => ['kg','m3','bottle'].includes(row?.default_price_unit) ? row.default_price_unit : 'kg'
const price = row => Number.isFinite(Number(row?.default_unit_price)) && Number(row.default_unit_price) > 0 ? Number(row.default_unit_price) : 0
function options({ deliveryCustomer: site, billingCustomer: parent }) {
  return Object.fromEntries(keys.map(key => [key, typeof site?.[key] === 'boolean' ? site[key] : parent?.[key] === true]))
}
function pricing({ deliveryCustomer: site, billingCustomer: parent }) {
  const local = unit(site)
  if (price(site)) return { priceUnit: local, unitPrice: price(site) }
  if (local === 'kg' || local === unit(parent)) return { priceUnit: unit(parent || site), unitPrice: price(parent) }
  return { priceUnit: local, unitPrice: 0 }
}
function fields(row) {
  return Object.fromEntries(keys.filter(k => Object.hasOwn(row,k)).map(k => [k,row[k]]))
}
module.exports = { options, pricing, fields, keys }
