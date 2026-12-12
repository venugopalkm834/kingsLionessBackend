const r = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { Vendor, UploadedFile, VendorTxn, VendorWithdrawal } = require('../models');
const { ids, HttpError, asyncH, enc, inr } = require('../utils/helpers');
const { newVendorId, vdebit, vcredit } = require('../utils/vendorWallet');
const { signVendor, vendorAuth, validate, uploadImage, upload } = require('../middleware');
const fs = require('fs'); const pathMod = require('path');
const { notifyAdmin, getSettings } = require('../utils/ledger');

const mobile = z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile');
const pw = z.string().min(8).regex(/[A-Za-z]/, 'needs a letter').regex(/\d/, 'needs a number');
const AUTO = process.env.VENDOR_AUTO_APPROVE === 'true'; // default: the admin approves a vendor before customers can see it

// What the vendor sees about itself, and what customers see.
const own = (v) => ({ id: v._id, vendorId: v.vendorId, companyName: v.companyName, name: v.name, mobile: v.mobile, address: v.address || '', city: v.city || '', pincode: v.pincode || '',
  description: v.description || '', images: v.images || [], location: v.location?.lat != null ? { lat: v.location.lat, lng: v.location.lng } : null, menu: (v.menu || []).map((m) => ({ name: m.name, price: m.price || '', note: m.note || '' })), status: v.status, createdAt: v.createdAt });

// ---- public: register and sign in ----
r.post('/register', validate(z.object({ companyName: z.string().trim().min(2).max(100), name: z.string().trim().min(2).max(80), mobile, address: z.string().trim().min(5).max(300), password: pw })), asyncH(async (req, res) => {
  const b = req.body;
  if (await Vendor.exists({ mobile: b.mobile })) throw new HttpError(409, 'A vendor with this mobile number is already registered. Please sign in.');
  const v = await Vendor.create({ vendorId: await newVendorId(), companyName: b.companyName, name: b.name, mobile: b.mobile, address: b.address, passwordHash: await bcrypt.hash(b.password, 12), status: AUTO ? 'active' : 'pending' });
  await notifyAdmin('New vendor registered', `${v.companyName} (${v.name}, ${v.mobile})${AUTO ? '' : ' is waiting for approval'}`, '/admin/vendors').catch(() => {});
  res.status(201).json({ token: signVendor(v), vendor: own(v) });
}));
r.post('/login', validate(z.object({ mobile, password: z.string().min(1) })), asyncH(async (req, res) => {
  const v = await Vendor.findOne({ mobile: req.body.mobile }).select('+passwordHash');
  // same message for "no such vendor" and "wrong password", so mobile numbers cannot be probed
  if (!v || !(await bcrypt.compare(req.body.password, v.passwordHash))) throw new HttpError(401, 'Wrong mobile number or password');
  if (v.status === 'blocked') throw new HttpError(403, 'This vendor account is blocked. Please contact support.');
  res.json({ token: signVendor(v), vendor: own(v) });
}));

// ---- vendor only ----
r.use(vendorAuth);
r.get('/me', asyncH(async (req, res) => res.json(own(req.vendor))));

// ---- Resolve a short Google Maps link (maps.app.goo.gl) to coordinates. Browsers cannot follow these links
// themselves, so the server does it. Only Google Maps hosts are followed (no open redirect / SSRF).
const MAP_HOSTS = /^(maps\.app\.goo\.gl|goo\.gl|www\.google\.[a-z.]+|google\.[a-z.]+|maps\.google\.[a-z.]+)$/i;
const coordsFrom = (t) => {
  t = String(t || ''); try { t = decodeURIComponent(t); } catch { /* use as is */ }
  const n = '(-?\\d{1,3}\\.\\d+)';
  const m = t.match(new RegExp('!3d' + n + '!4d' + n)) || t.match(new RegExp('@' + n + ',' + n)) || t.match(new RegExp('[?&](?:q|ll|query|destination|center)=' + n + '(?:,|%2C)\\s*' + n));
  if (!m) return null;
  const lat = +m[1], lng = +m[2];
  return lat >= 6 && lat <= 37.5 && lng >= 68 && lng <= 98 ? { lat: +lat.toFixed(6), lng: +lng.toFixed(6) } : null;
};
r.post('/resolve-map-link', validate(z.object({ url: z.string().trim().url().max(500) })), asyncH(async (req, res) => {
  let u = req.body.url;
  for (let hop = 0; hop < 6; hop++) {
    let parsed; try { parsed = new URL(u); } catch { throw new HttpError(400, 'That is not a valid link'); }
    if (parsed.protocol !== 'https:' || !MAP_HOSTS.test(parsed.hostname)) throw new HttpError(400, 'Only Google Maps links can be used here');
    const direct = coordsFrom(parsed.href); if (direct) return res.json({ location: direct });
    const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), 8000);
    let resp; try { resp = await fetch(parsed.href, { redirect: 'manual', signal: ctl.signal, headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KingsLioness/1.0)', 'Accept-Language': 'en' } }); }
    catch { throw new HttpError(502, 'Could not open that link right now. Copy the two numbers from Google Maps instead.'); }
    finally { clearTimeout(t); }
    const loc = resp.headers.get('location');
    if (resp.status >= 300 && resp.status < 400 && loc) { u = new URL(loc, parsed).href; continue; }
    // Final page: look for the place coordinates inside the page text.
    const body = (await resp.text()).slice(0, 400000);
    const fromPage = coordsFrom(body.match(/https:\/\/www\.google\.[a-z.]+\/maps[^"'\s<\\]*/)?.[0]) || coordsFrom(body.match(/@-?\d{1,3}\.\d+,-?\d{1,3}\.\d+/)?.[0]) || (() => { const m = body.match(/center=(-?\d{1,3}\.\d+)(?:%2C|,)(-?\d{1,3}\.\d+)/); return m ? coordsFrom('?q=' + m[1] + ',' + m[2]) : null; })();
    if (fromPage) return res.json({ location: fromPage });
    break;
  }
  throw new HttpError(422, 'Could not find the location in that link. Open it, right-click the spot and copy the two numbers instead.');
}));

const details = z.object({
  companyName: z.string().trim().min(2).max(100), name: z.string().trim().min(2).max(80), address: z.string().trim().min(5).max(300),
  city: z.string().trim().max(80).optional().default(''), pincode: z.string().trim().regex(/^[1-9]\d{5}$/, 'Enter a valid 6-digit pincode').or(z.literal('')).optional().default(''),
  description: z.string().trim().max(600).optional().default(''),
  location: z.object({ lat: z.coerce.number().min(-90).max(90), lng: z.coerce.number().min(-180).max(180) }).nullable().optional(),
  menu: z.array(z.object({ name: z.string().trim().min(1).max(80), price: z.string().trim().max(40).optional().default(''), note: z.string().trim().max(160).optional().default('') })).max(60).optional().default([]),
});
r.put('/me', validate(details), asyncH(async (req, res) => {
  const b = req.body; const v = req.vendor;
  Object.assign(v, { companyName: b.companyName, name: b.name, address: b.address, city: b.city, pincode: b.pincode, description: b.description, menu: b.menu });
  v.location = b.location ? { lat: b.location.lat, lng: b.location.lng } : undefined;
  await v.save(); res.json(own(v));
}));
// Photos: up to 6 per vendor. They save at once (separate from the details form).
r.post('/me/images', uploadImage.array('images', 6), asyncH(async (req, res) => {
  const v = req.vendor; const files = req.files || [];
  const drop = () => files.forEach((f) => { fs.unlink(f.path, () => {}); UploadedFile.deleteOne({ name: f.filename }).catch(() => {}); });
  if (!files.length) throw new HttpError(400, 'Choose at least one image');
  if ((v.images || []).length + files.length > 6) { drop(); throw new HttpError(400, 'You can keep up to 6 photos. Remove one first.'); }
  v.images = [...(v.images || []), ...files.map((f) => '/uploads/' + f.filename)]; await v.save(); res.json(own(v));
}));
r.post('/me/images/remove', validate(z.object({ path: z.string().min(1) })), asyncH(async (req, res) => {
  const v = req.vendor; const p = req.body.path;
  if (!(v.images || []).includes(p)) throw new HttpError(404, 'Photo not found');
  v.images = v.images.filter((x) => x !== p); await v.save();
  UploadedFile.deleteOne({ name: pathMod.basename(p) }).catch(() => {});
  fs.unlink(pathMod.join(process.env.UPLOAD_DIR || pathMod.join(__dirname, '../../uploads'), pathMod.basename(p)), () => {});
  res.json(own(v));
}));
// ---------------- wallet ----------------
const commissionOf = (v, s) => (v.commissionPercent == null ? Number(s.vendor.commissionPercent) || 0 : v.commissionPercent);
const bankOut = (b) => (b && b.last4 ? { holderName: b.holderName, bankName: b.bankName, masked: '•••• ' + b.last4, ifsc: b.ifsc, type: b.type, passbook: b.passbook || '' } : null);
r.get('/wallet', asyncH(async (req, res) => {
  const v = req.vendor; const s = await getSettings();
  const [txns, wds, pend] = await Promise.all([
    VendorTxn.find({ vendor: v._id }).sort({ createdAt: -1 }).limit(60),
    VendorWithdrawal.find({ vendor: v._id }).sort({ createdAt: -1 }).limit(60),
    VendorWithdrawal.aggregate([{ $match: { vendor: v._id, status: 'pending' } }, { $group: { _id: null, t: { $sum: '$amount' } } }]),
  ]);
  res.json({ vendorId: v.vendorId, companyName: v.companyName, balance: v.balance || 0, totalReceived: v.totalReceived || 0, totalWithdrawn: v.totalWithdrawn || 0, pending: pend[0]?.t || 0,
    commissionPercent: commissionOf(v, s), minWithdrawal: s.vendor.minWithdrawal, bank: bankOut(v.bank),
    transactions: txns.map((t) => ({ _id: t._id, type: t.type, amount: t.amount, balanceAfter: t.balanceAfter, note: t.note, createdAt: t.createdAt })),
    withdrawals: wds.map((w) => ({ _id: w._id, amount: w.amount, commissionPercent: w.commissionPercent, commission: w.commission, net: w.net, status: w.status, remarks: w.remarks, bank: w.bank?.last4 ? w.bank.bankName + ' •••• ' + w.bank.last4 : '', createdAt: w.createdAt, processedAt: w.processedAt })) });
}));
const bankSchema = z.object({ holderName: z.string().trim().min(2).max(80), bankName: z.string().trim().min(2).max(80), accountNumber: z.string().regex(/^\d{9,18}$/, 'Account number must be 9 to 18 digits'),
  ifsc: z.string().regex(/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/, 'Invalid IFSC (example: HDFC0001234)'), type: z.enum(['savings', 'current']).default('savings') });
// Save or replace the bank details. The passbook (photo or PDF) is optional here; keeping the old one if none is sent.
r.put('/bank', upload.single('passbook'), validate(bankSchema), asyncH(async (req, res) => {
  const b = req.body; const v = req.vendor;
  v.bank = { holderName: b.holderName, bankName: b.bankName, accountEnc: enc(b.accountNumber), last4: b.accountNumber.slice(-4), ifsc: b.ifsc.toUpperCase(), type: b.type, passbook: req.file ? '/uploads/' + req.file.filename : v.bank?.passbook };
  await v.save(); await notifyAdmin('Vendor bank details updated', `${v.companyName} (${v.vendorId})`, '/admin/vendors').catch(() => {});
  res.json(bankOut(v.bank));
}));
r.post('/bank/passbook', upload.single('passbook'), asyncH(async (req, res) => {
  if (!req.file) throw new HttpError(400, 'Choose the passbook photo or PDF'); const v = req.vendor;
  if (!v.bank?.last4) throw new HttpError(400, 'Save your bank details first');
  const passbook = '/uploads/' + req.file.filename; await Vendor.updateOne({ _id: v._id }, { $set: { 'bank.passbook': passbook } }); res.json(bankOut({ ...v.bank.toObject(), passbook }));
}));
// A withdrawal takes the money out of the wallet at once (so it cannot be spent twice) and waits for the admin. A rejection puts it back.
r.post('/withdraw', validate(z.object({ amount: z.coerce.number().int().min(1) })), asyncH(async (req, res) => {
  const v = await Vendor.findById(req.vendor._id).select('+bank.accountEnc'); const s = await getSettings(); const amount = req.body.amount;
  if (!v.bank?.last4 || !v.bank.accountEnc) throw new HttpError(400, 'Add your bank details first');
  if (amount < s.vendor.minWithdrawal) throw new HttpError(400, `Minimum withdrawal is ${inr(s.vendor.minWithdrawal)}`);
  if (amount > (v.balance || 0)) throw new HttpError(400, 'Insufficient wallet balance');
  const pct = commissionOf(v, s); const commission = Math.round((amount * pct) / 100); const net = amount - commission;
  await vdebit(v._id, amount, 'withdrawal', 'Withdrawal request', 'vendor');
  let w;
  try { w = await VendorWithdrawal.create({ vendor: v._id, amount, commissionPercent: pct, commission, net, bank: { holderName: v.bank.holderName, bankName: v.bank.bankName, accountEnc: v.bank.accountEnc, last4: v.bank.last4, ifsc: v.bank.ifsc, type: v.bank.type, passbook: v.bank.passbook } });
  } catch (e) { await vcredit(v._id, amount, 'refund', 'Withdrawal could not be saved, returned', 'system').catch(() => {}); throw e; }
  await notifyAdmin('Vendor withdrawal request', `${v.companyName} (${v.vendorId}) — ${inr(amount)}`, '/admin/vendor-withdrawals').catch(() => {});
  res.status(201).json({ _id: w._id, amount, commission, net, status: w.status });
}));
r.post('/password', validate(z.object({ current: z.string().min(1), password: pw })), asyncH(async (req, res) => {
  const v = await Vendor.findById(req.vendor._id).select('+passwordHash');
  if (!(await bcrypt.compare(req.body.current, v.passwordHash))) throw new HttpError(400, 'Current password is wrong');
  v.passwordHash = await bcrypt.hash(req.body.password, 12); await v.save(); res.json({ ok: true });
}));

module.exports = r;
