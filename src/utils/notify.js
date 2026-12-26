const { Notification } = require('../models');

// A notice for a partner or a vendor. It shows in their bell and plays the notification sound. It never throws: a failed notice must not break the payment or booking behind it.
const notifyPartner = (partnerId, title, body, link = '/partner-portal/dashboard') => partnerId ? Notification.create({ partner: partnerId, title, body, link }).catch(() => null) : null;
const notifyVendor = (vendorId, title, body, link = '/vendor-portal/dashboard') => vendorId ? Notification.create({ vendor: vendorId, title, body, link }).catch(() => null) : null;

// The three routes a portal needs: list, unread count (for the bell and the sound) and mark all read.
function mountNotices(r, field, getId) {
  const { asyncH } = require('./helpers');
  r.get('/notifications', asyncH(async (req, res) => res.json(await Notification.find({ [field]: getId(req) }).sort({ createdAt: -1 }).limit(50))));
  r.get('/notifications/unread', asyncH(async (req, res) => { const f = { [field]: getId(req), read: false }; const [count, latest] = await Promise.all([Notification.countDocuments(f), Notification.findOne(f).sort({ createdAt: -1 }).select('title body link')]); res.json({ count, latest }); }));
  r.post('/notifications/read-all', asyncH(async (req, res) => { await Notification.updateMany({ [field]: getId(req), read: false }, { read: true }); res.json({ ok: true }); }));
}
module.exports = { notifyPartner, notifyVendor, mountNotices };
