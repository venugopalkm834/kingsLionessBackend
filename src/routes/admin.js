const r = require('express').Router();
const { z } = require('zod');
const M = require('../models');
const { HttpError, asyncH, withTx, page, dec, inr } = require('../utils/helpers');
const { auth, role, validate, upload } = require('../middleware');
const { getSettings, credit, debit, notify, audit, dailyPercent, lockInfo, lockDate } = require('../utils/ledger');
const { vcredit, vdebit } = require('../utils/vendorWallet');
const { pcredit, pdebit } = require('../utils/partnerWallet');
const { notifyPartner, notifyVendor } = require('../utils/notify');
const { refundBooking, cancelOrder } = require('../utils/partnerPay');
const { runDailyReturns, runMonthEnd, openPlan } = require('../utils/returns');
const { approveCommission, addCommission, depositCommission } = require('../utils/referral');
r.use(auth, role('admin'));
// ---- Vendors: approve, block or remove ----
r.get('/vendors', asyncH(async (req, res) => res.json(await list(M.Vendor, req, { search: ['companyName', 'name', 'mobile', 'address', 'pincode', 'vendorId'] }))));
r.patch('/vendors/:id', validate(z.object({ status: z.enum(['pending', 'active', 'blocked']).optional(), commissionPercent: z.union([z.coerce.number().min(0).max(100), z.null()]).optional() }).refine((b) => b.status !== undefined || b.commissionPercent !== undefined, 'Nothing to change')), asyncH(async (req, res) => {
  const v = await M.Vendor.findByIdAndUpdate(req.params.id, req.body, { new: true }); if (!v) throw new HttpError(404, 'Vendor not found');
  const what = req.body.status !== undefined ? 'vendor.' + req.body.status : 'vendor.commission';
  if (req.body.status === 'active') await notifyVendor(v._id, 'Your vendor account is approved', 'Customers can now see your business and pay you.');
  else if (req.body.status === 'blocked') await notifyVendor(v._id, 'Your vendor account is blocked', 'Please contact the administrator.');
  if (req.body.commissionPercent !== undefined) await notifyVendor(v._id, 'Commission updated', req.body.commissionPercent === null ? 'The default commission now applies to your withdrawals.' : `The commission on your withdrawals is now ${req.body.commissionPercent}%.`, '/vendor-portal/wallet');
  await audit(req.user._id, what, v.vendorId, null, { company: v.companyName, ...req.body }, req.ip); res.json(v);
}));
// Credit the money a vendor has earned (or take it back). Every change is in the vendor's statement and the audit log.
r.post('/vendors/:id/wallet', validate(z.object({ direction: z.enum(['credit', 'debit']), amount: z.coerce.number().int().min(1), reason: z.string().min(3).max(300) })), asyncH(async (req, res) => {
  const { direction, amount, reason } = req.body; const v = await M.Vendor.findById(req.params.id); if (!v) throw new HttpError(404, 'Vendor not found');
  const out = direction === 'credit' ? await vcredit(v._id, amount, 'credit', reason, 'admin') : await vdebit(v._id, amount, 'debit', reason, 'admin', true);
  await notifyVendor(v._id, direction === 'credit' ? 'Money added to your wallet' : 'Money deducted from your wallet', `${inr(amount)} ${direction === 'credit' ? 'added' : 'deducted'} by the administrator. Reason: ${reason}.${out.balance < 0 ? ' Your wallet is now below zero.' : ''}`, '/vendor-portal/wallet');
  await audit(req.user._id, 'vendor.wallet_' + direction, v.vendorId, reason, { amount }, req.ip); res.json({ balance: out.balance });
}));
r.get('/vendors/:id/transactions', asyncH(async (req, res) => res.json(await M.VendorTxn.find({ vendor: req.params.id }).sort({ createdAt: -1 }).limit(100))));
// ---- Vendor withdrawals: the admin approves (after paying) or rejects (money goes back to the vendor wallet) ----
r.get('/vendor-withdrawals', asyncH(async (req, res) => {
  const o = await list(M.VendorWithdrawal, req, { populate: { path: 'vendor', select: 'vendorId companyName name mobile' } });
  o.items = o.items.map((w) => ({ _id: w._id, vendor: w.vendor, amount: w.amount, commissionPercent: w.commissionPercent, commission: w.commission, net: w.net, status: w.status, remarks: w.remarks,
    bank: w.bank?.last4 ? { holderName: w.bank.holderName, bankName: w.bank.bankName, masked: '•••• ' + w.bank.last4, ifsc: w.bank.ifsc, type: w.bank.type, passbook: w.bank.passbook || '' } : null, createdAt: w.createdAt, processedAt: w.processedAt })); res.json(o);
}));
r.patch('/vendor-withdrawals/:id', validate(z.object({ status: z.enum(['approved', 'rejected']), remarks: z.string().max(300).optional() })), asyncH(async (req, res) => {
  const { status, remarks } = req.body; if (status === 'rejected' && !remarks?.trim()) throw new HttpError(400, 'Write the reason for rejecting');
  // only a pending request can be decided, and only once
  const w = await M.VendorWithdrawal.findOneAndUpdate({ _id: req.params.id, status: 'pending' }, { status, remarks, processedAt: new Date() }, { new: true });
  if (!w) throw new HttpError(409, 'This request was already decided');
  if (status === 'approved') await M.Vendor.updateOne({ _id: w.vendor }, { $inc: { totalWithdrawn: w.net } });
  else await vcredit(w.vendor, w.amount, 'refund', 'Withdrawal rejected: ' + remarks, 'admin');
  await notifyVendor(w.vendor, status === 'approved' ? 'Withdrawal approved' : 'Withdrawal rejected', status === 'approved' ? `${inr(w.net)} is on its way to your bank account (${inr(w.commission)} commission kept).` : `${inr(w.amount)} was returned to your wallet. Reason: ${remarks}`, '/vendor-portal/wallet');
  await audit(req.user._id, 'vendor_withdrawal.' + status, String(w._id), remarks, { amount: w.amount, net: w.net }, req.ip); res.json({ ok: true });
}));
r.get('/vendor-withdrawals/:id/reveal', asyncH(async (req, res) => {
  const w = await M.VendorWithdrawal.findById(req.params.id).select('+bank.accountEnc').populate('vendor', 'companyName vendorId'); if (!w) throw new HttpError(404, 'Request not found');
  await audit(req.user._id, 'vendor_bank.reveal', String(w._id), null, { vendor: w.vendor?.vendorId }, req.ip);
  res.json({ holderName: w.bank.holderName, bankName: w.bank.bankName, accountNumber: dec(w.bank.accountEnc), ifsc: w.bank.ifsc, type: w.bank.type, owner: w.vendor?.companyName });
}));
r.delete('/vendors/:id', asyncH(async (req, res) => {
  const v = await M.Vendor.findByIdAndDelete(req.params.id); if (!v) throw new HttpError(404, 'Vendor not found');
  await audit(req.user._id, 'vendor.delete', v.vendorId, null, { company: v.companyName }, req.ip); res.json({ ok: true });
}));
// ---- Partners: approve or block, see every partner's businesses and totals ----
const PARTNER_SEARCH = ['partnerId', 'name', 'businessName', 'mobile', 'email', 'address', 'city', 'pincode'];
r.get('/partners', asyncH(async (req, res) => {
  const o = await list(M.Partner, req, { search: PARTNER_SEARCH });
  const ids = o.items.map((p) => p._id);
  const rows = await M.PartnerBusiness.find({ partner: { $in: ids } }).select('partner category kind status hidden images name');
  const by = {}; rows.forEach((b) => { const k = String(b.partner); (by[k] = by[k] || []).push(b); });
  const bkRows = await M.Booking.aggregate([{ $match: { partner: { $in: ids } } }, { $group: { _id: { p: '$partner', s: '$status' }, n: { $sum: 1 }, amount: { $sum: '$amount' } } }]);
  const bkBy = {}; bkRows.forEach((x) => { const k = String(x._id.p); const t = (bkBy[k] = bkBy[k] || { total: 0, pending: 0, confirmed: 0, inProgress: 0, completed: 0, cancelled: 0, value: 0 }); t.total += x.n; if (x._id.s === 'in_progress') t.inProgress += x.n; else t[x._id.s] = (t[x._id.s] || 0) + x.n; if (x._id.s === 'completed') t.value += x.amount; });
  const ordRows = await M.PartnerOrder.aggregate([{ $match: { partner: { $in: ids } } }, { $group: { _id: { p: '$partner', s: '$status' }, n: { $sum: 1 }, amount: { $sum: '$total' } } }]);
  const ordBy = {}; ordRows.forEach((x) => { const k = String(x._id.p); const t = (ordBy[k] = ordBy[k] || { total: 0, new: 0, delivered: 0, cancelled: 0, value: 0 }); t.total += x.n; if (x._id.s === 'new') t.new += x.n; if (x._id.s === 'delivered') t.delivered += x.n; if (x._id.s === 'cancelled') t.cancelled += x.n; else t.value += x.amount; });
  const prodRows = await M.PartnerProduct.aggregate([{ $match: { partner: { $in: ids } } }, { $group: { _id: '$partner', n: { $sum: 1 } } }]); const prodBy = {}; prodRows.forEach((x) => { prodBy[String(x._id)] = x.n; });
  o.items = o.items.map((p) => {
    const bs = by[String(p._id)] || []; const cats = {}; bs.forEach((b) => { cats[b.category] = (cats[b.category] || 0) + 1; });
    return { ...p.toObject(), totals: { businesses: bs.length, active: bs.filter((b) => b.status === 'active' && !b.hidden).length, inactive: bs.filter((b) => b.status === 'inactive').length, hidden: bs.filter((b) => b.hidden).length,
      enterprises: bs.filter((b) => b.kind === 'enterprise').length, services: bs.filter((b) => b.kind === 'service').length, photos: bs.reduce((n, b) => n + (b.images || []).length, 0), categories: Object.entries(cats).map(([name, count]) => ({ name, count })),
      bookings: bkBy[String(p._id)] || { total: 0, pending: 0, confirmed: 0, inProgress: 0, completed: 0, cancelled: 0, value: 0 },
      orders: ordBy[String(p._id)] || { total: 0, new: 0, delivered: 0, cancelled: 0, value: 0 }, products: prodBy[String(p._id)] || 0,
      wallet: { balance: p.balance || 0, totalReceived: p.totalReceived || 0, totalWithdrawn: p.totalWithdrawn || 0 } } };
  });
  // platform-wide numbers for the cards at the top (all partners, not just this page)
  const [st, cat, bt] = await Promise.all([M.Partner.aggregate([{ $group: { _id: '$status', n: { $sum: 1 } } }]), M.PartnerBusiness.aggregate([{ $group: { _id: '$category', n: { $sum: 1 } } }, { $sort: { n: -1 } }]),
    M.PartnerBusiness.aggregate([{ $group: { _id: null, total: { $sum: 1 }, active: { $sum: { $cond: [{ $and: [{ $eq: ['$status', 'active'] }, { $ne: ['$hidden', true] }] }, 1, 0] } } } }])]);
  const c = Object.fromEntries(st.map((x) => [x._id, x.n]));
  const pb = await M.Booking.aggregate([{ $match: { partner: { $ne: null } } }, { $group: { _id: null, total: { $sum: 1 }, completed: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, 1, 0] } }, value: { $sum: { $cond: [{ $eq: ['$status', 'completed'] }, '$amount', 0] } } } }]);
  const po = await M.PartnerOrder.aggregate([{ $match: { status: { $ne: 'cancelled' } } }, { $group: { _id: null, n: { $sum: 1 }, v: { $sum: '$total' } } }]); const wd = await M.PartnerWithdrawal.countDocuments({ status: 'pending' });
  o.summary = { orders: po[0]?.n || 0, orderValue: po[0]?.v || 0, pendingWithdrawals: wd, bookings: pb[0]?.total || 0, completedBookings: pb[0]?.completed || 0, bookingValue: pb[0]?.value || 0, partners: (c.pending || 0) + (c.active || 0) + (c.blocked || 0), pending: c.pending || 0, approved: c.active || 0, blocked: c.blocked || 0, businesses: bt[0]?.total || 0, activeBusinesses: bt[0]?.active || 0, categories: cat.map((x) => ({ name: x._id, count: x.n })) };
  res.json(o);
}));
r.get('/partners/:id', asyncH(async (req, res) => {
  const p = await M.Partner.findById(req.params.id); if (!p) throw new HttpError(404, 'Partner not found');
  const { summaryOf, biz } = require('./partner');
  const bs = await M.PartnerBusiness.find({ partner: p._id }).sort({ createdAt: -1 });
  const bookings = await M.Booking.find({ partner: p._id }).sort({ createdAt: -1 }).limit(100);
  const orders = await M.PartnerOrder.find({ partner: p._id }).sort({ createdAt: -1 }).limit(100); const txns = await M.PartnerTxn.find({ partner: p._id }).sort({ createdAt: -1 }).limit(60);
  res.json({ orders: orders.map((x) => ({ id: x._id, orderId: x.orderId, customerName: x.customerName, mobile: x.mobile, total: x.total, status: x.status, items: x.items.map((i) => `${i.name} × ${i.qty}`).join(', '), createdAt: x.createdAt })), transactions: txns.map((t) => ({ _id: t._id, type: t.type, amount: t.amount, balanceAfter: t.balanceAfter, note: t.note, createdAt: t.createdAt })), partner: p, summary: await summaryOf(p._id), businesses: bs.map(biz), bookings: bookings.map((b) => ({ id: b._id, bookingId: b.bookingId, businessName: b.businessName || b.serviceName, customerName: b.customerName, mobile: b.mobile, status: b.status, amount: b.amount || 0, preferredDate: b.preferredDate, createdAt: b.createdAt })) });
}));
r.patch('/partners/:id', validate(z.object({ status: z.enum(['pending', 'active', 'blocked']).optional(), reason: z.string().trim().max(300).optional().default(''), commissionPercent: z.number().min(0).max(100).nullable().optional() })), asyncH(async (req, res) => {
  const set = {}; if (req.body.status) { set.status = req.body.status; set.rejectedReason = req.body.status === 'blocked' ? req.body.reason : ''; } if (req.body.commissionPercent !== undefined) set.commissionPercent = req.body.commissionPercent;
  if (!Object.keys(set).length) throw new HttpError(400, 'Nothing to change');
  const p = await M.Partner.findByIdAndUpdate(req.params.id, set, { new: true }); if (!p) throw new HttpError(404, 'Partner not found');
  if (req.body.status === 'active') await notifyPartner(p._id, 'Your partner account is approved', 'You can now add your businesses and products. Customers can see them, book and pay you.');
  else if (req.body.status === 'blocked') await notifyPartner(p._id, 'Your partner account is blocked', req.body.reason ? 'Reason: ' + req.body.reason : 'Please contact the administrator.');
  if (req.body.commissionPercent !== undefined) await notifyPartner(p._id, 'Commission updated', req.body.commissionPercent === null ? 'The default commission now applies to your withdrawals.' : `The commission on your withdrawals is now ${req.body.commissionPercent}%.`, '/partner-portal/wallet');
  await audit(req.user._id, req.body.status ? 'partner.' + req.body.status : 'partner.commission', p.partnerId, req.body.reason || null, { name: p.businessName || p.name, ...set }, req.ip); res.json(p);
}));
// Credit or take back money in a partner wallet (every change is in the partner's statement and the audit log).
r.post('/partners/:id/wallet', validate(z.object({ direction: z.enum(['credit', 'debit']), amount: z.coerce.number().int().min(1), reason: z.string().min(3).max(300) })), asyncH(async (req, res) => {
  const { direction, amount, reason } = req.body; const p = await M.Partner.findById(req.params.id); if (!p) throw new HttpError(404, 'Partner not found');
  const out = direction === 'credit' ? await pcredit(p._id, amount, 'credit', reason, 'admin') : await pdebit(p._id, amount, 'debit', reason, 'admin', undefined, true);
  await notifyPartner(p._id, direction === 'credit' ? 'Money added to your wallet' : 'Money deducted from your wallet', `${inr(amount)} ${direction === 'credit' ? 'added' : 'deducted'} by the administrator. Reason: ${reason}.${out.balance < 0 ? ' Your wallet is now below zero.' : ''}`, '/partner-portal/wallet');
  await audit(req.user._id, 'partner.wallet_' + direction, p.partnerId, reason, { amount }, req.ip); res.json({ balance: out.balance });
}));
// ---- Partner withdrawals: approve after paying, or reject (the money goes back to the partner wallet) ----
r.get('/partner-withdrawals', asyncH(async (req, res) => {
  const o = await list(M.PartnerWithdrawal, req, { populate: { path: 'partner', select: 'partnerId businessName name mobile' } });
  o.items = o.items.map((w) => ({ _id: w._id, partner: w.partner, amount: w.amount, commissionPercent: w.commissionPercent, commission: w.commission, net: w.net, status: w.status, remarks: w.remarks,
    bank: w.bank?.last4 ? { holderName: w.bank.holderName, bankName: w.bank.bankName, masked: '•••• ' + w.bank.last4, ifsc: w.bank.ifsc, type: w.bank.type, passbook: w.bank.passbook || '' } : null, createdAt: w.createdAt, processedAt: w.processedAt })); res.json(o);
}));
r.patch('/partner-withdrawals/:id', validate(z.object({ status: z.enum(['approved', 'rejected']), remarks: z.string().max(300).optional() })), asyncH(async (req, res) => {
  const { status, remarks } = req.body; if (status === 'rejected' && !remarks?.trim()) throw new HttpError(400, 'Write the reason for rejecting');
  const w = await M.PartnerWithdrawal.findOneAndUpdate({ _id: req.params.id, status: 'pending' }, { status, remarks, processedAt: new Date() }, { new: true });
  if (!w) throw new HttpError(409, 'This request was already decided');
  if (status === 'approved') await M.Partner.updateOne({ _id: w.partner }, { $inc: { totalWithdrawn: w.net } });
  else await pcredit(w.partner, w.amount, 'refund', 'Withdrawal rejected: ' + remarks, 'admin');
  await notifyPartner(w.partner, status === 'approved' ? 'Withdrawal approved' : 'Withdrawal rejected', status === 'approved' ? `${inr(w.net)} is on its way to your bank account (${inr(w.commission)} commission kept).` : `${inr(w.amount)} was returned to your wallet. Reason: ${remarks}`, '/partner-portal/wallet');
  await audit(req.user._id, 'partner_withdrawal.' + status, String(w._id), remarks, { amount: w.amount, net: w.net }, req.ip); res.json({ ok: true });
}));
r.get('/partner-withdrawals/:id/reveal', asyncH(async (req, res) => {
  const w = await M.PartnerWithdrawal.findById(req.params.id).select('+bank.accountEnc').populate('partner', 'businessName name partnerId'); if (!w) throw new HttpError(404, 'Request not found');
  await audit(req.user._id, 'partner_bank.reveal', String(w._id), null, { partner: w.partner?.partnerId }, req.ip);
  res.json({ holderName: w.bank.holderName, bankName: w.bank.bankName, accountNumber: dec(w.bank.accountEnc), ifsc: w.bank.ifsc, type: w.bank.type, owner: w.partner?.businessName || w.partner?.name });
}));
// The admin can step in on a partner's order: cancel (customer refunded in full) when the partner cannot or will not.
r.post('/partner-orders/:id/cancel', validate(z.object({ reason: z.string().trim().min(3).max(300) })), asyncH(async (req, res) => {
  const o = await M.PartnerOrder.findById(req.params.id); if (!o) throw new HttpError(404, 'Order not found');
  await cancelOrder(o, req.body.reason, 'admin'); await audit(req.user._id, 'partner_order.cancel', o.orderId, req.body.reason, { total: o.total }, req.ip); res.json({ ok: true });
}));
r.delete('/partners/:id', asyncH(async (req, res) => {
  const p = await M.Partner.findByIdAndDelete(req.params.id); if (!p) throw new HttpError(404, 'Partner not found');
  const bs = await M.PartnerBusiness.find({ partner: p._id }); await M.PartnerBusiness.deleteMany({ partner: p._id });
  const fs = require('fs'); const pm = require('path'); const dir = process.env.UPLOAD_DIR || pm.join(__dirname, '../../uploads');
  bs.forEach((b) => (b.images || []).forEach((i) => { const n = pm.basename(i); M.UploadedFile.deleteOne({ name: n }).catch(() => {}); fs.unlink(pm.join(dir, n), () => {}); }));
  await audit(req.user._id, 'partner.delete', p.partnerId, null, { name: p.businessName || p.name, businesses: bs.length }, req.ip); res.json({ ok: true });
}));
// The admin can hide one business listing from customers (and show it again).
r.patch('/partner-businesses/:id', validate(z.object({ hidden: z.boolean(), reason: z.string().trim().max(300).optional().default('') })), asyncH(async (req, res) => {
  const b = await M.PartnerBusiness.findByIdAndUpdate(req.params.id, { hidden: req.body.hidden, hiddenReason: req.body.hidden ? req.body.reason : '' }, { new: true }); if (!b) throw new HttpError(404, 'Business not found');
  await notifyPartner(b.partner, req.body.hidden ? 'A business was hidden' : 'A business is visible again', req.body.hidden ? `"${b.name}" is hidden from customers.${req.body.reason ? ' Reason: ' + req.body.reason : ''}` : `"${b.name}" is visible to customers again.`);
  await audit(req.user._id, req.body.hidden ? 'partner_business.hide' : 'partner_business.show', b.businessId, req.body.reason || null, { name: b.name }, req.ip); res.json({ ok: true, hidden: b.hidden });
}));
// ---- Notification sound (applies to every user and admin) ----
const multer = require('multer');
const soundUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 600 * 1024 } });
const SOUND_PRESETS = ['ding', 'beep', 'chime', 'coin'];
const audioMime = (b) => { // decided from the file's own first bytes, not from its name
  if (b.length < 12) return null;
  if (b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WAVE') return 'audio/wav';
  if (b.slice(0, 4).toString() === 'OggS') return 'audio/ogg';
  if (b.slice(0, 3).toString() === 'ID3' || (b[0] === 0xff && (b[1] & 0xe0) === 0xe0)) return 'audio/mpeg';
  if (b.slice(4, 8).toString() === 'ftyp') return 'audio/mp4';
  return null;
};
const soundDoc = async () => (await M.ApplicationSetting.findOne({ key: 'sound' }).lean())?.data || {};
const soundOut = (d) => ({ preset: d.preset === 'custom' && !d.mime ? 'ding' : (d.preset || 'ding'), custom: d.mime ? { name: d.name, size: d.size, mime: d.mime } : null, v: d.v || 0 });
r.get('/sound', asyncH(async (req, res) => res.json(soundOut(await soundDoc()))));
r.put('/sound', validate(z.object({ preset: z.enum(['ding', 'beep', 'chime', 'coin', 'custom']) })), asyncH(async (req, res) => {
  const d = await soundDoc();
  if (req.body.preset === 'custom' && !d.mime) throw new HttpError(400, 'Upload a sound file first');
  const nd = { ...d, preset: req.body.preset, v: Date.now() };
  await M.ApplicationSetting.findOneAndUpdate({ key: 'sound' }, { key: 'sound', data: nd }, { upsert: true });
  await audit(req.user._id, 'settings.sound', 'sound', req.body.preset, null, req.ip);
  res.json(soundOut(nd));
}));
r.post('/sound/upload', soundUpload.single('file'), asyncH(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose a sound file (MP3, WAV, OGG or M4A, up to 600 KB)');
  const mime = audioMime(req.file.buffer); if (!mime) throw new HttpError(400, 'That file is not a supported audio file. Use MP3, WAV, OGG or M4A.');
  const nd = { preset: 'custom', mime, b64: req.file.buffer.toString('base64'), name: String(req.file.originalname || 'sound').slice(0, 80), size: req.file.size, v: Date.now() };
  await M.ApplicationSetting.findOneAndUpdate({ key: 'sound' }, { key: 'sound', data: nd }, { upsert: true });
  await audit(req.user._id, 'settings.sound_upload', 'sound', nd.name, { size: nd.size }, req.ip);
  res.status(201).json(soundOut(nd));
}));
r.delete('/sound/custom', asyncH(async (req, res) => {
  const d = await soundDoc(); const nd = { preset: d.preset === 'custom' ? 'ding' : (SOUND_PRESETS.includes(d.preset) ? d.preset : 'ding'), v: Date.now() };
  await M.ApplicationSetting.findOneAndUpdate({ key: 'sound' }, { key: 'sound', data: nd }, { upsert: true });
  res.json(soundOut(nd));
}));

const rx = (s) => new RegExp(String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
const range = (q, f = 'createdAt') => (q.from || q.to ? { [f]: { ...(q.from && { $gte: new Date(q.from) }), ...(q.to && { $lte: new Date(q.to + 'T23:59:59') }) } } : {});
async function list(Model, req, { filter = {}, search = [], populate = null, sort = { createdAt: -1 }, keys = ['status'] } = {}) {
  const { p, l, skip } = page(req.query); const q = { ...filter, ...range(req.query) };
  keys.forEach((k) => { if (req.query[k]) q[k] = req.query[k]; });
  if (req.query.search && search.length) q.$or = search.map((f) => ({ [f]: rx(req.query.search) }));
  let qy = Model.find(q); if (populate) qy = qy.populate(populate);
  const [items, total] = await Promise.all([qy.sort(sort).skip(skip).limit(l), Model.countDocuments(q)]);
  return { items, total, page: p, limit: l };
}
const uref = 'name userId username';

// ---------------- dashboard ----------------
r.get('/dashboard', asyncH(async (req, res) => {
  const since = new Date(); since.setMonth(since.getMonth() - 5); since.setDate(1); since.setHours(0, 0, 0, 0);
  const byMonth = (Model, extra = {}, sumField) => Model.aggregate([{ $match: { createdAt: { $gte: since }, ...extra } },
    { $group: { _id: { $dateToString: { format: '%Y-%m', date: '$createdAt' } }, v: sumField ? { $sum: '$' + sumField } : { $sum: 1 } } }, { $sort: { _id: 1 } }]);
  const sumW = (f) => M.Wallet.aggregate([{ $group: { _id: null, v: { $sum: '$' + f } } }]).then((x) => x[0]?.v || 0);
  const [users, active, bookings, pending, completed, pendingW, pendingD, bal, principal, earned, deps, rets, comm, bm, dm, wm, um, recentB, recentT] = await Promise.all([
    M.User.countDocuments({ role: 'user' }), M.User.countDocuments({ role: 'user', status: 'active' }), M.Booking.countDocuments(), M.Booking.countDocuments({ status: 'pending' }),
    M.Booking.countDocuments({ status: 'completed' }), M.Withdrawal.countDocuments({ status: { $in: ['pending', 'approved', 'processing'] } }), M.Deposit.countDocuments({ status: 'pending' }),
    sumW('balance'), sumW('principal'), sumW('earned'), sumW('totalDeposits'), sumW('totalReturns'),
    M.ReferralCommission.aggregate([{ $match: { status: 'approved' } }, { $group: { _id: null, v: { $sum: '$amount' } } }]).then((x) => x[0]?.v || 0),
    byMonth(M.Booking), byMonth(M.Deposit, { status: 'approved' }, 'amount'), byMonth(M.Withdrawal, { status: { $ne: 'rejected' } }, 'amount'), byMonth(M.User, { role: 'user' }),
    M.Booking.find().sort({ createdAt: -1 }).limit(6), M.WalletTransaction.find().populate('user', 'name userId').sort({ createdAt: -1 }).limit(6)]);
  res.json({ stats: { users, active, bookings, pending, completed, pendingW, pendingD, balances: bal, principal, earned, deposits: deps, returns: rets, commissions: comm },
    charts: { bookings: bm, deposits: dm, withdrawals: wm, users: um }, recentBookings: recentB, recentTransactions: recentT });
}));

// ---------------- bookings ----------------
const bookingFilter = (req) => ({ ...(req.query.category && { category: req.query.category }) });
r.get('/bookings', asyncH(async (req, res) => res.json(await list(M.Booking, req, { filter: bookingFilter(req), search: ['bookingId', 'customerName', 'username', 'userCode', 'mobile', 'serviceName'] }))));
r.get('/bookings/export', asyncH(async (req, res) => {
  const q = { ...bookingFilter(req), ...range(req.query), ...(req.query.status && { status: req.query.status }) };
  const rows = await M.Booking.find(q).sort({ createdAt: -1 }).limit(5000);
  const e = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
  const head = ['Booking ID', 'Customer', 'Username', 'User ID', 'Mobile', 'Category', 'Service', 'Date', 'Address', 'Voice note', 'Status', 'Remarks'];
  const csv = [head.join(','), ...rows.map((b) => [b.bookingId, b.customerName, b.username, b.userCode, b.mobile, b.category, b.serviceName, b.preferredDate?.toISOString().slice(0, 10), b.address, b.audio ? 'yes' : 'no', b.status, b.remarks].map(e).join(','))].join('\n');
  res.set({ 'Content-Type': 'text/csv', 'Content-Disposition': 'attachment; filename=bookings.csv' }).send(csv);
}));
r.patch('/bookings/:id', validate(z.object({ status: z.enum(['pending', 'confirmed', 'in_progress', 'completed', 'cancelled']).optional(), remarks: z.string().max(500).optional(), amount: z.coerce.number().int().min(0).optional() })),
  asyncH(async (req, res) => {
    const b = await M.Booking.findById(req.params.id); if (!b) throw new HttpError(404, 'Booking not found');
    const { status, remarks, amount } = req.body;
    if (remarks !== undefined) b.remarks = remarks; if (amount !== undefined) b.amount = amount;
    const changed = status && status !== b.status;
    let back = 0; if (changed && status === 'cancelled' && b.partner) back = await refundBooking(b, `Refund for booking ${b.bookingId}: cancelled by admin`);
    if (changed) { b.status = status; b.timeline.push({ status, note: (remarks || '') + (back ? ` (${inr(back)} returned to the customer's wallet)` : '') }); }
    await b.save();
    if (changed && b.partner) await notifyPartner(b.partner, `Booking ${b.bookingId}: ${status.replace('_', ' ')}`, 'Changed by the administrator.' + (back ? ` ${inr(back)} was returned to the customer from your wallet.` : ''));
    if (changed) {
      await M.Notification.create({ user: b.user, title: `Booking ${b.bookingId}: ${status.replace('_', ' ')}`, body: (remarks || '') + (back ? ` ${inr(back)} was returned to your wallet.` : ''), link: '/bookings' });
    }
    // Also when the admin fills in the amount AFTER completing the booking: the commission is safe to attempt again (unique key per activity).
    if (b.status === 'completed' && !b.partner && (changed || amount !== undefined)) await maybeCommission(b, req.user._id);
    await audit(req.user._id, 'booking.update', b.bookingId, remarks, { status, amount }, req.ip);
    res.json(b);
  }));
async function maybeCommission(b, actorId) {
  const s = await getSettings(); if (!s.referral.enabled || s.referral.bookingEnabled === false) return;
  const u = await M.User.findById(b.user); if (!u?.referredBy || String(u.referredBy) === String(u._id)) return; // no self-referral
  const done = await M.Booking.countDocuments({ user: u._id, status: 'completed', _id: { $ne: b._id } });
  if (s.referral.eligibleActivity === 'first_completed_booking' && done > 0) return;
  const key = s.referral.eligibleActivity === 'first_completed_booking' ? `first:${u._id}` : `booking:${b._id}`;
  await addCommission({ referrer: u.referredBy, referred: u._id, kind: 'booking', key, basis: b.amount, percent: s.referral.percent, autoApprove: s.referral.autoApprove, actorId });
}

// ---------------- users ----------------
r.get('/users', asyncH(async (req, res) => {
  const out = await list(M.User, req, { filter: { role: 'user' }, search: ['name', 'email', 'mobile', 'userId', 'walletId', 'username'] });
  const wallets = await M.Wallet.find({ user: { $in: out.items.map((u) => u._id) } });
  out.items = out.items.map((u) => { const w = wallets.find((x) => String(x.user) === String(u._id)); return { ...u.toObject(), balance: w?.balance || 0, principal: w?.principal || 0, earned: w?.earned || 0 }; });
  res.json(out);
}));
r.get('/users/:id', asyncH(async (req, res) => {
  const u = await M.User.findById(req.params.id); if (!u) throw new HttpError(404, 'User not found');
  const [wallet, bookings, txs] = await Promise.all([M.Wallet.findOne({ user: u._id }), M.Booking.find({ user: u._id }).sort({ createdAt: -1 }).limit(20), M.WalletTransaction.find({ user: u._id }).sort({ createdAt: -1 }).limit(20)]);
  res.json({ user: u, wallet, bookings, transactions: txs });
}));
const userEdit = z.object({
  name: z.string().min(2).max(80).optional(), username: z.string().min(3).max(24).regex(/^[a-z0-9_]+$/i).optional(), email: z.string().email().optional().or(z.literal('')),
  mobile: z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile').optional(), address: z.string().max(300).optional(), city: z.string().max(80).optional(), state: z.string().max(80).optional(),
  pin: z.string().regex(/^\d{6}$/).optional().or(z.literal('')), status: z.enum(['active', 'suspended']).optional(), newPassword: z.string().min(8).regex(/^(?=.*[A-Za-z])(?=.*\d)/, 'Password needs a letter and a number').optional() });
r.patch('/users/:id', validate(userEdit), asyncH(async (req, res) => {
  const u = await M.User.findOne({ _id: req.params.id, role: 'user' }); if (!u) throw new HttpError(404, 'User not found');
  const { newPassword, ...b } = req.body; const changed = {};
  if (b.username) b.username = b.username.toLowerCase(); if (b.email === '') delete b.email; if (b.email) b.email = b.email.toLowerCase(); // email is optional: blank = leave as is
  for (const k of ['username', 'email', 'mobile']) if (b[k] && b[k] !== u[k] && (await M.User.exists({ [k]: b[k], _id: { $ne: u._id } }))) throw new HttpError(409, `This ${k} is already used by another account`);
  for (const k of Object.keys(b)) if (b[k] !== undefined && b[k] !== u[k]) { changed[k] = [u[k], b[k]]; u[k] = b[k]; }
  if (newPassword) { u.passwordHash = await require('bcryptjs').hash(newPassword, 12); changed.password = 'reset'; }
  await u.save();
  await audit(req.user._id, 'user.edit', u.userId, null, changed, req.ip);
  const out = u.toObject(); delete out.passwordHash; res.json(out);
}));
// ---------------- services ----------------
// WhatsApp number for ONE service. Digits only; a 10-digit Indian mobile gets 91 added. Empty = the service uses the general contact number.
const waNumber = z.string().optional().transform((v) => { const d = String(v || '').replace(/\D/g, ''); if (d === '' && String(v || '').trim() !== '') return 'x'; return /^[6-9]\d{9}$/.test(d) ? '91' + d : d; }).refine((d) => d === '' || /^\d{8,15}$/.test(d), 'Enter a valid WhatsApp number (10 digits for India, or with the country code)');
const svcSchema = z.object({ whatsapp: waNumber, name: z.string().min(2), description: z.string().max(400).optional(), items: z.union([z.array(z.string()), z.string()]).optional(),
  active: z.coerce.boolean().optional(), allowCustom: z.coerce.boolean().optional(), order: z.coerce.number().optional() });
const parseSvc = (b) => { const d = svcSchema.parse(b); if (typeof d.items === 'string') d.items = d.items.split('\n').map((s) => s.trim()).filter(Boolean); return d; };
const slug = (n) => n.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const strBool = (v) => v === true || v === 'true';
r.get('/services', asyncH(async (req, res) => res.json(await M.Service.find().sort({ order: 1 }))));
r.post('/services', upload.single('image'), asyncH(async (req, res) => {
  const d = parseSvc(req.body); const count = await M.Service.countDocuments();
  res.status(201).json(await M.Service.create({ ...d, active: strBool(req.body.active), allowCustom: strBool(req.body.allowCustom), order: count, slug: slug(d.name), image: req.file ? '/uploads/' + req.file.filename : undefined }));
}));
r.put('/services/:id', upload.single('image'), asyncH(async (req, res) => {
  const d = parseSvc(req.body); const set = { ...d, active: strBool(req.body.active), allowCustom: strBool(req.body.allowCustom), slug: slug(d.name) };
  if (req.file) set.image = '/uploads/' + req.file.filename;
  const s = await M.Service.findByIdAndUpdate(req.params.id, set, { new: true }); if (!s) throw new HttpError(404, 'Service not found'); res.json(s);
}));
r.patch('/services/:id/toggle', asyncH(async (req, res) => { const s = await M.Service.findById(req.params.id); if (!s) throw new HttpError(404, 'Service not found'); s.active = !s.active; await s.save(); res.json(s); }));
r.delete('/services/:id', asyncH(async (req, res) => { await M.Service.findByIdAndDelete(req.params.id); res.json({ ok: true }); }));

// ---------------- payment accounts (bank / UPI that users deposit into) ----------------
const payBase = z.object({
  type: z.enum(['bank', 'upi']), label: z.string().max(60).optional(), note: z.string().max(300).optional(),
  holderName: z.string().max(80).optional(), bankName: z.string().max(80).optional(), accountNumber: z.string().optional(), ifsc: z.string().optional(),
  branch: z.string().max(80).optional(), accountType: z.enum(['savings', 'current']).optional(), upiId: z.string().optional(),
});
const parsePay = (body) => {
  const b = payBase.parse(body); const t = (v) => (v || '').trim();
  if (b.type === 'bank') {
    if (t(b.holderName).length < 2) throw new HttpError(422, 'Account holder name is required');
    if (t(b.bankName).length < 2) throw new HttpError(422, 'Bank name is required');
    if (!/^\d{9,18}$/.test(t(b.accountNumber))) throw new HttpError(422, 'Account number must be 9 to 18 digits');
    if (!/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(t(b.ifsc))) throw new HttpError(422, 'Invalid IFSC (example: HDFC0001234)');
    return { type: 'bank', label: t(b.label), note: t(b.note), holderName: t(b.holderName), bankName: t(b.bankName), accountNumber: t(b.accountNumber), ifsc: t(b.ifsc).toUpperCase(), branch: t(b.branch), accountType: b.accountType || 'current', upiId: '' };
  }
  if (!/^[\w.\-]{2,64}@[A-Za-z][A-Za-z0-9]{1,30}$/.test(t(b.upiId))) throw new HttpError(422, 'Enter a valid UPI ID (example: name@okbank)');
  return { type: 'upi', label: t(b.label), note: t(b.note), holderName: t(b.holderName), upiId: t(b.upiId).toLowerCase(), bankName: '', accountNumber: '', ifsc: '', branch: '' };
};
r.get('/payment-accounts', asyncH(async (req, res) => res.json(await M.PaymentAccount.find().sort({ order: 1, createdAt: 1 }))));
r.post('/payment-accounts', upload.single('qr'), asyncH(async (req, res) => {
  const d = parsePay(req.body); const count = await M.PaymentAccount.countDocuments();
  if (req.file && !req.file.mimetype.startsWith('image/')) throw new HttpError(400, 'The QR code must be an image');
  const acc = await M.PaymentAccount.create({ ...d, order: count, active: req.body.active === undefined ? true : strBool(req.body.active), qrImage: req.file ? '/uploads/' + req.file.filename : undefined });
  await audit(req.user._id, 'payment_account.create', String(acc._id), null, { type: acc.type, label: acc.label }, req.ip); res.status(201).json(acc);
}));
r.put('/payment-accounts/:id', upload.single('qr'), asyncH(async (req, res) => {
  const d = parsePay(req.body); const set = { ...d, active: strBool(req.body.active) };
  if (req.file) { if (!req.file.mimetype.startsWith('image/')) throw new HttpError(400, 'The QR code must be an image'); set.qrImage = '/uploads/' + req.file.filename; }
  if (strBool(req.body.removeQr) && !req.file) set.qrImage = '';
  const acc = await M.PaymentAccount.findByIdAndUpdate(req.params.id, set, { new: true }); if (!acc) throw new HttpError(404, 'Payment account not found');
  await audit(req.user._id, 'payment_account.update', String(acc._id), null, { type: acc.type, label: acc.label }, req.ip); res.json(acc);
}));
r.patch('/payment-accounts/:id/toggle', asyncH(async (req, res) => {
  const acc = await M.PaymentAccount.findById(req.params.id); if (!acc) throw new HttpError(404, 'Payment account not found');
  acc.active = !acc.active; await acc.save(); await audit(req.user._id, 'payment_account.' + (acc.active ? 'enable' : 'disable'), String(acc._id), null, null, req.ip); res.json(acc);
}));
r.delete('/payment-accounts/:id', asyncH(async (req, res) => {
  await M.PaymentAccount.findByIdAndDelete(req.params.id); await audit(req.user._id, 'payment_account.delete', req.params.id, null, null, req.ip); res.json({ ok: true });
}));

// ---------------- deposits ----------------
r.get('/deposits', asyncH(async (req, res) => res.json(await list(M.Deposit, req, { populate: { path: 'user', select: uref }, search: ['txnRef', 'paidTo'] }))));
const lockChoice = z.object({ mode: z.enum(['default', 'days', 'months', 'date']).default('default'), days: z.coerce.number().optional(), months: z.coerce.number().optional(), date: z.string().nullable().optional() });
r.patch('/deposits/:id', validate(z.object({ status: z.enum(['approved', 'rejected']), remarks: z.string().max(300).optional(), lock: lockChoice.optional() })), asyncH(async (req, res) => {
  const lockUntil = req.body.status === 'approved' && req.body.lock ? lockDate(req.body.lock) : null; // validated before anything changes
  const out = await withTx(async (s) => {
    const d = await M.Deposit.findOneAndUpdate({ _id: req.params.id, status: 'pending' }, { status: req.body.status, remarks: req.body.remarks, reviewedBy: req.user._id }, { new: true, session: s });
    if (!d) throw new HttpError(409, 'Already processed');
    if (d.status === 'approved') await credit(s, { userId: d.user, amount: d.amount, bucket: d.target === 'earned' ? 'earned' : 'principal', touchDeposit: d.target !== 'earned', lockUntil: d.target !== 'earned' ? lockUntil : null, type: 'deposit', note: `Deposit approved (${d.target === 'earned' ? 'earned' : 'principal'} wallet)`, relatedId: String(d._id), totals: { totalDeposits: d.amount } });
    if (d.status === 'approved' && d.target !== 'earned') await openPlan(s, d); // principal deposit: starts its own 30-day earning plan
    await notify(s, d.user, `Deposit ${d.status}`, d.remarks || inr(d.amount), '/wallet'); return d;
  });
  if (out.status === 'approved') await depositCommission(out, req.user._id).catch((e) => console.error('deposit commission', e));
  await audit(req.user._id, 'deposit.' + out.status, String(out._id), req.body.remarks, { amount: out.amount, lockUntil }, req.ip); res.json(out);
}));

// ---------------- withdrawals ----------------
const NEXT = { pending: ['approved', 'processing', 'rejected'], approved: ['processing', 'completed', 'rejected'], processing: ['completed', 'rejected'] };
r.get('/withdrawals', asyncH(async (req, res) => res.json(await list(M.Withdrawal, req, { populate: [{ path: 'user', select: uref }, { path: 'bank', select: 'bankName last4 ifsc holderName' }] }))));
r.patch('/withdrawals/:id', validate(z.object({ status: z.enum(['approved', 'processing', 'completed', 'rejected']), remarks: z.string().max(300).optional() })), asyncH(async (req, res) => {
  const out = await withTx(async (s) => {
    const w = await M.Withdrawal.findById(req.params.id).session(s); if (!w) throw new HttpError(404, 'Withdrawal not found');
    if (!(NEXT[w.status] || []).includes(req.body.status)) throw new HttpError(409, `Cannot move from ${w.status} to ${req.body.status}`);
    w.status = req.body.status; w.remarks = req.body.remarks; w.reviewedBy = req.user._id; await w.save({ session: s });
    if (w.status === 'rejected') await credit(s, { userId: w.user, amount: w.amount, split: { principal: w.fromPrincipal || 0, earned: w.fromEarned || 0 }, type: 'withdrawal_refund', note: 'Withdrawal rejected, refunded', relatedId: String(w._id) });
    if (w.status === 'completed') await M.Wallet.updateOne({ user: w.user }, { $inc: { totalWithdrawals: w.amount } }, { session: s });
    await notify(s, w.user, `Withdrawal ${w.status}`, w.remarks || `${inr(w.amount)} (net ${inr(w.net)})`, '/wallet'); return w;
  });
  await audit(req.user._id, 'withdrawal.' + out.status, String(out._id), req.body.remarks, { amount: out.amount, net: out.net }, req.ip); res.json(out);
}));

// ---------------- transfers / transactions / wallets ----------------
r.get('/transfers', asyncH(async (req, res) => res.json(await list(M.Transfer, req, { populate: [{ path: 'from', select: 'name userId' }, { path: 'to', select: 'name userId' }], search: ['reference', 'fromWalletId', 'toWalletId'] }))));
// Approve = credit the recipient's earned income. Reject = refund the sender. Either happens once (status must be pending).
r.patch('/transfers/:id', validate(z.object({ status: z.enum(['completed', 'rejected']), remarks: z.string().max(300).optional() })), asyncH(async (req, res) => {
  const out = await withTx(async (s) => {
    const cur = await M.Transfer.findById(req.params.id).session(s); if (!cur || cur.status !== 'pending') throw new HttpError(409, 'Already processed');
    const to = await M.User.findById(cur.to).session(s);
    // check before changing anything, so a refused approval leaves the transfer pending
    if (req.body.status === 'completed' && (!to || to.status !== 'active')) throw new HttpError(409, 'The recipient account is not active. Reject this transfer to refund the sender.');
    const t = await M.Transfer.findOneAndUpdate({ _id: req.params.id, status: 'pending' }, { status: req.body.status, remarks: req.body.remarks, reviewedBy: req.user._id }, { new: true, session: s });
    if (!t) throw new HttpError(409, 'Already processed');
    if (t.status === 'completed') {
      await credit(s, { userId: t.to, amount: t.amount, bucket: 'earned', type: 'transfer_in', note: `From ${(await M.User.findById(t.from).session(s))?.userId} (earned income)`, relatedId: t.reference });
      await M.Wallet.updateOne({ user: t.from }, { $inc: { totalTransfers: t.amount } }, { session: s });
      await notify(s, t.to, 'Funds received', `${inr(t.amount)} earned income`, '/wallet');
      await notify(s, t.from, 'Transfer approved', `${inr(t.amount)} sent to ${to.userId}`, '/wallet');
    } else {
      await credit(s, { userId: t.from, amount: t.amount, bucket: 'earned', type: 'transfer_refund', note: 'Transfer rejected, refunded', relatedId: t.reference });
      await notify(s, t.from, 'Transfer rejected', t.remarks || `${inr(t.amount)} refunded to your earned income`, '/wallet');
    }
    return t;
  });
  await audit(req.user._id, 'transfer.' + out.status, out.reference, req.body.remarks, { amount: out.amount }, req.ip); res.json(out);
}));
r.get('/transactions', asyncH(async (req, res) => res.json(await list(M.WalletTransaction, req, { populate: { path: 'user', select: 'name userId walletId' }, search: ['reference', 'note'], keys: ['type'] }))));
r.get('/wallets', asyncH(async (req, res) => {
  const f = {};
  if (req.query.search) { const us = await M.User.find({ $or: [{ walletId: rx(req.query.search) }, { mobile: rx(req.query.search) }, { name: rx(req.query.search) }, { userId: rx(req.query.search) }] }).select('_id'); f.user = { $in: us.map((u) => u._id) }; }
  const { p, l, skip } = page(req.query);
  const [items, total] = await Promise.all([M.Wallet.find(f).populate('user', 'name userId').sort({ balance: -1 }).skip(skip).limit(l), M.Wallet.countDocuments(f)]);
  const L = (await getSettings()).wallet.principalLock;
  res.json({ items: items.map((w) => ({ ...w.toObject(), lock: lockInfo(L, w) })), total, page: p, limit: l });
}));
// Admin sets when one user's principal unlocks: {mode:'unlock'} now, 'days'/'months' from today, a fixed 'date', or 'default' (back to the Settings rule).
r.put('/wallets/:userId/lock', validate(z.object({ mode: z.enum(['unlock', 'default', 'days', 'months', 'date']), days: z.coerce.number().optional(), months: z.coerce.number().optional(), date: z.string().nullable().optional() })), asyncH(async (req, res) => {
  const { mode } = req.body; let set;
  if (mode === 'default') set = { lockManual: false, lockUntil: null };
  else if (mode === 'unlock') set = { lockManual: true, lockUntil: new Date() };
  else set = { lockManual: true, lockUntil: lockDate(req.body) };
  const w = await M.Wallet.findOneAndUpdate({ user: req.params.userId }, { $set: set }, { new: true });
  if (!w) throw new HttpError(404, 'Wallet not found');
  const info = lockInfo((await getSettings()).wallet.principalLock, w);
  await audit(req.user._id, 'wallet.lock', String(req.params.userId), mode, { unlockAt: info.unlockAt }, req.ip);
  await M.Notification.create({ user: w.user, title: info.locked ? 'Franchise partner wallet lock updated' : 'Franchise partner wallet unlocked', body: info.locked && info.unlockAt ? 'Your Franchise partner wallet unlocks on ' + info.unlockAt.toISOString().slice(0, 10) : 'Your full balance can now be withdrawn.', link: '/wallet' });
  res.json({ ...w.toObject(), lock: info });
}));
const findByRef = async (ref) => {
  const v = String(ref || '').trim(); const up = v.toUpperCase(); const digits = v.replace(/\D/g, '').slice(-10);
  const found = await M.User.find({ role: 'user', $or: [{ userId: up }, { walletId: up }, ...(digits.length === 10 ? [{ mobile: digits }] : [])] }).limit(2);
  if (!found.length) throw new HttpError(404, 'No user found with this User ID or mobile');
  if (found.length > 1) throw new HttpError(409, 'More than one match. Use the User ID.');
  return found[0];
};
r.get('/wallets/lookup/:ref', asyncH(async (req, res) => {
  const u = await findByRef(req.params.ref);
  const w = await M.Wallet.findOne({ user: u._id }); res.json({ name: u.name, userId: u.userId, mobile: u.mobile, balance: w?.balance || 0, principal: w?.principal || 0, earned: w?.earned || 0 });
}));
// Admin adds or deducts money in a user's wallet. A reason is mandatory and every adjustment is written to the audit log and the user's ledger.
r.post('/wallets/adjust', validate(z.object({ ref: z.string().min(3), direction: z.enum(['credit', 'debit']), bucket: z.enum(['auto', 'principal', 'earned']).default('auto'), amount: z.coerce.number().int().min(1), reason: z.string().min(5).max(300), allowNegative: z.boolean().default(false) })), asyncH(async (req, res) => {
  const { direction, bucket, amount, reason, allowNegative } = req.body;
  const u = await findByRef(req.body.ref);
  const out = await withTx(async (s) => {
    const o = direction === 'credit'
      ? await credit(s, { userId: u._id, amount, bucket: bucket === 'earned' ? 'earned' : 'principal', touchDeposit: bucket !== 'earned', type: 'adjustment', note: 'Admin credit: ' + reason })
      : await debit(s, { userId: u._id, amount, policy: bucket === 'auto' ? 'principal_first' : bucket, type: 'adjustment', allowNegative, note: 'Admin deduction: ' + reason });
    await notify(s, u._id, direction === 'credit' ? 'Funds added to your wallet' : 'Funds deducted from your wallet', `${inr(amount)} · ${reason}`, '/wallet');
    return o;
  });
  await audit(req.user._id, 'wallet.adjust', u.userId, reason, { direction, bucket, amount, allowNegative: !!allowNegative }, req.ip);
  res.json({ balance: out.wallet.balance, principal: out.wallet.principal, earned: out.wallet.earned });
}));
r.get('/audit-logs', asyncH(async (req, res) => res.json(await list(M.AuditLog, req, { populate: { path: 'actor', select: 'name' }, search: ['action', 'target', 'reason'], keys: [] }))));

// ---------------- bank accounts ----------------
r.get('/banks', asyncH(async (req, res) => {
  const o = await list(M.BankAccount, req, { populate: { path: 'user', select: uref }, search: ['bankName', 'holderName', 'last4'] });
  o.items = o.items.map((b) => ({ _id: b._id, user: b.user, holderName: b.holderName, bankName: b.bankName, masked: '•••• ' + b.last4, ifsc: b.ifsc, type: b.type, status: b.status, remarks: b.remarks, passbook: b.passbook || '', createdAt: b.createdAt })); res.json(o);
}));
r.patch('/banks/:id', validate(z.object({ status: z.enum(['verified', 'rejected']), remarks: z.string().max(300).optional() })), asyncH(async (req, res) => {
  const b = await M.BankAccount.findByIdAndUpdate(req.params.id, req.body, { new: true }); if (!b) throw new HttpError(404, 'Bank account not found');
  await M.Notification.create({ user: b.user, title: `Bank account ${b.status}`, body: b.remarks || b.bankName, link: '/banks' });
  await audit(req.user._id, 'bank.' + b.status, String(b._id), req.body.remarks, null, req.ip); res.json({ ok: true });
}));
// The full account number is only shown on demand, to pay a withdrawal, and every reveal is audited.
r.get('/banks/:id/reveal', asyncH(async (req, res) => {
  const b = await M.BankAccount.findById(req.params.id).populate('user', 'name userId'); if (!b) throw new HttpError(404, 'Bank account not found');
  await audit(req.user._id, 'bank.reveal', String(b._id), null, { user: b.user?.userId }, req.ip);
  res.json({ holderName: b.holderName, bankName: b.bankName, accountNumber: dec(b.accountEnc), ifsc: b.ifsc, type: b.type, owner: b.user?.name, passbook: b.passbook || '' });
}));

// ---------------- referrals ----------------
r.get('/referrals', asyncH(async (req, res) => res.json(await list(M.Referral, req, { populate: [{ path: 'referrer', select: 'name userId referralCode' }, { path: 'referred', select: 'name userId' }], keys: [] }))));
r.get('/commissions', asyncH(async (req, res) => res.json(await list(M.ReferralCommission, req, { populate: [{ path: 'referrer', select: 'name userId' }, { path: 'referred', select: 'name userId' }] }))));
r.patch('/commissions/:id', validate(z.object({ status: z.enum(['approved', 'rejected']), remarks: z.string().optional() })), asyncH(async (req, res) => {
  if (req.body.status === 'approved') await approveCommission(req.params.id, req.user._id);
  else { const c = await M.ReferralCommission.findOneAndUpdate({ _id: req.params.id, status: 'pending' }, { status: 'rejected', reviewedBy: req.user._id }); if (!c) throw new HttpError(409, 'Already processed'); }
  await audit(req.user._id, 'commission.' + req.body.status, req.params.id, null, null, req.ip); res.json({ ok: true });
}));

// ---------------- daily returns ----------------
r.get('/returns', asyncH(async (req, res) => res.json(await list(M.DailyReturn, req, { populate: { path: 'user', select: 'name userId' }, keys: ['date'] }))));
r.get('/monthly-returns', asyncH(async (req, res) => res.json(await list(M.MonthlyReturn, req, { populate: { path: 'user', select: 'name userId' }, keys: ['month'] }))));
r.post('/returns/run-month-end', asyncH(async (req, res) => { const out = await runMonthEnd({ force: true }); await audit(req.user._id, 'returns.month_end', out.month || '', null, out, req.ip); res.json(out); }));
r.post('/returns/run', asyncH(async (req, res) => { const out = await runDailyReturns(); await audit(req.user._id, 'returns.run', out.date || '', null, out, req.ip); res.json(out); }));

// ---------------- banners (landing page) ----------------
const bannerBody = z.object({ title: z.string().max(80).optional(), subtitle: z.string().max(160).optional(), link: z.string().max(300).optional() });
const imgOnly = (f) => { if (f && !f.mimetype.startsWith('image/')) throw new HttpError(400, 'The banner must be an image (PNG, JPG or WEBP)'); };
r.get('/banners', asyncH(async (req, res) => res.json(await M.Banner.find().sort({ order: 1, createdAt: -1 }))));
r.post('/banners', upload.single('image'), asyncH(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose a banner image'); imgOnly(req.file); const b = bannerBody.parse(req.body); const count = await M.Banner.countDocuments();
  const doc = await M.Banner.create({ ...b, image: '/uploads/' + req.file.filename, order: count, active: req.body.active === undefined ? true : strBool(req.body.active) });
  await audit(req.user._id, 'banner.create', String(doc._id), null, null, req.ip); res.status(201).json(doc);
}));
r.put('/banners/:id', upload.single('image'), asyncH(async (req, res) => {
  imgOnly(req.file); const b = bannerBody.parse(req.body); const set = { ...b, active: strBool(req.body.active), order: Number(req.body.order) || 0 }; if (req.file) set.image = '/uploads/' + req.file.filename;
  const doc = await M.Banner.findByIdAndUpdate(req.params.id, set, { new: true }); if (!doc) throw new HttpError(404, 'Banner not found'); res.json(doc);
}));
r.patch('/banners/:id/toggle', asyncH(async (req, res) => { const b = await M.Banner.findById(req.params.id); if (!b) throw new HttpError(404, 'Banner not found'); b.active = !b.active; await b.save(); res.json(b); }));
r.delete('/banners/:id', asyncH(async (req, res) => { await M.Banner.findByIdAndDelete(req.params.id); await audit(req.user._id, 'banner.delete', req.params.id, null, null, req.ip); res.json({ ok: true }); }));

// ---------------- settings / notifications ----------------
const pct = (max) => z.coerce.number().min(0).max(max);
const feeRow = z.object({ enabled: z.boolean(), label: z.string().min(1).max(40), percent: pct(50) });
r.get('/settings', asyncH(async (req, res) => { const s = await getSettings(); res.json({ ...s, preview: { dailyPercent: dailyPercent(s.returns) } }); }));
r.put('/settings', validate(z.object({
  returns: z.object({ enabled: z.boolean(), inputMode: z.enum(['daily', 'monthly']).default('daily'), dailyPercent: pct(10).default(0), monthlyPercent: pct(60), daysBasis: z.enum(['calendar', 'fixed30']), base: z.enum(['deposit', 'principal', 'balance', 'earned']).default('deposit'), planDays: z.coerce.number().int().min(1).max(3650).default(30), minBalance: z.coerce.number().int().min(0), frequency: z.literal('daily').default('daily'), startDate: z.string().nullable().optional(), conditions: z.string().max(1500) }),
  principalReturn: z.object({ enabled: z.boolean(), percent: pct(100), minPrincipal: z.coerce.number().int().min(0), conditions: z.string().max(1500) }),
  referral: z.object({ enabled: z.boolean(), bookingEnabled: z.boolean().default(true), percent: pct(50), basis: z.literal('booking_amount').default('booking_amount'), eligibleActivity: z.enum(['first_completed_booking', 'every_completed_booking']), autoApprove: z.boolean(),
    deposit: z.object({ enabled: z.boolean(), mode: z.enum(['percent', 'fixed']).default('percent'), percent: pct(50), fixedAmount: z.coerce.number().int().min(0).default(0), eligible: z.enum(['first_deposit', 'every_deposit']), minAmount: z.coerce.number().int().min(0) }),
    earning: z.object({ enabled: z.boolean(), percent: pct(50), payout: z.enum(['daily', 'month_end']).default('month_end'), display: z.enum(['daily', 'overall']).default('daily') }) }),
  wallet: z.object({ minWithdrawal: z.coerce.number().int().min(100), minDeposit: z.coerce.number().int().min(100), methods: z.array(z.string()).min(1), depositInstructions: z.string().max(600),
    tds: feeRow, service: feeRow, principalLock: z.object({ enabled: z.boolean(), mode: z.enum(['days', 'date']), days: z.coerce.number().int().min(0).max(3650), date: z.string().nullable().optional() }) }),
  vendor: z.object({ commissionPercent: pct(100).default(10), minWithdrawal: z.coerce.number().int().min(100).default(50000) }).default({}),
  partner: z.object({ commissionPercent: pct(100).default(10), minWithdrawal: z.coerce.number().int().min(100).default(50000) }).default({}),
  contact: z.object({ whatsapp: z.string().regex(/^\d{8,15}$/, 'WhatsApp number: digits only with country code, e.g. 919876543210'), message: z.string().max(200), phone: z.string().max(40), email: z.string().max(120), address: z.string().max(200) }),
  legalReviewConfirmed: z.boolean().optional() })), asyncH(async (req, res) => {
  const { legalReviewConfirmed, ...data } = req.body; const cur = await getSettings();
  const on = (n, o) => n?.enabled && !o?.enabled;
  const enabling = on(data.returns, cur.returns) || on(data.principalReturn, cur.principalReturn) || on(data.referral, cur.referral) || on(data.referral.deposit, cur.referral.deposit) || on(data.referral.earning, cur.referral.earning);
  if (enabling && !legalReviewConfirmed) throw new HttpError(400, 'Tick the confirmation that legal/regulatory review is complete before switching on earnings or referral payouts');
  if (data.wallet.principalLock.enabled && data.wallet.principalLock.mode === 'date' && !data.wallet.principalLock.date) throw new HttpError(400, 'Choose the date until which principal stays locked');
  await M.ApplicationSetting.findOneAndUpdate({ key: 'app' }, { key: 'app', data }, { upsert: true });
  await audit(req.user._id, 'settings.update', 'app', null, data, req.ip); res.json(await getSettings());
}));
// Full Aadhaar / PAN are shown only on request, and every view is written to the audit log.
r.get('/users/:id/kyc', asyncH(async (req, res) => {
  const u = await M.User.findById(req.params.id).select('+aadhaarEnc +panEnc name userId'); if (!u) throw new HttpError(404, 'User not found');
  await audit(req.user._id, 'user.kyc_view', u.userId, null, null, req.ip);
  res.json({ aadhaar: u.aadhaarEnc ? dec(u.aadhaarEnc) : null, pan: u.panEnc ? dec(u.panEnc) : null });
}));
r.get('/notifications/unread', asyncH(async (req, res) => { const f = { forAdmin: true, read: false }; const [count, latest] = await Promise.all([M.Notification.countDocuments(f), M.Notification.findOne(f).sort({ createdAt: -1 }).select('title body link')]); res.json({ count, latest }); }));
r.get('/notifications', asyncH(async (req, res) => res.json(await M.Notification.find({ forAdmin: true }).sort({ createdAt: -1 }).limit(50))));
r.post('/notifications/read-all', asyncH(async (req, res) => { await M.Notification.updateMany({ forAdmin: true, read: false }, { read: true }); res.json({ ok: true }); }));
module.exports = r;
