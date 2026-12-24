const { Vendor, VendorTxn, Counter } = require('../models');
const { HttpError } = require('./helpers');

// Vendor ID in the KL series: KLV1001, KLV1002, ... (one counter, so IDs never repeat)
async function newVendorId() {
  const c = await Counter.findOneAndUpdate({ _id: 'vendor' }, { $inc: { seq: 1 } }, { upsert: true, new: true, setDefaultsOnInsert: true });
  let n = 1000 + c.seq;
  while (await Vendor.exists({ vendorId: 'KLV' + n })) { n++; await Counter.updateOne({ _id: 'vendor' }, { $inc: { seq: 1 } }); }
  return 'KLV' + n;
}

// One atomic update on the vendor document, then a line in the vendor's statement. Amounts are whole paise.
async function vcredit(vendorId, amount, type, note, by) {
  if (!Number.isInteger(amount) || amount < 1) throw new HttpError(400, 'Invalid amount');
  const inc = { balance: amount }; if (type === 'credit') inc.totalReceived = amount;
  const v = await Vendor.findByIdAndUpdate(vendorId, { $inc: inc }, { new: true }); if (!v) throw new HttpError(404, 'Vendor not found');
  await VendorTxn.create({ vendor: vendorId, type, amount, balanceAfter: v.balance, note, createdBy: by }); return v;
}
// allowNegative: only for an admin deduction. The vendor then owes that amount; later payments first pay it off and no withdrawal is possible meanwhile.
async function vdebit(vendorId, amount, type, note, by, allowNegative = false) {
  if (!Number.isInteger(amount) || amount < 1) throw new HttpError(400, 'Invalid amount');
  const v = await Vendor.findOneAndUpdate(allowNegative ? { _id: vendorId } : { _id: vendorId, balance: { $gte: amount } }, { $inc: { balance: -amount } }, { new: true });
  if (!v) throw new HttpError(400, 'Insufficient wallet balance');
  await VendorTxn.create({ vendor: vendorId, type, amount, balanceAfter: v.balance, note, createdBy: by }); return v;
}
// Gives every vendor that still has an old-style ID (VND...) a KL series ID. Runs at start, does nothing when all are done.
async function backfillVendorIds() {
  const old = await Vendor.find({ vendorId: { $not: /^KLV\d+$/ } }).sort({ createdAt: 1 }).select('_id');
  for (const v of old) await Vendor.updateOne({ _id: v._id }, { vendorId: await newVendorId() });
  return old.length;
}
module.exports = { newVendorId, vcredit, vdebit, backfillVendorIds };
