const jwt = require('jsonwebtoken');
const multer = require('multer');
const path = require('path');
const crypto = require('crypto');
const { User, Vendor, Partner, UploadedFile } = require('../models');
const { HttpError } = require('../utils/helpers');

const sign = (u) => jwt.sign({ id: u._id, role: u.role }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES || '7d' });
async function auth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    if (!h.startsWith('Bearer ')) throw new HttpError(401, 'Authentication required');
    const p = jwt.verify(h.slice(7), process.env.JWT_SECRET);
    const u = await User.findById(p.id);
    if (!u) throw new HttpError(401, 'Invalid session');
    if (u.status !== 'active') throw new HttpError(403, 'Account suspended');
    req.user = u; next();
  } catch (e) { next(e.status ? e : new HttpError(401, 'Invalid or expired token')); }
}
// Vendors have their own login and their own kind of token (role 'vendor'), so a vendor token never works on customer or admin routes and the reverse.
const signVendor = (v) => jwt.sign({ id: v._id, role: 'vendor' }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES || '7d' });
async function vendorAuth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    if (!h.startsWith('Bearer ')) throw new HttpError(401, 'Authentication required');
    const p = jwt.verify(h.slice(7), process.env.JWT_SECRET);
    if (p.role !== 'vendor') throw new HttpError(403, 'Forbidden');
    const v = await Vendor.findById(p.id);
    if (!v) throw new HttpError(401, 'Invalid session');
    if (v.status === 'blocked') throw new HttpError(403, 'This vendor account is blocked. Please contact support.');
    req.vendor = v; next();
  } catch (e) { next(e.status ? e : new HttpError(401, 'Invalid or expired token')); }
}
// Partners: their own login and token (role 'partner'); it never works on customer, vendor or admin routes.
const signPartner = (p) => jwt.sign({ id: p._id, role: 'partner' }, process.env.JWT_SECRET, { expiresIn: process.env.JWT_EXPIRES || '7d' });
async function partnerAuth(req, res, next) {
  try {
    const h = req.headers.authorization || '';
    if (!h.startsWith('Bearer ')) throw new HttpError(401, 'Authentication required');
    const p = jwt.verify(h.slice(7), process.env.JWT_SECRET);
    if (p.role !== 'partner') throw new HttpError(403, 'Forbidden');
    const x = await Partner.findById(p.id);
    if (!x) throw new HttpError(401, 'Invalid session');
    if (x.status === 'blocked') throw new HttpError(403, 'This partner account is blocked. Please contact support.');
    if (x.status !== 'active') throw new HttpError(403, 'Your partner account is waiting for admin approval.');
    req.partner = x; next();
  } catch (e) { next(e.status ? e : new HttpError(401, 'Invalid or expired token')); }
}
const role = (r) => (req, res, next) => (req.user?.role === r ? next() : next(new HttpError(403, 'Forbidden')));
const validate = (schema) => (req, res, next) => {
  const r = schema.safeParse(req.body || {});
  if (!r.success) return next(new HttpError(422, r.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ')));
  req.body = r.data; next();
};
const idem = (req) => req.headers['idempotency-key']?.toString().slice(0, 80);
const errorHandler = (err, req, res, next) => {
  if (err.code === 11000) return res.status(409).json({ message: 'Duplicate value: ' + Object.keys(err.keyPattern || {}).join(', ') });
  if (err.name === 'ZodError') return res.status(422).json({ message: err.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ') });
  if (err.name === 'CastError') return res.status(400).json({ message: 'Invalid id' });
  if (err.name === 'MulterError') return res.status(400).json({ message: err.code === 'LIMIT_FILE_SIZE' ? 'File is too large' : err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ message: 'Invalid JSON body' });
  const status = err.status || 500;
  if (status === 500) console.error(err);
  res.status(status).json({ message: status === 500 ? (process.env.NODE_ENV === 'production' ? 'Server error' : 'Server error: ' + err.message) : err.message });
};
// UPLOAD_DIR lets a hosted server keep uploads on a persistent disk (see DEPLOY.md). Default: ./uploads
const uploadDir = process.env.UPLOAD_DIR || path.join(__dirname, '../../uploads');
require('fs').mkdirSync(uploadDir, { recursive: true });
// Files are written to disk (fast) and also saved in MongoDB, so they are not lost when the host wipes its disk on a redeploy.
const store = {
  _handleFile(req, file, cb) {
    const name = crypto.randomBytes(12).toString('hex') + path.extname(file.originalname || '').toLowerCase().replace(/[^.a-z0-9]/g, '');
    const chunks = []; let size = 0;
    file.stream.on('data', (c) => { chunks.push(c); size += c.length; });
    file.stream.on('error', cb);
    file.stream.on('end', async () => {
      const data = Buffer.concat(chunks); const dest = path.join(uploadDir, name);
      try { await UploadedFile.create({ name, mime: file.mimetype, size, data }); } catch (e) { return cb(e); }
      require('fs').writeFile(dest, data, () => cb(null, { destination: uploadDir, filename: name, path: dest, size }));
    });
  },
  _removeFile(req, file, cb) { UploadedFile.deleteOne({ name: file.filename }).catch(() => {}); require('fs').unlink(file.path, () => cb(null)); },
};
const upload = multer({ storage: store, limits: { fileSize: 5 * 1024 * 1024 },
  fileFilter: (req, f, cb) => (['image/png', 'image/jpeg', 'image/webp', 'application/pdf'].includes(f.mimetype) ? cb(null, true) : cb(new HttpError(400, 'Only PNG, JPG, WEBP or PDF files are allowed'))) });
const uploadImage = multer({ storage: store, limits: { fileSize: 5 * 1024 * 1024, files: 6 },
  fileFilter: (req, f, cb) => (['image/png', 'image/jpeg', 'image/webp'].includes(f.mimetype) ? cb(null, true) : cb(new HttpError(400, 'Only PNG, JPG or WEBP images are allowed'))) });
// voice notes: recorded in the browser (webm/mp4) or picked from the phone (WhatsApp .opus/.ogg, .m4a, .mp3, .aac, .wav)
const uploadAudio = multer({ storage: store, limits: { fileSize: 10 * 1024 * 1024 },
  fileFilter: (req, f, cb) => (/^audio\//.test(f.mimetype) || ['video/webm', 'video/mp4', 'application/ogg'].includes(f.mimetype) || /\.(opus|ogg|oga|m4a|mp3|aac|wav|webm|amr|3gp)$/i.test(f.originalname || '') ? cb(null, true) : cb(new HttpError(400, 'Please attach an audio file (mp3, m4a, ogg/opus, wav, webm)'))) });
module.exports = { signPartner, partnerAuth, signVendor, vendorAuth, sign, auth, role, validate, idem, errorHandler, upload, uploadImage, uploadAudio };
