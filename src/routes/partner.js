const r = require('express').Router();
const bcrypt = require('bcryptjs');
const { z } = require('zod');
const fs = require('fs'); const pathMod = require('path');
const { Partner, PartnerBusiness, UploadedFile } = require('../models');
const { HttpError, asyncH } = require('../utils/helpers');
const { newPartnerId, newBusinessId, CATEGORIES } = require('../utils/partners');
const { signPartner, partnerAuth, validate, uploadImage } = require('../middleware');
const { notifyAdmin } = require('../utils/ledger');

const mobile = z.string().regex(/^[6-9]\d{9}$/, 'Enter a valid 10-digit mobile');
const pw = z.string().min(8).regex(/[A-Za-z]/, 'needs a letter').regex(/\d/, 'needs a number');
const pin = z.string().trim().regex(/^[1-9]\d{5}$/, 'Enter a valid 6-digit pincode').or(z.literal('')).optional().default('');
const MAX_BUSINESSES = 50;

const own = (p) => ({ id: p._id, partnerId: p.partnerId, name: p.name, businessName: p.businessName || '', mobile: p.mobile, email: p.email || '', address: p.address || '', city: p.city || '', pincode: p.pincode || '', status: p.status });
const biz = (b) => ({ id: b._id, businessId: b.businessId, name: b.name, kind: b.kind, category: b.category, description: b.description || '', offerings: b.offerings || [], address: b.address || '', city: b.city || '', pincode: b.pincode || '',
  contactMobile: b.contactMobile || '', whatsapp: b.whatsapp || '', email: b.email || '', website: b.website || '', hours: b.hours || '', priceInfo: b.priceInfo || '', establishedYear: b.establishedYear || null, teamSize: b.teamSize || null,
  images: b.images || [], status: b.status, hidden: !!b.hidden, hiddenReason: b.hiddenReason || '', createdAt: b.createdAt });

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

// Totals shown at the top of the partner dashboard (the admin sees the same numbers per partner).
r.get('/summary', asyncH(async (req, res) => res.json(await summaryOf(req.partner._id))));
async function summaryOf(partnerId) {
  const list = await PartnerBusiness.find({ partner: partnerId });
  const byCategory = {}; list.forEach((b) => { byCategory[b.category] = (byCategory[b.category] || 0) + 1; });
  return { total: list.length, active: list.filter((b) => b.status === 'active' && !b.hidden).length, inactive: list.filter((b) => b.status === 'inactive').length, hidden: list.filter((b) => b.hidden).length,
    enterprises: list.filter((b) => b.kind === 'enterprise').length, services: list.filter((b) => b.kind === 'service').length, photos: list.reduce((n, b) => n + (b.images || []).length, 0),
    categories: Object.entries(byCategory).map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count) };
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
});
const mine = async (req) => { const b = await PartnerBusiness.findOne({ _id: req.params.id, partner: req.partner._id }); if (!b) throw new HttpError(404, 'Business not found'); return b; };

r.get('/businesses', asyncH(async (req, res) => res.json((await PartnerBusiness.find({ partner: req.partner._id }).sort({ createdAt: -1 })).map(biz))));
r.post('/businesses', validate(bizSchema), asyncH(async (req, res) => {
  if ((await PartnerBusiness.countDocuments({ partner: req.partner._id })) >= MAX_BUSINESSES) throw new HttpError(400, `You can list up to ${MAX_BUSINESSES} businesses`);
  const b = await PartnerBusiness.create({ ...req.body, partner: req.partner._id, businessId: await newBusinessId() });
  notifyAdmin('Partner added a business', `${req.partner.businessName || req.partner.name} added "${b.name}" (${b.category})`, '/admin/partners').catch(() => {});
  res.status(201).json(biz(b));
}));
r.put('/businesses/:id', validate(bizSchema), asyncH(async (req, res) => { const b = await mine(req); Object.assign(b, req.body); await b.save(); res.json(biz(b)); }));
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

module.exports = r; module.exports.summaryOf = summaryOf; module.exports.biz = biz; module.exports.own = own;
