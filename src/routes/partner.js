const r = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const fs = require('fs'); const pathMod = require('path');
const { Partner, PartnerBusiness, PartnerProduct, PartnerOrder, PartnerTxn, PartnerWithdrawal, UploadedFile, Booking, Notification } = require('../models');
const { HttpError, asyncH, enc, inr } = require('../utils/helpers');
const { newPartnerId, newBusinessId, newProductId, CATEGORIES } = require('../utils/partners');
const { pcredit, pdebit } = require('../utils/partnerWallet');
const { cancelOrder, refundBooking } = require('../utils/partnerPay');
const { signPartner, partnerAuth, validate, uploadImage, upload } = require('../middleware');
const { notifyAdmin, getSettings } = require('../utils/ledger');
const { resolveMapLink } = require('../utils/maplink');
const { mountNotices } = require('../utils/notify');

const mobile = z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile');
const pw = z.string().min(8).regex(/[A-Za-z]/, 'needs a letter').regex(/\d/, 'needs a number');
const pin = z.string().trim().regex(/^[1-9]\d{5}$/, 'Enter a valid 6-digit pincode').or(z.literal('')).optional().default('');
const MAX_BUSINESSES = 50;

const own = (p) => ({ id: p._id, partnerId: p.partnerId, name: p.name, businessName: p.businessName || '', mobile: p.mobile, email: p.email || '', address: p.address || '', city: p.city || '', pincode: p.pincode || '', status: p.status });
const biz = (b) => ({ id: b._id, businessId: b.businessId, name: b.name, kind: b.kind, category: b.category, description: b.description || '', offerings: b.offerings || [], address: b.address || '', city: b.city || '', pincode: b.pincode || '',
  contactMobile: b.contactMobile || '', whatsapp: b.whatsapp || '', email: b.email || '', website: b.website || '', hours: b.hours || '', priceInfo: b.priceInfo || '', establishedYear: b.establishedYear || null, teamSize: b.teamSize || null,
  location: b.location?.lat != null ? { lat: b.location.lat, lng: b.location.lng } : null, images: b.images || [], status: b.status, hidden: !!b.hidden, hiddenReason: b.hiddenReason || '', createdAt: b.createdAt });

r.get('/categories', (req, res) => res.json(CATEGORIES));

// ---- public: register (waits for the admin) and sign in (only once approved) ----
r.post('/register', validate(z.object({ name: z.string().trim().min(2).max(80), businessName: z.string().trim().max(100).optional().default(''), mobile,
  email: z.string().trim().email().max(120).or(z.literal('')).optional().default(''), address: z.string().trim().min(5).max(300), city: z.string().trim().max(80).optional().default(''), pincode: pin, password: pw })), asyncH(async (req, res) => {
  const b = req.body;
  if (await Partner.exists({ mobile: b.mobile })) throw new HttpError(409, 'A partner with this mobile number is already registered. Please sign in.');
  const p = await Partner.create({ partnerId: await newPartnerId(), name: b.name, businessName: b.businessName, mobile: b.mobile, email: b.email, address: b.address, city: b.city, pincode: b.pincode, passwordHash: await bcrypt.hash(b.password, 12), status: 'pending' });
  await notifyAdmin('New partner registered', `${p.businessName || p.name} (${p.name}, ${p.mobile}) is waiting for approval`, '/admin/partners').catch(() => {});
  res.status(201).json({ message: 'Registered. You can sign in after the admin approves your account.', partnerId: p.partnerId });
}));
r.post('/login', validate(z.object({ mobile, password: z.string().min(1) })), asyncH(async (req, res) => {
  const p = await Partner.findOne({ mobile: req.body.mobile }).select('+passwordHash');
  if (!p || !(await bcrypt.compare(req.body.password, p.passwordHash))) throw new HttpError(401, 'Wrong mobile number or password');
  if (p.status === 'blocked') throw new HttpError(403, 'This partner account is blocked. Please contact support.');
  if (p.status === 'pending') throw new HttpError(403, 'Your registration is waiting for admin approval. Please try again later.');
  res.json({ token: signPartner(p), partner: own(p) });
}));

// ---- partner only ----
r.use(partnerAuth);
r.get('/me', asyncH(async (req, res) => res.json(own(req.partner))));
r.put('/me', validate(z.object({ name: z.string().trim().min(2).max(80), businessName: z.string().trim().max(100).optional().default(''), email: z.string().trim().email().max(120).or(z.literal('')).optional().default(''),
  address: z.string().trim().min(5).max(300), city: z.string().trim().max(80).optional().default(''), pincode: pin })), asyncH(async (req, res) => {
  Object.assign(req.partner, req.body); await req.partner.save(); res.json(own(req.partner));
}));
r.post('/password', validate(z.object({ current: z.string().min(1), password: pw })), asyncH(async (req, res) => {
  const p = await Partner.findById(req.partner._id).select('+passwordHash');
  if (!(await bcrypt.compare(req.body.current, p.passwordHash))) throw new HttpError(400, 'Your current password is wrong');
  p.passwordHash = await bcrypt.hash(req.body.password, 12); await p.save(); res.json({ ok: true });
}));

r.post('/resolve-map-link', validate(z.object({ url: z.string().trim().url().max(500) })), asyncH(async (req, res) => res.json({ location: await resolveMapLink(req.body.url) })));

// Totals shown at the top of the partner dashboard (the admin sees the same numbers per partner).
r.get('/summary', asyncH(async (req, res) => res.json(await summaryOf(req.partner._id))));
async function summaryOf(partnerId) {
  const [list, bk, ord, prods, pr] = await Promise.all([PartnerBusiness.find({ partner: partnerId }), bookingTotals(partnerId), orderTotals(partnerId), PartnerProduct.countDocuments({ partner: partnerId }), Partner.findById(partnerId).select('balance totalReceived totalWithdrawn')]);
  const byCategory = {}; list.forEach((b) => { byCategory[b.category] = (byCategory[b.category] || 0) + 1; });
  return { total: list.length, active: list.filter((b) => b.status === 'active' && !b.hidden).length, inactive: list.filter((b) => b.status === 'inactive').length, hidden: list.filter((b) => b.hidden).length,
    enterprises: list.filter((b) => b.kind === 'enterprise').length, services: list.filter((b) => b.kind === 'service').length, photos: list.reduce((n, b) => n + (b.images || []).length, 0),
    categories: Object.entries(byCategory).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count), bookings: bk, orders: ord, products: prods,
    wallet: { balance: pr?.balance || 0, totalReceived: pr?.totalReceived || 0, totalWithdrawn: pr?.totalWithdrawn || 0 } };
}
async function orderTotals(partnerId) {
  const rows = await PartnerOrder.aggregate([{ $match: { partner: partnerId } }, { $group: { _id: '$status', n: { $sum: 1 }, amount: { $sum: '$total' } } }]);
  const by = Object.fromEntries(rows.map((x) => [x._id, x])); const n = (k) => by[k]?.n || 0;
  // `value` = money from orders that are not cancelled (paid into the wallet)
  return { total: rows.reduce((a, x) => a + x.n, 0), new: n('new'), accepted: n('accepted'), ready: n('ready'), delivered: n('delivered'), cancelled: n('cancelled'), value: rows.filter((x) => x._id !== 'cancelled').reduce((a, x) => a + x.amount, 0) };
}
// Bookings customers made for this partner's businesses. `value` is the total of the amounts the partner entered on completed jobs (paise).
async function bookingTotals(partnerId) {
  const rows = await Booking.aggregate([{ $match: { partner: partnerId } }, { $group: { _id: '$status', n: { $sum: 1 }, amount: { $sum: '$amount' } } }]);
  const by = Object.fromEntries(rows.map((x) => [x._id, x]));
  const n = (k) => by[k]?.n || 0;
  return { total: rows.reduce((a, x) => a + x.n, 0), pending: n('pending'), confirmed: n('confirmed'), inProgress: n('in_progress'), completed: n('completed'), cancelled: n('cancelled'), value: by.completed?.amount || 0 };
}

const text = (n) => z.string().trim().max(n).optional().default('');
const year = z.union([z.coerce.number().int().min(1800).max(new Date().getFullYear()), z.literal(''), z.null()]).optional().transform((v) => (v === '' || v == null ? undefined : v));
const team = z.union([z.coerce.number().int().min(1).max(100000), z.literal(''), z.null()]).optional().transform((v) => (v === '' || v == null ? undefined : v));
const bizSchema = z.object({
  name: z.string().trim().min(2).max(120), kind: z.enum(['enterprise', 'service']).default('service'), category: z.string().trim().min(2).max(60), description: text(1000),
  offerings: z.array(z.string().trim().min(1).max(60)).max(30).optional().default([]), address: z.string().trim().min(5).max(300), city: text(80), pincode: pin,
  contactMobile: mobile, whatsapp: mobile.or(z.literal('')).optional().default(''), email: z.string().trim().email().max(120).or(z.literal('')).optional().default(''),
  website: z.string().trim().max(200).optional().default('').refine((v) => !v || /^https?:\/\//i.test(v), 'Website must start with http:// or https://'),
  hours: text(120), priceInfo: text(120), establishedYear: year, teamSize: team, status: z.enum(['active', 'inactive']).default('active'),
  location: z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }).nullable().optional(),
});
const mine = async (req) => { const b = await PartnerBusiness.findOne({ _id: req.params.id, partner: req.partner._id }); if (!b) throw new HttpError(404, 'Business not found'); return b; };

r.get('/businesses', asyncH(async (req, res) => res.json((await PartnerBusiness.find({ partner: req.partner._id }).sort({ createdAt: -1 })).map(biz))));
r.post('/businesses', validate(bizSchema), asyncH(async (req, res) => {
  if ((await PartnerBusiness.countDocuments({ partner: req.partner._id })) >= MAX_BUSINESSES) throw new HttpError(400, `You can list up to ${MAX_BUSINESSES} businesses`);
  const { location, ...rest } = req.body;
  const b = await PartnerBusiness.create({ ...rest, location: location ? { lat: location.lat, lng: location.lng } : undefined, partner: req.partner._id, businessId: await newBusinessId() });
  notifyAdmin('Partner added a business', `${req.partner.businessName || req.partner.name} added "${b.name}" (${b.category})`, '/admin/partners').catch(() => {});
  res.status(201).json(biz(b));
}));
r.put('/businesses/:id', validate(bizSchema), asyncH(async (req, res) => {
  const b = await mine(req); const { location, ...rest } = req.body; Object.assign(b, rest);
  if (location !== undefined) b.location = location ? { lat: location.lat, lng: location.lng } : undefined; // omitted = keep the saved pin; null = remove it
  await b.save(); res.json(biz(b));
}));
r.delete('/businesses/:id', asyncH(async (req, res) => {
  const b = await mine(req); await b.deleteOne();
  (b.images || []).forEach((p) => dropFile(p)); res.json({ ok: true });
}));
const dropFile = (p) => { const n = pathMod.basename(p); UploadedFile.deleteOne({ name: n }).catch(() => {}); fs.unlink(pathMod.join(process.env.UPLOAD_DIR || pathMod.join(__dirname, '../../uploads'), n), () => {}); };
// Photos: up to 6 per business, saved at once (separate from the details form).
r.post('/businesses/:id/images', uploadImage.array('images', 6), asyncH(async (req, res) => {
  const files = req.files || []; const discard = () => files.forEach((f) => { fs.unlink(f.path, () => {}); UploadedFile.deleteOne({ name: f.filename }).catch(() => {}); });
  let b; try { b = await mine(req); } catch (e) { discard(); throw e; }
  if (!files.length) throw new HttpError(400, 'Choose at least one image');
  if ((b.images || []).length + files.length > 6) { discard(); throw new HttpError(400, 'You can keep up to 6 photos per business. Remove one first.'); }
  b.images = [...(b.images || []), ...files.map((f) => '/uploads/' + f.filename)]; await b.save(); res.json(biz(b));
}));
r.post('/businesses/:id/images/remove', validate(z.object({ path: z.string().min(1) })), asyncH(async (req, res) => {
  const b = await mine(req); if (!(b.images || []).includes(req.body.path)) throw new HttpError(404, 'Photo not found');
  b.images = b.images.filter((x) => x !== req.body.path); await b.save(); dropFile(req.body.path); res.json(biz(b));
}));


// ---------------- products (the Sales button) ----------------
const money = z.coerce.number().int().min(0).max(100000000);
const prodSchema = z.object({ name: z.string().trim().min(2).max(120), description: z.string().trim().max(800).optional().default(''), category: z.string().trim().max(60).optional().default(''), unit: z.string().trim().max(30).optional().default(''),
  price: z.coerce.number().int().min(1).max(100000000), mrp: money.optional().default(0), trackStock: z.boolean().optional().default(false), stock: z.coerce.number().int().min(0).max(1000000).optional().default(0),
  business: z.string().trim().max(40).optional().default(''), status: z.enum(['active', 'inactive']).default('active') });
const prodOut = (p) => ({ id: p._id, productId: p.productId, name: p.name, description: p.description || '', category: p.category || '', unit: p.unit || '', price: p.price, mrp: p.mrp || 0, trackStock: !!p.trackStock, stock: p.stock || 0, business: p.business || null, images: p.images || [], status: p.status, createdAt: p.createdAt });
const myProd = async (req) => { const p = await PartnerProduct.findOne({ _id: req.params.id, partner: req.partner._id }); if (!p) throw new HttpError(404, 'Product not found'); return p; };
const bizRef = async (req, id) => { if (!id) return null; const b = await PartnerBusiness.findOne({ _id: id, partner: req.partner._id }); if (!b) throw new HttpError(400, 'Choose one of your own businesses'); return b._id; };
r.get('/products', asyncH(async (req, res) => res.json((await PartnerProduct.find({ partner: req.partner._id }).sort({ createdAt: -1 })).map(prodOut))));
r.post('/products', validate(prodSchema), asyncH(async (req, res) => {
  if ((await PartnerProduct.countDocuments({ partner: req.partner._id })) >= 300) throw new HttpError(400, 'You can list up to 300 products');
  if (req.body.mrp && req.body.mrp < req.body.price) throw new HttpError(400, 'MRP cannot be less than the selling price');
  const p = await PartnerProduct.create({ ...req.body, business: await bizRef(req, req.body.business), partner: req.partner._id, productId: await newProductId() }); res.status(201).json(prodOut(p));
}));
r.put('/products/:id', validate(prodSchema), asyncH(async (req, res) => {
  const p = await myProd(req); if (req.body.mrp && req.body.mrp < req.body.price) throw new HttpError(400, 'MRP cannot be less than the selling price');
  Object.assign(p, req.body, { business: await bizRef(req, req.body.business) }); await p.save(); res.json(prodOut(p));
}));
r.delete('/products/:id', asyncH(async (req, res) => { const p = await myProd(req); await p.deleteOne(); (p.images || []).forEach((i) => dropFile(i)); res.json({ ok: true }); }));
r.post('/products/:id/images', uploadImage.array('images', 4), asyncH(async (req, res) => {
  const files = req.files || []; const discard = () => files.forEach((f) => { fs.unlink(f.path, () => {}); UploadedFile.deleteOne({ name: f.filename }).catch(() => {}); });
  let p; try { p = await myProd(req); } catch (e) { discard(); throw e; }
  if (!files.length) throw new HttpError(400, 'Choose at least one image');
  if ((p.images || []).length + files.length > 4) { discard(); throw new HttpError(400, 'You can keep up to 4 photos per product. Remove one first.'); }
  p.images = [...(p.images || []), ...files.map((f) => '/uploads/' + f.filename)]; await p.save(); res.json(prodOut(p));
}));
r.post('/products/:id/images/remove', validate(z.object({ path: z.string().min(1) })), asyncH(async (req, res) => {
  const p = await myProd(req); if (!(p.images || []).includes(req.body.path)) throw new HttpError(404, 'Photo not found');
  p.images = p.images.filter((x) => x !== req.body.path); await p.save(); dropFile(req.body.path); res.json(prodOut(p));
}));

// ---------------- orders (customers pay at checkout, the money is already in your wallet) ----------------
const ORDER_NEXT = { new: ['accepted', 'cancelled'], accepted: ['ready', 'delivered', 'cancelled'], ready: ['delivered', 'cancelled'], delivered: [], cancelled: [] };
const ordOut = (o) => ({ id: o._id, orderId: o.orderId, businessName: o.businessName, customerName: o.customerName, mobile: o.mobile, address: o.address, location: o.location?.lat != null ? { lat: o.location.lat, lng: o.location.lng } : null, note: o.note || '', items: o.items, total: o.total, status: o.status, remarks: o.remarks || '', timeline: o.timeline, createdAt: o.createdAt, next: ORDER_NEXT[o.status] || [] });
// Older orders were saved without the product photo: fill it in from the product so every line shows its picture.
const withPhotos = async (orders) => {
  const need = [...new Set(orders.flatMap((o) => o.items.filter((i) => !i.image && i.product).map((i) => String(i.product))))];
  const imgs = new Map(need.length ? (await PartnerProduct.find({ _id: { $in: need } }).select('images')).map((p) => [String(p._id), (p.images || [])[0]]) : []);
  return orders.map((o) => { const out = ordOut(o); out.items = o.items.map((i) => ({ name: i.name, unit: i.unit, price: i.price, qty: i.qty, product: i.product, image: i.image || imgs.get(String(i.product)) || '' })); return out; });
};
r.get('/orders', asyncH(async (req, res) => { const q = { partner: req.partner._id }; if (req.query.status) q.status = String(req.query.status); res.json(await withPhotos(await PartnerOrder.find(q).sort({ createdAt: -1 }).limit(200))); }));
r.patch('/orders/:id', validate(z.object({ status: z.enum(['accepted', 'ready', 'delivered', 'cancelled']), remarks: z.string().trim().max(500).optional() })), asyncH(async (req, res) => {
  const o = await PartnerOrder.findOne({ _id: req.params.id, partner: req.partner._id }); if (!o) throw new HttpError(404, 'Order not found');
  const { status, remarks } = req.body;
  if (!(ORDER_NEXT[o.status] || []).includes(status)) throw new HttpError(400, `A ${o.status} order cannot be changed to ${status}`);
  if (status === 'cancelled') { if (!remarks) throw new HttpError(400, 'Write the reason for cancelling. The customer is refunded in full.'); await cancelOrder(o, remarks, 'partner'); return res.json(ordOut(o)); }
  o.status = status; if (remarks) o.remarks = remarks; o.timeline.push({ status, note: remarks || '' }); await o.save();
  await Notification.create({ user: o.user, title: `Order ${o.orderId}: ${status}`, body: remarks || `${req.partner.businessName || req.partner.name} updated your order`, link: '/orders' }).catch(() => {});
  res.json(ordOut(o));
}));

// ---------------- wallet, bank details, withdrawals (admin approves, commission is kept on withdrawal) ----------------
const commissionOf = (p, s) => (p.commissionPercent == null ? Number(s.partner?.commissionPercent) || 0 : p.commissionPercent);
const bankOut = (b) => (b && b.last4 ? { holderName: b.holderName, bankName: b.bankName, masked: '•••• ' + b.last4, ifsc: b.ifsc, type: b.type, passbook: b.passbook || '' } : null);
r.get('/wallet', asyncH(async (req, res) => {
  const p = req.partner; const s = await getSettings();
  const [txns, wds, pend] = await Promise.all([PartnerTxn.find({ partner: p._id }).sort({ createdAt: -1 }).limit(60), PartnerWithdrawal.find({ partner: p._id }).sort({ createdAt: -1 }).limit(60),
    PartnerWithdrawal.aggregate([{ $match: { partner: p._id, status: 'pending' } }, { $group: { _id: null, t: { $sum: '$amount' } } }])]);
  res.json({ partnerId: p.partnerId, name: p.businessName || p.name, balance: p.balance || 0, totalReceived: p.totalReceived || 0, totalWithdrawn: p.totalWithdrawn || 0, pending: pend[0]?.t || 0,
    commissionPercent: commissionOf(p, s), minWithdrawal: s.partner?.minWithdrawal || 50000, bank: bankOut(p.bank),
    transactions: txns.map((t) => ({ _id: t._id, type: t.type, amount: t.amount, balanceAfter: t.balanceAfter, note: t.note, createdAt: t.createdAt })),
    withdrawals: wds.map((w) => ({ _id: w._id, amount: w.amount, commissionPercent: w.commissionPercent, commission: w.commission, net: w.net, status: w.status, remarks: w.remarks, bank: w.bank?.last4 ? w.bank.bankName + ' •••• ' + w.bank.last4 : '', createdAt: w.createdAt, processedAt: w.processedAt })) });
}));
const bankSchema = z.object({ holderName: z.string().trim().min(2).max(80), bankName: z.string().trim().min(2).max(80), accountNumber: z.string().regex(/^\d{9,18}$/, 'Account number must be 9 to 18 digits'),
  ifsc: z.string().regex(/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, 'Invalid IFSC (example: HDFC0001234)'), type: z.enum(['savings', 'current']).default('savings') });
r.put('/bank', upload.single('passbook'), validate(bankSchema), asyncH(async (req, res) => {
  const b = req.body; const p = req.partner;
  p.bank = { holderName: b.holderName, bankName: b.bankName, accountEnc: enc(b.accountNumber), last4: b.accountNumber.slice(-4), ifsc: b.ifsc.toUpperCase(), type: b.type, passbook: req.file ? '/uploads/' + req.file.filename : p.bank?.passbook };
  await p.save(); await notifyAdmin('Partner bank details updated', `${p.businessName || p.name} (${p.partnerId})`, '/admin/partners').catch(() => {}); res.json(bankOut(p.bank));
}));
r.post('/bank/passbook', upload.single('passbook'), asyncH(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose the passbook photo or PDF'); const p = req.partner; if (!p.bank?.last4) throw new HttpError(400, 'Save your bank details first');
  const passbook = '/uploads/' + req.file.filename; await Partner.updateOne({ _id: p._id }, { $set: { 'bank.passbook': passbook } }); res.json(bankOut({ ...p.bank.toObject(), passbook }));
}));
// The amount leaves the wallet at once (so it cannot be spent twice) and waits for the admin. A rejection puts it back.
r.post('/withdraw', validate(z.object({ amount: z.coerce.number().int().min(1) })), asyncH(async (req, res) => {
  const p = await Partner.findById(req.partner._id).select('+bank.accountEnc'); const s = await getSettings(); const amount = req.body.amount; const min = s.partner?.minWithdrawal || 50000;
  if (!p.bank?.last4 || !p.bank.accountEnc) throw new HttpError(400, 'Add your bank details first');
  if (amount < min) throw new HttpError(400, `Minimum withdrawal is ${inr(min)}`);
  if (amount > (p.balance || 0)) throw new HttpError(400, 'Insufficient wallet balance');
  const pct = commissionOf(p, s); const commission = Math.round((amount * pct) / 100); const net = amount - commission;
  await pdebit(p._id, amount, 'withdrawal', 'Withdrawal request', 'partner');
  let w;
  try { w = await PartnerWithdrawal.create({ partner: p._id, amount, commissionPercent: pct, commission, net, bank: { holderName: p.bank.holderName, bankName: p.bank.bankName, accountEnc: p.bank.accountEnc, last4: p.bank.last4, ifsc: p.bank.ifsc, type: p.bank.type, passbook: p.bank.passbook } }); }
  catch (e) { await pcredit(p._id, amount, 'refund', 'Withdrawal could not be saved, returned', 'system').catch(() => {}); throw e; }
  await notifyAdmin('Partner withdrawal request', `${p.businessName || p.name} (${p.partnerId}) — ${inr(amount)}`, '/admin/partner-withdrawals').catch(() => {});
  res.status(201).json({ _id: w._id, amount, commission, net, status: w.status });
}));

// ---- Bookings customers made for this partner's businesses. They come here, the way other bookings go to the admin team. ----
const STATUS_NEXT = { pending: ['confirmed', 'cancelled'], confirmed: ['in_progress', 'completed', 'cancelled'], in_progress: ['completed', 'cancelled'], completed: [], cancelled: [] };
const bkOut = (b) => ({ id: b._id, bookingId: b.bookingId, businessName: b.businessName || b.serviceName, customerName: b.customerName, mobile: b.mobile, address: b.address, description: b.description || '', quantity: b.quantity, preferredDate: b.preferredDate,
  additional: b.additional || '', paidAmount: b.paidAmount || 0, status: b.status, amount: b.amount || 0, remarks: b.remarks || '', timeline: b.timeline || [], createdAt: b.createdAt, next: STATUS_NEXT[b.status] || [] });
r.get('/bookings', asyncH(async (req, res) => {
  const q = { partner: req.partner._id }; if (req.query.status) q.status = String(req.query.status);
  res.json((await Booking.find(q).sort({ createdAt: -1 }).limit(200)).map(bkOut));
}));
r.patch('/bookings/:id', validate(z.object({ status: z.enum(['confirmed', 'in_progress', 'completed', 'cancelled']).optional(), remarks: z.string().trim().max(500).optional(),
  amount: z.coerce.number().int().min(0).max(1000000000).optional() })), asyncH(async (req, res) => {
  const b = await Booking.findOne({ _id: req.params.id, partner: req.partner._id }); if (!b) throw new HttpError(404, 'Booking not found');
  const { status, remarks, amount } = req.body;
  if (status && status !== b.status && !(STATUS_NEXT[b.status] || []).includes(status)) throw new HttpError(400, `A ${b.status.replace('_', ' ')} booking cannot be changed to ${status.replace('_', ' ')}`);
  if (status === 'cancelled' && !remarks) throw new HttpError(400, 'Write the reason for declining or cancelling');
  if (remarks !== undefined) b.remarks = remarks; if (amount !== undefined) b.amount = amount;
  const changed = status && status !== b.status;
  let back = 0; if (changed && status === 'cancelled') back = await refundBooking(b, `Refund for booking ${b.bookingId}: declined or cancelled by the partner`);
  if (changed) { b.status = status; b.timeline.push({ status, note: (remarks || '') + (back ? ` (${inr(back)} returned to the customer's wallet)` : '') }); }
  await b.save();
  if (changed) await Notification.create({ user: b.user, title: `Booking ${b.bookingId}: ${status.replace('_', ' ')}`, body: (remarks || `${req.partner.businessName || req.partner.name} updated your booking`) + (back ? `. ${inr(back)} was returned to your wallet.` : ''), link: '/bookings' }).catch(() => {});
  res.json(bkOut(b));
}));

mountNotices(r, 'partner', (req) => req.partner._id);

// A partner path this server does not know must answer 404 here. Without it the request falls through to the customer router, which answers 401 and logs the partner out.
r.use((req, res, next) => next(new HttpError(404, 'This partner feature is not available on the server yet. Deploy the latest API.')));

module.exports = r; module.exports.summaryOf = summaryOf; module.exports.biz = biz; module.exports.own = own;
