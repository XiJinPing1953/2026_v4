'use strict'

// Approved direct settlement relationship for new mobile sales. Both ends must
// still match the live customer records. A suspended delivery site cannot sell.
const cleaningSiteId = '694045c0adf6dbd796e261d1'
const shangzhuangBillingId = '694045c0adf6dbd796e261d2'

function activeSaleCustomerChain(chain) {
  if (chain.every(customer => customer.is_active !== false)) return true
  const [site, billing] = chain
  return chain.length === 2 && site._id === cleaningSiteId && site.is_active === true &&
    site.settlement_customer_id === shangzhuangBillingId && billing._id === shangzhuangBillingId
}

module.exports = { activeSaleCustomerChain }
