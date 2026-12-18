const { Partner, PartnerBusiness, PartnerProduct, PartnerOrder, Counter } = require('../models');

// KLP1001, KLP1002 ... for partners and KLB1001, KLB1002 ... for their businesses (one counter each, so IDs never repeat)
async function nextId(counter, prefix, Model, field) {
  const c = await Counter.findOneAndUpdate({ _id: counter }, { $inc: { seq: 1 } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  let n = 1000 + c.seq;
  while (await Model.exists({ [field]: prefix + n })) { n++; await Counter.updateOne({ _id: counter }, { $inc: { seq: 1 } }); }
  return prefix + n;
}
const newPartnerId = () => nextId('partner', 'KLP', Partner, 'partnerId');
const newBusinessId = () => nextId('partnerBusiness', 'KLB', PartnerBusiness, 'businessId');
const newProductId = () => nextId('partnerProduct', 'KLI', PartnerProduct, 'productId');
const newOrderId = () => nextId('partnerOrder', 'KLO', PartnerOrder, 'orderId');

// Suggested categories (the partner may also type their own).
const CATEGORIES = ['Home Appliances', 'Electronics & Mobile', 'Electrical & Plumbing', 'AC & Refrigeration', 'Cleaning & Pest Control', 'Beauty & Salon', 'Construction & Interiors',
  'Vehicle & Repair', 'Food & Catering', 'Education & Training', 'Health & Wellness', 'Events & Photography', 'IT & Digital Services', 'Other'];
module.exports = { newPartnerId, newBusinessId, newProductId, newOrderId, CATEGORIES };
