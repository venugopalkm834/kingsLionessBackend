const { Partner, PartnerTxn } = require('../models');
const { HttpError } = require('./helpers');

// One atomic update on the partner document, then a line in the partner's statement. Amounts are whole paise.
async function pcredit(partnerId, amount, type, note, by, reference) {
  if (!Number.isInteger(amount) || amount < 1) throw new HttpError(400, 'Invalid amount');
  const inc = { balance: amount }; if (type === 'credit') inc.totalReceived = amount;
  const p = await Partner.findByIdAndUpdate(partnerId, { $inc: inc }, { new: true }); if (!p) throw new HttpError(404, 'Partner not found');
  await PartnerTxn.create({ partner: partnerId, type, amount, balanceAfter: p.balance, note, createdBy: by, reference }); return p;
}
// allowNegative: used when a customer is refunded after the partner already withdrew. The partner then owes that amount and cannot withdraw until later payments cover it.
async function pdebit(partnerId, amount, type, note, by, reference, allowNegative = false) {
  if (!Number.isInteger(amount) || amount < 1) throw new HttpError(400, 'Invalid amount');
  const p = await Partner.findOneAndUpdate(allowNegative ? { _id: partnerId } : { _id: partnerId, balance: { $gte: amount } }, { $inc: { balance: -amount } }, { new: true });
  if (!p) throw new HttpError(400, 'Insufficient wallet balance');
  await PartnerTxn.create({ partner: partnerId, type, amount, balanceAfter: p.balance, note, createdBy: by, reference }); return p;
}
module.exports = { pcredit, pdebit };
