const { Booking, PartnerProduct, PartnerOrder, Wallet, Notification } = require('../models');
const { HttpError, ids, withTx } = require('./helpers');
const { credit, debit } = require('./ledger');
const { pcredit, pdebit } = require('./partnerWallet');
const { notifyPartner } = require('./notify');
const money = (p) => '₹' + (p / 100).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

/**
 * A customer pays a partner straight from the wallet (earned income only, the same rule as transfers).
 * The user's wallet is debited, then the partner wallet is credited at once. If the second step fails the customer is refunded.
 */
async function payPartner(user, partner, amount, userNote, partnerNote, reference) {
  await withTx((s) => debit(s, { userId: user._id, amount, policy: 'earned', type: 'transfer_out', note: userNote, relatedId: reference }));
  try { await pcredit(partner._id, amount, 'credit', partnerNote, 'user', reference); }
  catch (e) { await credit(null, { userId: user._id, amount, bucket: 'earned', type: 'transfer_refund', note: 'Partner payment failed, refunded', relatedId: reference }).catch(() => {}); throw e; }
  await Wallet.updateOne({ user: user._id }, { $inc: { totalTransfers: amount } }).catch(() => {});
  // An order has its own "New order" notice, so only direct payments and booking advances are announced here.
  if (!/^KLO/.test(reference || '')) await notifyPartner(partner._id, 'Payment received', `${money(amount)} from ${user.name} (${user.userId}) is in your wallet`, '/partner-portal/wallet');
}

// Money goes back to the customer's earned income, and is taken from the partner wallet (which may go below zero if the partner already withdrew it).
async function refundToUser(userId, partnerId, amount, why, reference) {
  if (!(amount > 0)) return;
  await pdebit(partnerId, amount, 'refund', why, 'system', reference, true);
  await credit(null, { userId, amount, bucket: 'earned', type: 'transfer_refund', note: why, relatedId: reference });
}

// Cancelled or declined booking: whatever the customer paid in advance is returned. `paidAmount` is cleared first so it can never be returned twice.
async function refundBooking(b, why) {
  if (!b.partner || !(b.paidAmount > 0)) return 0;
  const taken = await Booking.findOneAndUpdate({ _id: b._id, paidAmount: { $gt: 0 } }, { $set: { paidAmount: 0 } }, { new: false }); if (!taken) return 0;
  const amount = taken.paidAmount;
  try { await refundToUser(b.user, b.partner, amount, why || `Refund for booking ${b.bookingId}`, b.bookingId); }
  catch (e) { await Booking.updateOne({ _id: b._id }, { $set: { paidAmount: amount } }); throw e; }
  b.paidAmount = 0; return amount;
}

// Reserve stock for every item (all or nothing). Items that do not track stock are always available.
async function reserveStock(items) {
  const done = [];
  try {
    for (const it of items) {
      if (!it.track) continue;
      const r = await PartnerProduct.findOneAndUpdate({ _id: it.product, status: 'active', trackStock: true, stock: { $gte: it.qty } }, { $inc: { stock: -it.qty } });
      if (!r) throw new HttpError(409, `"${it.name}" does not have ${it.qty} in stock`);
      done.push(it);
    }
  } catch (e) { await restoreStock(done); throw e; }
}
async function restoreStock(items) { for (const it of items) if (it.track) await PartnerProduct.updateOne({ _id: it.product, trackStock: true }, { $inc: { stock: it.qty } }).catch(() => {}); }

// Cancel an order that is not delivered yet: refund the customer, put the stock back. Safe to call twice.
async function cancelOrder(o, note, by) {
  const locked = await PartnerOrder.findOneAndUpdate({ _id: o._id, refunded: false, status: { $in: ['new', 'accepted', 'ready'] } }, { $set: { refunded: true } }, { new: true });
  if (!locked) throw new HttpError(409, 'This order cannot be cancelled any more');
  try { await refundToUser(o.user, o.partner, o.total, `Refund for order ${o.orderId}`, o.orderId); }
  catch (e) { await PartnerOrder.updateOne({ _id: o._id }, { $set: { refunded: false } }); throw e; }
  await restoreStock(o.items.map((i) => ({ product: i.product, qty: i.qty, track: true })));
  o.status = 'cancelled'; o.refunded = true; o.remarks = note || o.remarks; o.timeline.push({ status: 'cancelled', note: `${note || ''} (${by})`.trim() }); await o.save();
  await Notification.create({ user: o.user, title: `Order ${o.orderId} cancelled`, body: 'The amount was returned to your wallet.', link: '/orders' }).catch(() => {});
  if (by !== 'partner') await notifyPartner(o.partner, `Order ${o.orderId} cancelled`, `${by === 'admin' ? 'Cancelled by the administrator' : 'Cancelled by the customer'}. ${money(o.total)} was returned to the customer from your wallet.`, '/partner-portal/dashboard');
}
module.exports = { payPartner, refundToUser, refundBooking, reserveStock, restoreStock, cancelOrder, orderRef: () => ids.txn('POD') };
