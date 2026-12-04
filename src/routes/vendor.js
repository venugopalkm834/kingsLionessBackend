const r = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const { Vendor, UploadedFile } = require('../models');
const { ids, HttpError, asyncH } = require('../utils/helpers');
const { signVendor, vendorAuth, validate, uploadImage } = require('../middleware');
const fs = require('fs'); const pathMod = require('path');
const { notifyAdmin } = require('../utils/ledger');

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
  const v = await Vendor.create({ vendorId: 'VND' + ids.refCode().slice(0, 6), companyName: b.companyName, name: b.name, mobile: b.mobile, address: b.address, passwordHash: await bcrypt.hash(b.password, 12), status: AUTO ? 'active' : 'pending' });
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
r.post('/password', validate(z.object({ current: z.string().min(1), password: pw })), asyncH(async (req, res) => {
  const v = await Vendor.findById(req.vendor._id).select('+passwordHash');
  if (!(await bcrypt.compare(req.body.current, v.passwordHash))) throw new HttpError(400, 'Current password is wrong');
  v.passwordHash = await bcrypt.hash(req.body.password, 12); await v.save(); res.json({ ok: true });
}));

module.exports = r;
