const { Schema, model } = require('mongoose');
const T = { timestamps: true };
const ref = (m) => ({ type: Schema.Types.ObjectId, ref: m });
const sparseUnique = (s, f) => { s.index(f, { unique: true, sparse: true }); return s; };

const userSchema = new Schema({
  userId: { type: String, unique: true }, walletId: { type: String, unique: true }, referralCode: { type: String, unique: true },
  name: { type: String, required: true }, username: { type: String, unique: true, required: true, lowercase: true },
  email: { type: String, lowercase: true, trim: true }, mobile: { type: String, index: true }, passwordHash: { type: String, select: false },
  role: { type: String, enum: ['user', 'admin'], default: 'user', index: true },
  referredBy: ref('User'), nominee: { name: String, relation: String, mobile: String, dob: String, address: String }, avatar: String, address: String, city: String, state: String, pin: String,
  // Identity numbers: stored encrypted (AES-256-GCM); the hash is only used to stop the same number being registered twice.
  aadhaarEnc: { type: String, select: false }, aadhaarHash: { type: String, select: false }, aadhaarLast4: String,
  panEnc: { type: String, select: false }, panHash: { type: String, select: false }, panLast4: String,
  status: { type: String, enum: ['active', 'suspended'], default: 'active' },
}, T);
// Email is optional now (users log in with their mobile number). It stays unique, but only when one is present.
userSchema.index({ email: 1 }, { unique: true, name: 'email_unique_when_set', partialFilterExpression: { email: { $type: 'string' } } });
userSchema.index({ aadhaarHash: 1 }, { unique: true, name: 'aadhaar_unique_when_set', partialFilterExpression: { aadhaarHash: { $type: 'string' } } });
userSchema.index({ panHash: 1 }, { unique: true, name: 'pan_unique_when_set', partialFilterExpression: { panHash: { $type: 'string' } } });
const User = model('User', userSchema);

// All money is integer paise. balance = principal + earned.
// principal = deposits / transfers received / admin credits.  earned = daily returns + referral commissions.
const Wallet = model('Wallet', new Schema({
  user: { ...ref('User'), unique: true }, walletId: { type: String, unique: true },
  balance: { type: Number, default: 0 }, principal: { type: Number, default: 0 }, earned: { type: Number, default: 0 }, // may be negative after an admin deduction
  lastDepositAt: Date, lockUntil: Date, lockManual: { type: Boolean, default: false },
  totalDeposits: { type: Number, default: 0 }, totalWithdrawals: { type: Number, default: 0 },
  totalReturns: { type: Number, default: 0 }, totalTransfers: { type: Number, default: 0 },
}, T));

const txSchema = new Schema({
  user: { ...ref('User'), index: true }, wallet: ref('Wallet'), reference: { type: String, unique: true },
  type: { type: String, enum: ['deposit', 'withdrawal', 'withdrawal_refund', 'transfer_in', 'transfer_out', 'transfer_refund', 'return', 'referral', 'adjustment'] },
  direction: { type: String, enum: ['credit', 'debit'] }, amount: { type: Number, min: 1 }, balanceAfter: Number,
  principalDelta: { type: Number, default: 0 }, earnedDelta: { type: Number, default: 0 }, note: String, relatedId: String,
}, T);
txSchema.index({ user: 1, createdAt: -1 });
const WalletTransaction = model('WalletTransaction', txSchema); // append-only: no update/delete routes exist

const Service = model('Service', new Schema({
  name: { type: String, required: true }, slug: { type: String, unique: true }, description: String, image: String, whatsapp: { type: String, default: '' },
  items: [String], active: { type: Boolean, default: true }, allowCustom: { type: Boolean, default: false }, order: { type: Number, default: 0 },
}, T));

const bookingSchema = new Schema({
  bookingId: { type: String, unique: true }, user: { ...ref('User'), index: true }, service: ref('Service'),
  category: String, serviceName: String, customerName: String, username: String, userCode: String, mobile: String, description: String,
  quantity: { type: Number, default: 1 }, address: String, location: { lat: Number, lng: Number }, preferredDate: Date, additional: String, audio: String,
  status: { type: String, enum: ['pending', 'confirmed', 'in_progress', 'completed', 'cancelled'], default: 'pending', index: true },
  amount: { type: Number, default: 0 }, remarks: String,
  // set when the booking is for a partner's business: it then goes to that partner instead of the admin team
  partner: { ...ref('Partner'), index: true }, partnerBusiness: ref('PartnerBusiness'), partnerName: String, businessName: String, paidAmount: { type: Number, default: 0 },
  timeline: [{ status: String, at: { type: Date, default: Date.now }, note: String }],
}, T);
bookingSchema.index({ createdAt: -1 });
const Booking = model('Booking', bookingSchema);

const Deposit = model('Deposit', sparseUnique(new Schema({
  user: { ...ref('User'), index: true }, amount: Number, method: String, txnRef: String, proof: String, paymentAccount: ref('PaymentAccount'), paidTo: String, target: { type: String, enum: ['principal', 'earned'], default: 'principal' },
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true }, remarks: String, reviewedBy: ref('User'), idemKey: String,
}, T), { user: 1, idemKey: 1 }));

// Receiving accounts the admin adds (bank or UPI). Users pay into one of these, then submit a deposit request.
const PaymentAccount = model('PaymentAccount', new Schema({
  type: { type: String, enum: ['bank', 'upi'], required: true }, label: String,
  holderName: String, bankName: String, accountNumber: String, ifsc: String, branch: String, accountType: { type: String, enum: ['savings', 'current'], default: 'current' },
  upiId: String, qrImage: String, note: String, active: { type: Boolean, default: true }, order: { type: Number, default: 0 },
}, T));

const Withdrawal = model('Withdrawal', sparseUnique(new Schema({
  user: { ...ref('User'), index: true }, bank: ref('BankAccount'), amount: Number,
  tds: { type: Number, default: 0 }, tdsLabel: String, tdsPercent: Number,
  serviceCharge: { type: Number, default: 0 }, serviceLabel: String, servicePercent: Number,
  fee: Number, net: Number, fromEarned: { type: Number, default: 0 }, fromPrincipal: { type: Number, default: 0 }, notes: String,
  status: { type: String, enum: ['pending', 'approved', 'processing', 'completed', 'rejected'], default: 'pending', index: true },
  remarks: String, reviewedBy: ref('User'), idemKey: String,
}, T), { user: 1, idemKey: 1 }));

const Transfer = model('Transfer', sparseUnique(new Schema({
  reference: { type: String, unique: true }, from: ref('User'), to: ref('User'), fromWalletId: String, toWalletId: String,
  amount: Number, source: String, lockUntil: Date, note: String, status: { type: String, enum: ['pending', 'completed', 'rejected'], default: 'pending', index: true }, remarks: String, reviewedBy: ref('User'), idemKey: String,
}, T), { from: 1, idemKey: 1 }));

// Banners the admin uploads; shown at the top of the user landing page.
const Banner = model('Banner', new Schema({ image: { type: String, required: true }, title: String, subtitle: String, link: String, active: { type: Boolean, default: true }, order: { type: Number, default: 0 } }, T));

const BankAccount = model('BankAccount', new Schema({
  user: { ...ref('User'), index: true }, holderName: String, bankName: String, accountEnc: String, last4: String, ifsc: String,
  type: { type: String, enum: ['savings', 'current'], default: 'savings' }, isDefault: Boolean,
  status: { type: String, enum: ['pending', 'verified', 'rejected'], default: 'pending' }, remarks: String,
  passbook: String, // photo or PDF of the bank passbook / first page, shown to the admin when verifying
}, T));

const Referral = model('Referral', new Schema({ referrer: { ...ref('User'), index: true }, referred: { ...ref('User'), unique: true } }, T));

const ReferralCommission = model('ReferralCommission', new Schema({
  referrer: { ...ref('User'), index: true }, referred: ref('User'), activityKey: { type: String, unique: true }, kind: { type: String, enum: ['booking', 'deposit', 'holding', 'earning'], default: 'booking' },
  basis: Number, percent: Number, amount: Number,
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending' }, reviewedBy: ref('User'),
}, T));

const dr = new Schema({ user: ref('User'), date: String, basis: Number, monthlyPercent: Number, ratePercent: Number, amount: Number }, T);
dr.index({ user: 1, date: 1 }, { unique: true }); // a second credit for the same user and day is impossible
const DailyReturn = model('DailyReturn', dr);
// One earning plan per approved PRINCIPAL deposit: it earns every day for `days` days counted from the deposit date (not the calendar month).
const EarningPlan = model('EarningPlan', new Schema({ user: { ...ref('User'), index: true }, deposit: { ...ref('Deposit'), unique: true }, principal: Number, startDate: String, days: { type: Number, default: 30 },
  paidDays: { type: Number, default: 0 }, totalPaid: { type: Number, default: 0 }, status: { type: String, enum: ['active', 'done'], default: 'active', index: true } }, T));
const pcs = new Schema({ plan: ref('EarningPlan'), user: ref('User'), day: Number, date: String, amount: Number }, T);
pcs.index({ plan: 1, day: 1 }, { unique: true }); // each plan day can be credited only once
const PlanCredit = model('PlanCredit', pcs);
// Vendors: businesses that register on their own, sign in with mobile + password (separate from customers and admins),
// and fill in location, description and a menu card. Customers browse the approved ones.
// Uploaded images/audio are kept here as well as on disk, so they survive a redeploy on hosts with a temporary disk (Render free plan).
const UploadedFile = model('UploadedFile', new Schema({ name: { type: String, unique: true, index: true }, mime: String, size: Number, data: { type: Buffer, select: false } }, T));
const Counter = model('Counter', new Schema({ _id: String, seq: { type: Number, default: 0 } }));
const Vendor = model('Vendor', new Schema({
  vendorId: { type: String, unique: true }, companyName: { type: String, required: true }, name: { type: String, required: true },
  mobile: { type: String, required: true, unique: true }, passwordHash: { type: String, select: false },
  address: String, city: String, pincode: { type: String, index: true }, description: String,
  location: { lat: Number, lng: Number },
  menu: [{ name: String, price: String, note: String }],
  images: [String], // photos of the business, max 6
  // wallet: money the admin credits to the vendor (paise). The vendor withdraws it after the admin approves.
  balance: { type: Number, default: 0 }, totalReceived: { type: Number, default: 0 }, totalWithdrawn: { type: Number, default: 0 },
  commissionPercent: { type: Number, default: null }, // null = use the default from Settings
  bank: { holderName: String, bankName: String, accountEnc: { type: String, select: false }, last4: String, ifsc: String, type: { type: String, enum: ['savings', 'current'], default: 'savings' }, passbook: String },
  status: { type: String, enum: ['pending', 'active', 'blocked'], default: 'pending', index: true },
}, T));
const mr = new Schema({ user: ref('User'), month: String, basis: Number, percent: Number, amount: Number }, T);
mr.index({ user: 1, month: 1 }, { unique: true }); // one month-end credit per user per month
const MonthlyReturn = model('MonthlyReturn', mr);

const Notification = model('Notification', new Schema({
  user: { ...ref('User'), index: true }, partner: { ...ref('Partner'), index: true }, vendor: { ...ref('Vendor'), index: true }, forAdmin: { type: Boolean, default: false }, title: String, body: String, read: { type: Boolean, default: false }, link: String,
}, T));
const ApplicationSetting = model('ApplicationSetting', new Schema({ key: { type: String, unique: true }, data: Schema.Types.Mixed }, T));
const AuditLog = model('AuditLog', new Schema({ actor: ref('User'), action: String, target: String, reason: String, meta: Schema.Types.Mixed, ip: String }, T));

const VendorTxn = model('VendorTxn', new Schema({
  vendor: { ...ref('Vendor'), index: true }, type: { type: String, enum: ['credit', 'debit', 'withdrawal', 'refund'] }, amount: Number, balanceAfter: Number, note: String, createdBy: String,
}, T));
const VendorWithdrawal = model('VendorWithdrawal', new Schema({
  vendor: { ...ref('Vendor'), index: true }, amount: Number, commissionPercent: Number, commission: Number, net: Number,
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true }, remarks: String, processedAt: Date,
  bank: { holderName: String, bankName: String, accountEnc: { type: String, select: false }, last4: String, ifsc: String, type: { type: String }, passbook: String }, // copy of the bank details (a field called `type` must be written { type: { type: String } } or Mongoose reads the whole object as a String) at request time
}, T));
// Partners: businesses/service providers that register, get approved by the admin, then list their own businesses.
const Partner = model('Partner', new Schema({
  partnerId: { type: String, unique: true }, name: { type: String, required: true }, businessName: { type: String, default: '' },
  mobile: { type: String, required: true, unique: true }, email: { type: String, default: '' }, passwordHash: { type: String, select: false },
  address: String, city: String, pincode: { type: String, index: true },
  // wallet (paise): customers pay the partner straight into it (orders, booking payments, transfers). The partner withdraws after the admin approves.
  balance: { type: Number, default: 0 }, totalReceived: { type: Number, default: 0 }, totalWithdrawn: { type: Number, default: 0 },
  commissionPercent: { type: Number, default: null }, // null = use the default from Settings
  bank: { holderName: String, bankName: String, accountEnc: { type: String, select: false }, last4: String, ifsc: String, type: { type: String, enum: ['savings', 'current'], default: 'savings' }, passbook: String },
  status: { type: String, enum: ['pending', 'active', 'blocked'], default: 'pending', index: true },
  rejectedReason: { type: String, default: '' },
}, T));
const PartnerTxn = model('PartnerTxn', new Schema({
  partner: { ...ref('Partner'), index: true }, type: { type: String, enum: ['credit', 'debit', 'withdrawal', 'refund'] }, amount: Number, balanceAfter: Number, note: String, createdBy: String, reference: String,
}, T));
const PartnerWithdrawal = model('PartnerWithdrawal', new Schema({
  partner: { ...ref('Partner'), index: true }, amount: Number, commissionPercent: Number, commission: Number, net: Number,
  status: { type: String, enum: ['pending', 'approved', 'rejected'], default: 'pending', index: true }, remarks: String, processedAt: Date,
  bank: { holderName: String, bankName: String, accountEnc: { type: String, select: false }, last4: String, ifsc: String, type: { type: String }, passbook: String },
}, T));
// Products a partner sells (the "Sales" button). trackStock false = unlimited.
const PartnerProduct = model('PartnerProduct', new Schema({
  productId: { type: String, unique: true }, partner: { ...ref('Partner'), required: true, index: true }, business: { ...ref('PartnerBusiness'), index: true },
  name: { type: String, required: true }, description: { type: String, default: '' }, category: { type: String, default: '' }, unit: { type: String, default: '' },
  price: { type: Number, required: true }, mrp: { type: Number, default: 0 }, trackStock: { type: Boolean, default: false }, stock: { type: Number, default: 0 },
  images: [String], status: { type: String, enum: ['active', 'inactive'], default: 'active', index: true },
}, T));
// An order for products. The customer pays from the wallet at checkout and the money lands in the partner wallet at once.
const PartnerOrder = model('PartnerOrder', new Schema({
  orderId: { type: String, unique: true }, user: { ...ref('User'), index: true }, partner: { ...ref('Partner'), index: true }, business: ref('PartnerBusiness'), businessName: String, partnerName: String,
  customerName: String, mobile: String, address: String, location: { lat: Number, lng: Number }, note: String,
  items: [{ product: ref('PartnerProduct'), name: String, unit: String, price: Number, qty: Number, image: String }], total: Number,
  status: { type: String, enum: ['new', 'accepted', 'ready', 'delivered', 'cancelled'], default: 'new', index: true }, remarks: String, refunded: { type: Boolean, default: false },
  timeline: [{ status: String, note: String, at: { type: Date, default: Date.now } }],
}, T));
const PartnerBusiness = model('PartnerBusiness', new Schema({
  businessId: { type: String, unique: true }, partner: { type: Schema.Types.ObjectId, ref: 'Partner', required: true, index: true },
  name: { type: String, required: true }, kind: { type: String, enum: ['enterprise', 'service'], default: 'service' },
  category: { type: String, required: true, index: true }, description: { type: String, default: '' }, offerings: [String],
  address: String, city: String, pincode: { type: String, index: true }, location: { lat: Number, lng: Number },
  contactMobile: String, whatsapp: String, email: String, website: String, hours: String, priceInfo: String, establishedYear: Number, teamSize: Number,
  images: [String],
  status: { type: String, enum: ['active', 'inactive'], default: 'active', index: true }, // the partner can switch a listing off
  hidden: { type: Boolean, default: false },                                              // the admin can hide a listing
  hiddenReason: { type: String, default: '' },
}, T));
module.exports = { Partner, PartnerBusiness, PartnerTxn, PartnerWithdrawal, PartnerProduct, PartnerOrder, Counter, VendorTxn, VendorWithdrawal, UploadedFile, Vendor, EarningPlan, PlanCredit, User, PaymentAccount, Banner, Wallet, WalletTransaction, Service, Booking, Deposit, Withdrawal, Transfer, BankAccount, Referral, ReferralCommission, DailyReturn, MonthlyReturn, Notification, ApplicationSetting, AuditLog };
