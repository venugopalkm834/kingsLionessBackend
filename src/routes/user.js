const r = require('express').Router();
const { z } = require('zod');
const { Service, Booking, Banner, Deposit, PaymentAccount, Withdrawal, Transfer, BankAccount, Wallet, WalletTransaction, DailyReturn, MonthlyReturn, Vendor, EarningPlan, Referral, ReferralCommission, Notification, User } = require('../models');
const { vcredit } = require('../utils/vendorWallet');
const { Partner, PartnerBusiness, PartnerProduct, PartnerOrder } = require('../models');
const { newOrderId } = require('../utils/partners');
const { resolveMapLink } = require('../utils/maplink');
const { notifyPartner, notifyVendor } = require('../utils/notify');
const { payPartner, refundBooking, reserveStock, restoreStock, cancelOrder, orderRef } = require('../utils/partnerPay');
const { ids, HttpError, asyncH, withTx, enc, page, inr, fmtDate } = require('../utils/helpers');
const { auth, validate, idem, upload, uploadAudio } = require('../middleware');
const { getSettings, credit, debit, notify, notifyAdmin, dailyPercent, planPercent, planDays, baseField, daysIn, lockInfo, calcFees, todayStr } = require('../utils/ledger');

// ---------------- public ----------------
r.get('/services', asyncH(async (req, res) => res.json(await Service.find({ active: true }).sort({ order: 1 }))));
// Notification sound chosen by the admin: a built-in preset, or an uploaded audio file kept in the database (so it survives redeploys).
const SOUND_PRESETS = ['ding', 'beep', 'chime', 'coin'];
const soundConfig = async () => { const d = (await require('../models').ApplicationSetting.findOne({ key: 'sound' }).select('data.preset data.v data.mime').lean())?.data || {}; const custom = d.preset === 'custom' && !!d.mime; return { preset: custom ? 'custom' : SOUND_PRESETS.includes(d.preset) ? d.preset : 'ding', v: d.v || 0 }; };
r.get('/sound/custom', asyncH(async (req, res) => {
  const d = (await require('../models').ApplicationSetting.findOne({ key: 'sound' }).lean())?.data;
  if (!d?.b64) return res.status(404).json({ error: 'No custom sound' });
  res.set({ 'Content-Type': d.mime, 'Cache-Control': 'public, max-age=86400', 'X-Content-Type-Options': 'nosniff' }).send(Buffer.from(d.b64, 'base64'));
}));
r.get('/program-info', asyncH(async (req, res) => {
  const s = await getSettings();
  res.json({
    sound: await soundConfig(),
    returns: { enabled: s.returns.enabled, inputMode: s.returns.inputMode, monthlyPercent: s.returns.monthlyPercent, dailyPercent: dailyPercent(s.returns), daysBasis: s.returns.daysBasis, base: s.returns.base, minBalance: s.returns.minBalance, conditions: s.returns.conditions },
    principalReturn: { enabled: s.principalReturn.enabled, percent: s.principalReturn.percent, minPrincipal: s.principalReturn.minPrincipal, conditions: s.principalReturn.conditions },
    referral: { enabled: s.referral.enabled, bookingEnabled: s.referral.bookingEnabled, percent: s.referral.percent, eligibleActivity: s.referral.eligibleActivity, deposit: s.referral.deposit, earning: s.referral.earning },
    wallet: { minDeposit: s.wallet.minDeposit, minWithdrawal: s.wallet.minWithdrawal, methods: s.wallet.methods, depositInstructions: s.wallet.depositInstructions, tds: s.wallet.tds, service: s.wallet.service, principalLock: s.wallet.principalLock },
    contact: s.contact,
  });
}));
r.get('/banners', asyncH(async (req, res) => res.json(await Banner.find({ active: true }).sort({ order: 1, createdAt: -1 }).select('image title subtitle link'))));
r.get('/referral/check/:code', asyncH(async (req, res) => { const u = await User.findOne({ referralCode: req.params.code.toUpperCase() }); res.json({ valid: !!u }); }));

// ---------------- vendors (approved ones only) ----------------
// Public: anyone can browse vendors, also before logging in. Only approved vendors are listed.
// Search by pincode and/or any words in the address, city, company or vendor name, or description.
const rxEsc = (t) => String(t).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
r.get('/vendors', asyncH(async (req, res) => {
  const q = { status: 'active' }; const text = String(req.query.q || '').trim().slice(0, 80); const pin = String(req.query.pincode || '').replace(/\D/g, '').slice(0, 6);
  if (pin) q.pincode = new RegExp('^' + pin);
  if (text) { const rx = new RegExp(rxEsc(text), 'i'); q.$or = ['address', 'city', 'companyName', 'name', 'description', 'pincode', 'menu.name'].map((f) => ({ [f]: rx })); }
  const items = await Vendor.find(q).sort({ companyName: 1 }).limit(200);
  res.json(items.map((v) => ({ id: v._id, vendorId: v.vendorId, companyName: v.companyName, name: v.name, mobile: v.mobile, address: v.address, city: v.city, pincode: v.pincode, description: v.description, images: v.images || [],
    location: v.location?.lat != null ? { lat: v.location.lat, lng: v.location.lng } : null, menu: (v.menu || []).map((m) => ({ name: m.name, price: m.price, note: m.note })) })));
}));

// Public list of partner businesses (only approved partners, and only listings that are switched on and not hidden).
r.get('/partner-businesses', asyncH(async (req, res) => {
  const { Partner, PartnerBusiness } = require('../models');
  const ok = (await Partner.find({ status: 'active' }).select('_id')).map((x) => x._id);
  const q = { partner: { $in: ok }, status: 'active', hidden: { $ne: true } };
  const cat = String(req.query.category || '').trim().slice(0, 60); if (cat) q.category = cat;
  const pinq = String(req.query.pincode || '').replace(/\D/g, '').slice(0, 6); if (pinq) q.pincode = new RegExp('^' + pinq);
  const text = String(req.query.q || '').trim().slice(0, 80);
  if (text) { const rx = new RegExp(rxEsc(text), 'i'); q.$or = ['name', 'category', 'description', 'address', 'city', 'pincode', 'offerings'].map((f) => ({ [f]: rx })); }
  const items = await PartnerBusiness.find(q).populate('partner', 'partnerId name businessName').sort({ name: 1 }).limit(200);
  const cats = await PartnerBusiness.distinct('category', { partner: { $in: ok }, status: 'active', hidden: { $ne: true } });
  res.json({ categories: cats.sort(), items: items.map((b) => ({ id: b._id, businessId: b.businessId, name: b.name, kind: b.kind, category: b.category, description: b.description, offerings: b.offerings || [], address: b.address, city: b.city, pincode: b.pincode,
    contactMobile: b.contactMobile, whatsapp: b.whatsapp, email: b.email, website: b.website, hours: b.hours, priceInfo: b.priceInfo, establishedYear: b.establishedYear, teamSize: b.teamSize, location: b.location?.lat != null ? { lat: b.location.lat, lng: b.location.lng } : null, images: b.images || [], owner: b.partner?.businessName || b.partner?.name || '' })) });
}));

// Products a partner sells (the Sales button). Shown for one business: products of that business plus those the partner offers in all of their businesses.
r.get('/partner-businesses/:id/products', asyncH(async (req, res) => {
  const biz = await PartnerBusiness.findOne({ _id: req.params.id, status: 'active', hidden: { $ne: true } }); if (!biz) throw new HttpError(404, 'This business is not available');
  if (!(await Partner.exists({ _id: biz.partner, status: 'active' }))) throw new HttpError(404, 'This business is not available');
  const items = await PartnerProduct.find({ partner: biz.partner, status: 'active', $or: [{ business: biz._id }, { business: null }, { business: { $exists: false } }] }).sort({ name: 1 }).limit(300);
  res.json(items.map((p) => ({ id: p._id, productId: p.productId, name: p.name, description: p.description, category: p.category, unit: p.unit, price: p.price, mrp: p.mrp || 0, images: p.images || [], inStock: !p.trackStock || p.stock > 0, stock: p.trackStock ? p.stock : null })));
}));

r.use(auth);

// ---------------- bookings (multipart: optional voice note in field "audio") ----------------
const bookingSchema = z.object({
  serviceId: z.string().optional(), category: z.string().max(80).optional(), serviceName: z.string().min(2).max(120), description: z.string().max(1000).optional(),
  quantity: z.coerce.number().int().min(1).max(1000).default(1), mobile: z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile'),
  address: z.string().min(5).max(400), preferredDate: z.coerce.date().refine((d) => d >= new Date(Date.now() - 864e5), 'Date cannot be in the past'),
  additional: z.string().max(1000).optional(),
  lat: z.coerce.number().min(6).max(37.5).optional(), lng: z.coerce.number().min(68).max(98).optional(),
});
r.post('/bookings', uploadAudio.single('audio'), validate(bookingSchema), asyncH(async (req, res) => {
  const b = req.body; let svc = null;
  if (b.serviceId) { svc = await Service.findOne({ _id: b.serviceId, active: true }); if (!svc) throw new HttpError(400, 'Service unavailable'); }
  const u = req.user;
  const bk = await Booking.create({ bookingId: ids.booking(), user: u._id, service: svc?._id, category: svc?.name || b.category || 'Others', serviceName: b.serviceName,
    customerName: u.name, username: u.username, userCode: u.userId, mobile: b.mobile, description: b.description, quantity: b.quantity, address: b.address, location: (b.lat != null && b.lng != null) ? { lat: b.lat, lng: b.lng } : undefined, 
    preferredDate: b.preferredDate, additional: b.additional, audio: req.file ? '/uploads/' + req.file.filename : undefined, timeline: [{ status: 'pending', note: 'Booking received' }] });
  await notifyAdmin('New booking ' + bk.bookingId, `${u.name} booked ${b.serviceName}${req.file ? ' (voice note attached)' : ''}`, '/admin/bookings');
  res.status(201).json(bk);
}));
r.post('/resolve-map-link', validate(z.object({ url: z.string().trim().url().max(500) })), asyncH(async (req, res) => res.json({ location: await resolveMapLink(req.body.url) })));
r.get('/bookings', asyncH(async (req, res) => {
  const { p, l, skip } = page(req.query); const q = { user: req.user._id }; if (req.query.status) q.status = req.query.status;
  const [items, total] = await Promise.all([Booking.find(q).sort({ createdAt: -1 }).skip(skip).limit(l), Booking.countDocuments(q)]);
  res.json({ items, total, page: p, limit: l });
}));

// ---- Pay a partner straight from the wallet (earned income only). Optionally for one of your bookings with that partner. ----
r.post('/partner-businesses/:id/pay', validate(z.object({ amount: z.coerce.number().int().min(1), note: z.string().trim().max(200).optional().default(''), bookingId: z.string().trim().max(60).optional().default('') })), asyncH(async (req, res) => {
  const biz = await PartnerBusiness.findById(req.params.id); const partner = biz && await Partner.findOne({ _id: biz.partner, status: 'active' }); if (!partner) throw new HttpError(404, 'This partner is not available');
  const { amount, note, bookingId } = req.body; let bk = null;
  if (bookingId) { bk = await Booking.findOne({ bookingId, user: req.user._id, partner: partner._id }); if (!bk) throw new HttpError(404, 'That booking was not found with this partner'); if (['cancelled', 'completed'].includes(bk.status)) throw new HttpError(400, 'You can only pay for a booking that is still open'); }
  const reference = ids.txn('PPY'); const label = partner.businessName || partner.name;
  await payPartner(req.user, partner, amount, `To partner ${partner.partnerId} ${label}${bk ? ' (booking ' + bk.bookingId + ')' : ''}`, `Payment from ${req.user.name} (${req.user.userId})${bk ? ' for booking ' + bk.bookingId : ''}${note ? ' - ' + note : ''}`, reference);
  if (bk) { bk.paidAmount = (bk.paidAmount || 0) + amount; bk.timeline.push({ status: bk.status, note: `Paid ${inr(amount)} from wallet` }); await bk.save(); }
  await notifyAdmin('Partner payment', `${req.user.name} paid ${inr(amount)} to ${label} (${partner.partnerId})`, '/admin/partners').catch(() => {});
  res.status(201).json({ reference, amount, partner: label, partnerId: partner.partnerId, bookingId: bk ? bk.bookingId : '' });
}));

// ---- Order products: pay from the wallet at checkout, the money goes straight into the partner wallet ----
const orderSchema = z.object({ items: z.array(z.object({ productId: z.string().min(1), qty: z.coerce.number().int().min(1).max(100) })).min(1).max(30),
  mobile: z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile'), address: z.string().trim().min(5).max(400), note: z.string().trim().max(300).optional().default(''),
  lat: z.coerce.number().min(6).max(37.5).optional(), lng: z.coerce.number().min(68).max(98).optional() });
r.post('/partner-businesses/:id/order', validate(orderSchema), asyncH(async (req, res) => {
  const biz = await PartnerBusiness.findOne({ _id: req.params.id, status: 'active', hidden: { $ne: true } }); const partner = biz && await Partner.findOne({ _id: biz.partner, status: 'active' }); if (!partner) throw new HttpError(404, 'This business is not available');
  const want = new Map(); req.body.items.forEach((i) => want.set(i.productId, (want.get(i.productId) || 0) + i.qty));
  const prods = await PartnerProduct.find({ _id: { $in: [...want.keys()] }, partner: partner._id, status: 'active', $or: [{ business: biz._id }, { business: null }, { business: { $exists: false } }] });
  if (prods.length !== want.size) throw new HttpError(400, 'Some products are no longer available. Please refresh and try again.');
  const lines = prods.map((p) => ({ product: p._id, name: p.name, unit: p.unit, price: p.price, qty: want.get(String(p._id)), image: (p.images || [])[0], track: !!p.trackStock }));
  if (lines.some((l) => l.qty > 100)) throw new HttpError(400, 'Too many of one product');
  const total = lines.reduce((n, l) => n + l.price * l.qty, 0); if (!(total >= 1)) throw new HttpError(400, 'Invalid order total');
  const label = partner.businessName || partner.name; const orderId = await newOrderId(); const reference = orderRef();
  await reserveStock(lines);
  try { await payPartner(req.user, partner, total, `Order ${orderId} from ${label}`, `Order ${orderId} paid by ${req.user.name} (${req.user.userId})`, orderId); }
  catch (e) { await restoreStock(lines); throw e; }
  let o;
  try {
    o = await PartnerOrder.create({ orderId, user: req.user._id, partner: partner._id, business: biz._id, businessName: biz.name, partnerName: label, customerName: req.user.name, mobile: req.body.mobile, address: req.body.address, location: (req.body.lat != null && req.body.lng != null) ? { lat: req.body.lat, lng: req.body.lng } : undefined, note: req.body.note,
      items: lines.map(({ track, ...l }) => l), total, timeline: [{ status: 'new', note: 'Order placed and paid from wallet' }] });
  } catch (e) { // could not save the order: give everything back
    await restoreStock(lines); const { refundToUser } = require('../utils/partnerPay'); await refundToUser(req.user._id, partner._id, total, `Order ${orderId} could not be saved, refunded`, orderId).catch(() => {}); throw e; }
  await notifyPartner(partner._id, 'New order ' + orderId, `${req.user.name} ordered ${lines.length} product${lines.length === 1 ? '' : 's'} worth ${inr(total)}. The money is in your wallet. Accept the order to deliver it.`);
  await notifyAdmin('New partner order ' + orderId, `${req.user.name} ordered from ${label}: ${inr(total)}`, '/admin/partners').catch(() => {});
  res.status(201).json({ id: o._id, orderId, total, status: o.status });
}));
r.get('/my-orders', asyncH(async (req, res) => res.json(await PartnerOrder.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(100))));
r.post('/my-orders/:id/cancel', asyncH(async (req, res) => {
  const o = await PartnerOrder.findOne({ _id: req.params.id, user: req.user._id }); if (!o) throw new HttpError(404, 'Order not found');
  if (o.status !== 'new') throw new HttpError(400, 'Only an order the partner has not accepted yet can be cancelled. Please contact the partner.');
  await cancelOrder(o, 'Cancelled by customer', 'customer'); res.json(o);
}));

// Book a partner's business. The booking goes to that partner (they confirm, work on it and complete it); the admin team is told too and can still see it.
const partnerBookSchema = z.object({
  mobile: z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile'), address: z.string().min(5).max(400), quantity: z.coerce.number().int().min(1).max(1000).default(1),
  preferredDate: z.coerce.date().refine((d) => d >= new Date(Date.now() - 864e5), 'Date cannot be in the past'), description: z.string().max(1000).optional(), additional: z.string().max(1000).optional(),
  lat: z.coerce.number().min(6).max(37.5).optional(), lng: z.coerce.number().min(68).max(98).optional(),
});
r.post('/partner-businesses/:id/book', validate(partnerBookSchema), asyncH(async (req, res) => {
  const { Partner, PartnerBusiness } = require('../models');
  const biz = await PartnerBusiness.findOne({ _id: req.params.id, status: 'active', hidden: { $ne: true } }); if (!biz) throw new HttpError(404, 'This service is not available right now');
  const partner = await Partner.findOne({ _id: biz.partner, status: 'active' }); if (!partner) throw new HttpError(404, 'This service is not available right now');
  const b = req.body; const u = req.user;
  const bk = await Booking.create({ bookingId: ids.booking(), user: u._id, category: biz.category, serviceName: biz.name, customerName: u.name, username: u.username, userCode: u.userId, mobile: b.mobile, description: b.description,
    quantity: b.quantity, address: b.address, location: (b.lat != null && b.lng != null) ? { lat: b.lat, lng: b.lng } : undefined, preferredDate: b.preferredDate, additional: b.additional, partner: partner._id, partnerBusiness: biz._id, partnerName: partner.businessName || partner.name, businessName: biz.name,
    timeline: [{ status: 'pending', note: 'Booking sent to ' + (partner.businessName || partner.name) }] });
  await notifyPartner(partner._id, 'New booking ' + bk.bookingId, `${u.name} (${b.mobile}) booked "${biz.name}". Open your dashboard to accept it.`);
  await notifyAdmin('New partner booking ' + bk.bookingId, `${u.name} booked "${biz.name}" with ${partner.businessName || partner.name}`, '/admin/bookings');
  res.status(201).json(bk);
}));
r.post('/bookings/:id/cancel', asyncH(async (req, res) => {
  const b = await Booking.findOne({ _id: req.params.id, user: req.user._id });
  if (!b) throw new HttpError(404, 'Booking not found'); if (b.status !== 'pending') throw new HttpError(400, 'Only pending bookings can be cancelled');
  const back = await refundBooking(b, `Refund for cancelled booking ${b.bookingId}`);
  if (b.partner) await notifyPartner(b.partner, 'Booking ' + b.bookingId + ' cancelled', `${b.customerName} cancelled this booking${back ? '. ' + inr(back) + ' was returned to the customer from your wallet' : ''}.`);
  b.status = 'cancelled'; b.timeline.push({ status: 'cancelled', note: 'Cancelled by customer' + (back ? `. ${inr(back)} returned to your wallet` : '') }); await b.save(); res.json(b);
}));

// ---------------- wallet ----------------
r.get('/wallet', asyncH(async (req, res) => {
  const [w, s, recent, today] = await Promise.all([Wallet.findOne({ user: req.user._id }), getSettings(),
    WalletTransaction.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(8), DailyReturn.findOne({ user: req.user._id, date: todayStr() })]);
  if (!w) throw new HttpError(404, 'Wallet not found');
  const lock = lockInfo(s.wallet.principalLock, w);
  const withdrawable = Math.max(0, lock.locked ? w.earned : w.balance);
  const nd = new Date(); const monthEnd = new Date(nd.getFullYear(), nd.getMonth() + 1, 0).toISOString().slice(0, 10);
  // Earning shown to the user. "deposit" mode: every principal deposit has its own plan that earns daily for N days from the deposit date.
  const isPlan = s.returns.base === 'deposit';
  const dp = isPlan ? planPercent(s.returns) : dailyPercent(s.returns);
  const addDays = (str, n) => new Date(Date.UTC(...str.split('-').map((x, i) => (i === 1 ? Number(x) - 1 : Number(x))), 0) + n * 864e5).toISOString().slice(0, 10);
  const plans = isPlan ? (await EarningPlan.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(50)).map((p) => ({ _id: p._id, principal: p.principal, startDate: p.startDate, endDate: addDays(p.startDate, p.days), days: p.days, paidDays: p.paidDays, totalPaid: p.totalPaid, status: p.status, perDay: Math.floor((p.principal * dp) / 100) })) : [];
  const live = plans.filter((p) => p.status === 'active');
  const baseKey = isPlan ? 'deposit' : baseField(s.returns);
  const base = isPlan ? live.reduce((a, p) => a + p.principal, 0) : w[baseKey];
  const qualifies = isPlan ? live.length > 0 : base >= Math.max(1, s.returns.minBalance); const eligible = s.returns.enabled && qualifies;
  // What the admin's rate pays on the chosen base, shown to the user even before the program is switched on.
  const perDay = isPlan ? live.reduce((a, p) => a + p.perDay, 0) : (qualifies ? Math.floor((base * dp) / 100) : 0);
  const perMonth = isPlan ? perDay * planDays(s.returns) : (qualifies ? (s.returns.inputMode === 'monthly' ? Math.floor((base * Number(s.returns.monthlyPercent || 0)) / 100) : perDay * daysIn(new Date())) : 0);
  const start = new Date(); start.setHours(0, 0, 0, 0);
  const [refAll, refToday] = await Promise.all([WalletTransaction.aggregate([{ $match: { user: req.user._id, type: 'referral' } }, { $group: { _id: null, v: { $sum: '$amount' } } }]),
    WalletTransaction.aggregate([{ $match: { user: req.user._id, type: 'referral', createdAt: { $gte: start } } }, { $group: { _id: null, v: { $sum: '$amount' } } }])]);
  const pr = s.principalReturn; const expectedMonth = pr.enabled && w.principal >= Math.max(1, pr.minPrincipal) ? Math.floor((w.principal * Number(pr.percent)) / 100) : 0;
  res.json({ wallet: w, lock: { ...lock, withdrawable }, expectedMonthEnd: expectedMonth,
    settings: { returnsEnabled: s.returns.enabled, inputMode: s.returns.inputMode, daysBasis: s.returns.daysBasis, base: s.returns.base, principalReturn: s.principalReturn, nextMonthEnd: monthEnd, monthlyPercent: s.returns.monthlyPercent, dailyPercent: dp, minWithdrawal: s.wallet.minWithdrawal, tds: s.wallet.tds, service: s.wallet.service, principalLock: s.wallet.principalLock },
    earning: { baseKey, baseAmount: base, perDay, perMonth, qualifies, plans, planDays: planDays(s.returns), minBalance: s.returns.minBalance, totalEarned: w.totalReturns || 0 },
    referralIncome: { today: refToday[0]?.v || 0, total: refAll[0]?.v || 0, display: s.referral.earning?.display === 'overall' ? 'overall' : 'daily' },
    todayReturn: today ? today.amount : eligible ? perDay : 0, todayCredited: !!today, recent });
}));
r.get('/wallet/transactions', asyncH(async (req, res) => {
  const { p, l, skip } = page(req.query); const q = { user: req.user._id }; if (req.query.type) q.type = req.query.type;
  const [items, total] = await Promise.all([WalletTransaction.find(q).sort({ createdAt: -1 }).skip(skip).limit(l), WalletTransaction.countDocuments(q)]);
  res.json({ items, total, page: p, limit: l });
}));
r.get('/wallet/returns', asyncH(async (req, res) => { const { p, l, skip } = page(req.query);
  const [items, total] = await Promise.all([DailyReturn.find({ user: req.user._id }).sort({ date: -1 }).skip(skip).limit(l), DailyReturn.countDocuments({ user: req.user._id })]);
  res.json({ items, total, page: p, limit: l }); }));

const amt = z.coerce.number().int().min(1); // paise
// Where to pay: the active bank / UPI accounts the admin has added. Shown on the deposit form.
const publicPay = (a) => ({ _id: a._id, type: a.type, label: a.label, holderName: a.holderName, bankName: a.bankName, accountNumber: a.accountNumber, ifsc: a.ifsc, branch: a.branch,
  accountType: a.accountType, upiId: a.upiId, qrImage: a.qrImage, note: a.note });
r.get('/payment-accounts', asyncH(async (req, res) => res.json((await PaymentAccount.find({ active: true }).sort({ order: 1, createdAt: 1 })).map(publicPay))));
const payName = (a) => (a.type === 'upi' ? `UPI · ${a.upiId}` : `${a.bankName} · •••• ${String(a.accountNumber).slice(-4)}`);
r.post('/wallet/deposits', upload.single('proof'), asyncH(async (req, res) => {
  const body = z.object({ amount: amt, method: z.string().min(2).max(40), txnRef: z.string().min(4).max(60), paymentAccountId: z.string().min(8), target: z.enum(['principal', 'earned']).default('principal') }).parse(req.body);
  const s = await getSettings();
  if (body.amount < s.wallet.minDeposit) throw new HttpError(400, `Minimum deposit is ${inr(s.wallet.minDeposit)}`);
  const key = idem(req);
  if (key) { const ex = await Deposit.findOne({ user: req.user._id, idemKey: key }); if (ex) return res.json(ex); }
  const acc = await PaymentAccount.findOne({ _id: body.paymentAccountId, active: true });
  if (!acc) throw new HttpError(400, 'That payment account is not available. Please pick one from the list.');
  const { paymentAccountId, ...rest } = body;
  const d = await Deposit.create({ ...rest, method: acc.type === 'upi' ? 'UPI' : rest.method, paymentAccount: acc._id, paidTo: payName(acc), user: req.user._id, proof: req.file ? '/uploads/' + req.file.filename : undefined, idemKey: key });
  await notifyAdmin('Deposit request', `${req.user.name} requested ${inr(body.amount)} (to ${body.target} wallet) · paid to ${payName(acc)}`, '/admin/deposits');
  res.status(201).json(d);
}));
const paged = (Model, filter, sort, pop) => asyncH(async (req, res) => { const { p, l, skip } = page(req.query); const f = typeof filter === 'function' ? filter(req) : filter;
  let q = Model.find(f).sort(sort).skip(skip).limit(l); if (pop) q = q.populate(...pop);
  const [items, total] = await Promise.all([q, Model.countDocuments(f)]); res.json({ items, total, page: p, limit: l }); });
r.get('/wallet/deposits', paged(Deposit, (req) => ({ user: req.user._id }), { createdAt: -1 }));

r.post('/wallet/withdrawals', validate(z.object({ amount: amt, bankId: z.string(), notes: z.string().max(300).optional() })), asyncH(async (req, res) => {
  const { amount, bankId, notes } = req.body; const key = idem(req);
  if (key) { const ex = await Withdrawal.findOne({ user: req.user._id, idemKey: key }); if (ex) return res.json(ex); }
  const s = await getSettings();
  if (amount < s.wallet.minWithdrawal) throw new HttpError(400, `Minimum withdrawal is ${inr(s.wallet.minWithdrawal)}`);
  const bank = await BankAccount.findOne({ _id: bankId, user: req.user._id, status: 'verified' });
  if (!bank) throw new HttpError(400, 'Choose a verified bank account');
  const f = calcFees(s.wallet, amount);
  if (f.net < 1) throw new HttpError(400, 'Amount is too small after charges');
  const wd = await withTx(async (ses) => {
    const w = await Wallet.findOne({ user: req.user._id }).session(ses);
    const lock = lockInfo(s.wallet.principalLock, w);
    const withdrawable = Math.max(0, lock.locked ? w.earned : w.balance);
    if (amount > withdrawable) throw new HttpError(400, lock.locked
      ? `Your Franchise wallet is locked${lock.unlockAt ? ' until ' + fmtDate(lock.unlockAt) : ''}. Only your Easy rent wallet can be withdrawn now: ${inr(w.earned)} available.`
      : 'Insufficient balance');
    const e = Math.min(w.earned, amount); const p = amount - e; // earned income is used first
    const [doc] = await Withdrawal.create([{ user: req.user._id, bank: bank._id, amount, fee: f.fee, net: f.net, notes, idemKey: key,
      tds: f.tds, tdsLabel: s.wallet.tds.label, tdsPercent: s.wallet.tds.enabled ? s.wallet.tds.percent : 0,
      serviceCharge: f.service, serviceLabel: s.wallet.service.label, servicePercent: s.wallet.service.enabled ? s.wallet.service.percent : 0, fromEarned: e, fromPrincipal: p }], { session: ses });
    await debit(ses, { userId: req.user._id, amount, split: { principal: p, earned: e }, type: 'withdrawal', note: 'Withdrawal requested (funds held)', relatedId: String(doc._id) });
    return doc;
  });
  await notifyAdmin('Withdrawal request', `${req.user.name} requested ${inr(amount)} (net ${inr(f.net)})`, '/admin/withdrawals');
  res.status(201).json(wd);
}));
r.get('/wallet/withdrawals', paged(Withdrawal, (req) => ({ user: req.user._id }), { createdAt: -1 }, ['bank', 'bankName last4']));

async function findRecipient(req, by, value) {
  const v = String(value || '').trim();
  if (!v) throw new HttpError(400, by === 'mobile' ? 'Enter the mobile number' : 'Enter the user ID');
  const q = by === 'mobile' ? { mobile: v.replace(/\D/g, '').slice(-10) } : by === 'walletId' ? { walletId: v.toUpperCase() } : { userId: v.toUpperCase() };
  const found = await User.find({ ...q, status: 'active', role: 'user' }).limit(2);
  if (found.length > 1) throw new HttpError(409, 'More than one account uses this mobile number. Please use the User ID.');
  const u = found[0];
  if (!u || String(u._id) === String(req.user._id)) throw new HttpError(404, 'No user found');
  return u;
}
// A vendor ID (KLV1001) can be used where a user ID is asked, so a customer can pay a vendor from the normal Transfer funds form.
const VENDOR_ID = /^KLV\d{3,}$/i;
const PARTNER_ID = /^KLP\d{3,}$/i; // a partner ID (KLP1001) works the same way and pays the partner wallet
const findPartner = async (value) => { const p = await Partner.findOne({ partnerId: String(value).trim().toUpperCase(), status: 'active' }); if (!p) throw new HttpError(404, 'No partner found'); return p; };
const findVendor = async (value) => { const v = await Vendor.findOne({ vendorId: String(value).trim().toUpperCase(), status: 'active' }); if (!v) throw new HttpError(404, 'No vendor found'); return v; };
r.get('/wallet/lookup', asyncH(async (req, res) => {
  if (req.query.by !== 'mobile' && PARTNER_ID.test(String(req.query.value || '').trim())) { const p = await findPartner(req.query.value); return res.json({ name: p.businessName || p.name, userId: p.partnerId, mobile: '', vendor: true, kind: 'partner' }); }
  if (req.query.by !== 'mobile' && VENDOR_ID.test(String(req.query.value || '').trim())) { const v = await findVendor(req.query.value); return res.json({ name: v.companyName, userId: v.vendorId, mobile: '', vendor: true, kind: 'vendor' }); }
  const u = await findRecipient(req, req.query.by === 'mobile' ? 'mobile' : 'userId', req.query.value);
  res.json({ name: u.name, userId: u.userId, mobile: u.mobile ? `******${String(u.mobile).slice(-4)}` : '' });
}));
// Transfers: only EARNED income can be sent. It goes straight to the other user, with no admin approval.
// Debit and credit happen in one database transaction. Without a replica set (no transactions) the debit is refunded if the credit fails.
r.post('/wallet/transfers', validate(z.object({ by: z.enum(['userId', 'mobile', 'walletId']).default('userId'), value: z.string().optional(), walletId: z.string().optional(), source: z.enum(['principal', 'earned']).default('earned'), amount: amt, note: z.string().max(200).optional() })), asyncH(async (req, res) => {
  const { amount, note, source } = req.body; const by = req.body.by; const value = req.body.value || req.body.walletId; const key = idem(req);
  if (source !== 'earned') throw new HttpError(400, 'The Franchise wallet cannot be transferred. Only your Easy rent wallet can be transferred.');
  if (by !== 'mobile' && PARTNER_ID.test(String(value || '').trim())) {
    const p = await findPartner(value); const reference = ids.txn('PPY'); const label = p.businessName || p.name;
    await payPartner(req.user, p, amount, `To partner ${p.partnerId} ${label}`, `Payment from ${req.user.name} (${req.user.userId})${note ? ' - ' + note : ''}`, reference);
    return res.status(201).json({ reference, amount, note, status: 'completed', createdAt: new Date(), recipientName: label, toUserId: p.partnerId, vendor: true, kind: 'partner' });
  }
  if (by !== 'mobile' && VENDOR_ID.test(String(value || '').trim())) {
    // ---- payment to a vendor: earned income leaves the user's wallet, the vendor wallet is credited at once ----
    const v = await findVendor(value); const reference = ids.txn('VPY');
    await withTx((s) => debit(s, { userId: req.user._id, amount, policy: 'earned', type: 'transfer_out', note: `To vendor ${v.vendorId} ${v.companyName}`, relatedId: reference }));
    try { await vcredit(v._id, amount, 'credit', `Payment from ${req.user.name} (${req.user.userId})${note ? ' - ' + note : ''}`, 'user'); }
    catch (e) { await credit(null, { userId: req.user._id, amount, bucket: 'earned', type: 'transfer_refund', note: 'Vendor payment failed, refunded', relatedId: reference }).catch(() => {}); throw e; }
    await Wallet.updateOne({ user: req.user._id }, { $inc: { totalTransfers: amount } }).catch(() => {});
    await notifyVendor(v._id, 'Payment received', `${inr(amount)} from ${req.user.name} (${req.user.userId}) is in your wallet${note ? ' - ' + note : ''}`, '/vendor-portal/wallet');
    return res.status(201).json({ reference, amount, note, status: 'completed', createdAt: new Date(), recipientName: v.companyName, toUserId: v.vendorId, vendor: true, kind: 'vendor' });
  }
  if (key) { const ex = await Transfer.findOne({ from: req.user._id, idemKey: key }); if (ex) return res.json(ex); }
  const to = await findRecipient(req, by, value);
  const t = await withTx(async (s) => {
    const reference = ids.txn('TRF');
    const [tr] = await Transfer.create([{ reference, from: req.user._id, to: to._id, fromWalletId: req.user.walletId, toWalletId: to.walletId, amount, source: 'earned', note, status: 'completed', idemKey: key }], { session: s });
    await debit(s, { userId: req.user._id, amount, policy: 'earned', type: 'transfer_out', note: `To ${to.userId} (Easy rent wallet)`, relatedId: reference });
    try {
      await credit(s, { userId: to._id, amount, bucket: 'earned', type: 'transfer_in', note: `From ${req.user.userId} (Easy rent wallet)`, relatedId: reference });
    } catch (e) {
      if (!s) { // no transaction to roll back: give the sender's money back by hand
        await credit(null, { userId: req.user._id, amount, bucket: 'earned', type: 'transfer_refund', note: 'Transfer failed, refunded', relatedId: reference }).catch(() => {});
        await Transfer.updateOne({ _id: tr._id }, { status: 'rejected', remarks: 'Failed, refunded' }).catch(() => {});
      }
      throw e;
    }
    await Wallet.updateOne({ user: req.user._id }, { $inc: { totalTransfers: amount } }, { session: s });
    await notify(s, to._id, 'Funds received', `${inr(amount)} from ${req.user.name} (${req.user.userId})`, '/wallet');
    return tr;
  });
  res.status(201).json({ ...t.toObject(), recipientName: to.name, toUserId: to.userId, fromWalletId: undefined, toWalletId: undefined });
}));
r.get('/wallet/transfers', asyncH(async (req, res) => { const { p, l, skip } = page(req.query); const f = { $or: [{ from: req.user._id }, { to: req.user._id, status: 'completed' }] }; // older transfers that were still pending are not shown to the recipient
  const [rows, total] = await Promise.all([Transfer.find(f).populate('from to', 'name userId').sort({ createdAt: -1 }).skip(skip).limit(l), Transfer.countDocuments(f)]);
  res.json({ items: rows.map((t) => ({ ...t.toObject(), fromWalletId: undefined, toWalletId: undefined, direction: String(t.from._id) === String(req.user._id) ? 'sent' : 'received' })), total, page: p, limit: l }); }));
r.get('/wallet/monthly-returns', paged(MonthlyReturn, (req) => ({ user: req.user._id }), { month: -1 }));

// ---------------- bank accounts ----------------
const bankSchema = z.object({ holderName: z.string().min(2).max(80), bankName: z.string().min(2).max(80), accountNumber: z.string().regex(/^\d{9,18}$/, 'Account number must be 9 to 18 digits'),
  ifsc: z.string().regex(/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, 'Invalid IFSC (example: HDFC0001234)'), type: z.enum(['savings', 'current']).default('savings'), isDefault: z.union([z.boolean(), z.enum(['true', 'false']).transform((v) => v === 'true')]).optional() });
const maskBank = (b) => ({ _id: b._id, holderName: b.holderName, bankName: b.bankName, masked: '•••• ' + b.last4, ifsc: b.ifsc, type: b.type, isDefault: !!b.isDefault, status: b.status, remarks: b.remarks, passbook: b.passbook || '' });
r.get('/banks', asyncH(async (req, res) => res.json((await BankAccount.find({ user: req.user._id }).sort({ createdAt: -1 })).map(maskBank))));
r.post('/banks', upload.single('passbook'), validate(bankSchema), asyncH(async (req, res) => {
  const b = req.body; const count = await BankAccount.countDocuments({ user: req.user._id });
  if (count >= 5) throw new HttpError(400, 'Maximum 5 bank accounts');
  const isDefault = !!b.isDefault || count === 0; if (isDefault) await BankAccount.updateMany({ user: req.user._id }, { isDefault: false });
  const acc = await BankAccount.create({ user: req.user._id, holderName: b.holderName.trim(), bankName: b.bankName.trim(), accountEnc: enc(b.accountNumber), last4: b.accountNumber.slice(-4),
    ifsc: b.ifsc.toUpperCase(), type: b.type, isDefault, passbook: req.file ? '/uploads/' + req.file.filename : undefined });
  await notifyAdmin('Bank account to verify', `${req.user.name} — ${b.bankName}`, '/admin/banks');
  res.status(201).json(maskBank(acc));
}));
// add or replace the passbook of an account that is already saved
r.post('/banks/:id/passbook', upload.single('passbook'), asyncH(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose the passbook photo or PDF');
  const b = await BankAccount.findOne({ _id: req.params.id, user: req.user._id }); if (!b) throw new HttpError(404, 'Bank account not found');
  b.passbook = '/uploads/' + req.file.filename; await b.save();
  await notifyAdmin('Bank passbook added', `${req.user.name} — ${b.bankName}`, '/admin/banks'); res.json(maskBank(b));
}));
r.patch('/banks/:id/default', asyncH(async (req, res) => {
  const b = await BankAccount.findOne({ _id: req.params.id, user: req.user._id }); if (!b) throw new HttpError(404, 'Bank account not found');
  await BankAccount.updateMany({ user: req.user._id }, { isDefault: false }); b.isDefault = true; await b.save(); res.json({ ok: true });
}));
r.delete('/banks/:id', asyncH(async (req, res) => {
  const open = await Withdrawal.countDocuments({ bank: req.params.id, user: req.user._id, status: { $in: ['pending', 'approved', 'processing'] } });
  if (open) throw new HttpError(400, 'This account has a withdrawal in progress');
  await BankAccount.deleteOne({ _id: req.params.id, user: req.user._id }); res.json({ ok: true });
}));

// ---------------- referrals ----------------
r.get('/referrals', asyncH(async (req, res) => {
  const [refs, comms, s, parent] = await Promise.all([Referral.find({ referrer: req.user._id }).populate('referred', 'name userId mobile createdAt').sort({ createdAt: -1 }),
    ReferralCommission.find({ referrer: req.user._id }), getSettings(), req.user.referredBy ? User.findById(req.user.referredBy).select('name userId') : null]);
  const sum = (st) => comms.filter((c) => st.includes(c.status)).reduce((a, c) => a + c.amount, 0);
  const by = (k) => comms.filter((c) => (c.kind || 'booking') === k && c.status === 'approved').reduce((a, c) => a + c.amount, 0);
  const kids = refs.filter((x) => x.referred);
  // second level: the people each of my direct referrals brought in
  const grand = await Referral.find({ referrer: { $in: kids.map((k) => k.referred._id) } }).populate('referred', 'name userId mobile');
  res.json({ code: req.user.referralCode, program: s.referral, parent: parent ? { name: parent.name, userId: parent.userId } : null,
    breakdown: { booking: by('booking'), deposit: by('deposit'), earning: by('earning') }, total: refs.length, earned: sum(['approved']), eligible: sum(['pending']),
    list: kids.map((x) => { const c = comms.filter((c2) => String(c2.referred) === String(x.referred._id));
      const children = grand.filter((g) => String(g.referrer) === String(x.referred._id) && g.referred).map((g) => ({ name: g.referred.name, userId: g.referred.userId, mobile: g.referred.mobile || '' }));
      return { name: x.referred.name, userId: x.referred.userId, mobile: x.referred.mobile || '', joined: x.referred.createdAt, status: c.length ? 'active' : 'registered', children,
        commission: c.filter((k) => k.status === 'approved').reduce((a, b) => a + b.amount, 0), pendingCommission: c.filter((k) => k.status === 'pending').reduce((a, b) => a + b.amount, 0), commissionStatus: c[0]?.status || '—' }; }) });
}));


// ---------------- nominee ----------------
const nomineeSchema = z.object({ name: z.string().trim().min(2).max(80), relation: z.string().trim().min(2).max(40), mobile: z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile').optional().or(z.literal('')),
  dob: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a valid date').optional().or(z.literal('')), address: z.string().trim().max(300).optional() });
r.put('/nominee', validate(nomineeSchema), asyncH(async (req, res) => { req.user.nominee = req.body; await req.user.save(); res.json(req.user.nominee); }));
r.delete('/nominee', asyncH(async (req, res) => { req.user.nominee = undefined; await req.user.save(); res.json({ ok: true }); }));

// ---------------- notifications / profile ----------------
r.get('/notifications', asyncH(async (req, res) => res.json(await Notification.find({ user: req.user._id }).sort({ createdAt: -1 }).limit(50))));
r.get('/notifications/unread', asyncH(async (req, res) => { const f = { user: req.user._id, read: false }; const [count, latest] = await Promise.all([Notification.countDocuments(f), Notification.findOne(f).sort({ createdAt: -1 }).select('title body link')]); res.json({ count, latest }); }));
r.post('/notifications/read-all', asyncH(async (req, res) => { await Notification.updateMany({ user: req.user._id, read: false }, { read: true }); res.json({ ok: true }); }));
r.post('/profile/avatar', upload.single('avatar'), asyncH(async (req, res) => {
  if (!req.file || !req.file.mimetype.startsWith('image/')) throw new HttpError(400, 'Please choose an image file');
  req.user.avatar = '/uploads/' + req.file.filename; await req.user.save(); res.json({ avatar: req.user.avatar });
}));
module.exports = r;
