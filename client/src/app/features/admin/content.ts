import { Component, inject, signal, OnInit } from '@angular/core';
import { Api, ToastService, NotifySound, fileUrl } from '../../core/core';
import { Confirm } from '../../shared/ui';
import { COMMON } from '../../shared/common';

/* ============ PAYMENT DETAILS (bank + UPI that users deposit into) ============ */
const blankPay = () => ({ _id: '', type: 'bank', label: '', holderName: '', bankName: '', accountNumber: '', ifsc: '', branch: '', accountType: 'current', upiId: '', note: '', active: true, qrImage: '', removeQr: false });

@Component({ standalone: true, imports: COMMON, template: `
  <div class="page-head"><div><h2>Payment details</h2><p class="muted">Bank accounts and UPI IDs shown to users on the deposit form. Users pay into one of these, then send a deposit request with the transaction ID.</p></div>
    <button type="button" class="btn btn-gold" (click)="openForm(null)"><lucide-icon name="plus" [size]="16"/> Add payment account</button></div>
  @if (loading()) { <app-skeleton [n]="2" [h]="150"/> }
  @else if (!items().length) { <div class="card"><app-empty title="No payment accounts yet" text="Add a bank account or UPI ID. Until you do, users cannot submit deposit requests."/></div> }
  @else { <div class="grid g2">@for (a of items(); track a._id) {
    <div class="card pay" [class.off]="!a.active">
      <div class="row between"><div class="ic"><lucide-icon [name]="a.type === 'upi' ? 'smartphone' : 'landmark'" [size]="20"/></div><div class="row"><span class="badge">{{a.type === 'upi' ? 'UPI' : 'Bank'}}</span><app-badge [v]="a.active ? 'active' : 'suspended'"/></div></div>
      <h3>{{a.label || (a.type === 'upi' ? a.upiId : a.bankName)}}</h3>
      @if (a.type === 'upi') { <dl class="dl"><dt>UPI ID</dt><dd class="mono">{{a.upiId}}</dd>@if (a.holderName) { <dt>Name</dt><dd>{{a.holderName}}</dd> }</dl> }
      @else { <dl class="dl"><dt>Holder</dt><dd>{{a.holderName}}</dd><dt>Bank</dt><dd>{{a.bankName}}@if (a.branch) { · {{a.branch}} }</dd><dt>Account no.</dt><dd class="mono">{{a.accountNumber}}</dd><dt>IFSC</dt><dd class="mono">{{a.ifsc}}</dd><dt>Type</dt><dd style="text-transform:capitalize">{{a.accountType}}</dd></dl> }
      @if (a.qrImage) { <img [src]="file(a.qrImage)" class="qr" alt="QR code"> }
      @if (a.note) { <p class="sm muted">{{a.note}}</p> }
      <div class="row wrap mt"><button type="button" class="btn btn-ghost btn-sm" (click)="openForm(a)"><lucide-icon name="pencil" [size]="14"/> Edit</button>
        <button type="button" class="btn btn-ghost btn-sm" (click)="toggle(a)">{{a.active ? 'Disable' : 'Enable'}}</button><button type="button" class="btn btn-danger btn-sm" (click)="remove(a)"><lucide-icon name="trash-2" [size]="14"/> Delete</button></div>
    </div> }</div> }

  <app-modal [open]="!!m" [drawer]="true" [title]="m?._id ? 'Edit payment account' : 'Add payment account'" (close)="m = null">
    @if (m) { <form (ngSubmit)="save()" novalidate>
      <div class="field"><label for="p-type">Type</label><select id="p-type" name="type" [(ngModel)]="m.type"><option value="bank">Bank account</option><option value="upi">UPI ID</option></select></div>
      <div class="field"><label for="p-label">Display name (optional)</label><input id="p-label" name="label" [(ngModel)]="m.label" maxlength="60" placeholder="e.g. Main HDFC account"></div>
      @if (m.type === 'bank') {
        <div class="field"><label for="p-holder">Account holder name</label><input id="p-holder" name="holderName" [(ngModel)]="m.holderName" maxlength="80"></div>
        <div class="grid g2"><div class="field"><label for="p-bank">Bank name</label><input id="p-bank" name="bankName" [(ngModel)]="m.bankName" maxlength="80"></div><div class="field"><label for="p-branch">Branch (optional)</label><input id="p-branch" name="branch" [(ngModel)]="m.branch" maxlength="80"></div></div>
        <div class="grid g2"><div class="field"><label for="p-acc">Account number</label><input id="p-acc" name="accountNumber" [(ngModel)]="m.accountNumber" inputmode="numeric" maxlength="18" autocomplete="off"></div>
          <div class="field"><label for="p-ifsc">IFSC code</label><input id="p-ifsc" name="ifsc" [(ngModel)]="m.ifsc" maxlength="11" style="text-transform:uppercase" autocomplete="off"></div></div>
        <div class="field"><label for="p-at">Account type</label><select id="p-at" name="accountType" [(ngModel)]="m.accountType"><option value="current">Current</option><option value="savings">Savings</option></select></div>
      } @else {
        <div class="field"><label for="p-upi">UPI ID</label><input id="p-upi" name="upiId" [(ngModel)]="m.upiId" maxlength="64" placeholder="name&#64;okbank" autocapitalize="none" autocomplete="off"></div>
        <div class="field"><label for="p-uname">Name on UPI (optional)</label><input id="p-uname" name="holderName" [(ngModel)]="m.holderName" maxlength="80"></div>
      }
      <div class="field"><label for="p-qr">QR code image (optional · PNG, JPG or WEBP · max 5 MB)</label><input id="p-qr" type="file" accept="image/png,image/jpeg,image/webp" (change)="pick($event)">
        @if (preview() || (m.qrImage && !m.removeQr)) { <img [src]="preview() || file(m.qrImage)" class="qr" alt="QR preview"> }
        @if (m._id && m.qrImage) { <label class="row sm"><input type="checkbox" name="removeQr" [(ngModel)]="m.removeQr"> Remove the current QR image</label> }</div>
      <div class="field"><label for="p-note">Note shown to users (optional)</label><textarea id="p-note" name="note" [(ngModel)]="m.note" maxlength="300" style="min-height:60px" placeholder="e.g. Pay only from your own account."></textarea></div>
      <label class="row sm mb"><input type="checkbox" name="active" [(ngModel)]="m.active"> Show this account to users</label>
      <button class="btn btn-primary btn-block" [disabled]="busy()">{{busy() ? 'Saving…' : 'Save payment account'}}</button>
    </form> }
  </app-modal>`,
  styles: [`.pay{display:grid;gap:8px;align-content:start}.pay.off{opacity:.65}.ic{width:42px;height:42px;border-radius:12px;background:var(--ink);color:var(--gold-2);display:grid;place-items:center}.qr{width:min(190px,100%);border-radius:12px;border:1px solid var(--border);background:#fff;margin-top:8px}`] })
export class AdminPaymentAccountsPage implements OnInit {
  api = inject(Api); toast = inject(ToastService); confirm = inject(Confirm); file = fileUrl; broken: Record<string, boolean> = {};
  items = signal<any[]>([]); loading = signal(true); busy = signal(false); preview = signal(''); m: any = null; qr: File | null = null;
  ngOnInit() { this.load(); }
  load() { this.api.get<any[]>('/admin/payment-accounts').subscribe({ next: (r) => { this.items.set(r); this.loading.set(false); }, error: (e) => { this.loading.set(false); this.toast.err(e); } }); }
  openForm(a: any) { this.qr = null; this.preview.set(''); this.m = a ? { ...blankPay(), ...a, removeQr: false } : blankPay(); }
  pick(e: Event) {
    const f = (e.target as HTMLInputElement).files?.[0] || null;
    if (f && (!f.type.startsWith('image/') || f.size > 5 * 1024 * 1024)) { this.toast.err('Choose an image under 5 MB'); (e.target as HTMLInputElement).value = ''; return; }
    this.qr = f; this.preview.set(f ? URL.createObjectURL(f) : '');
  }
  save() {
    const m = this.m; const t = (v: any) => String(v || '').trim();
    if (m.type === 'bank') {
      if (t(m.holderName).length < 2) return this.toast.err('Enter the account holder name');
      if (t(m.bankName).length < 2) return this.toast.err('Enter the bank name');
      if (!/^\d{9,18}$/.test(t(m.accountNumber))) return this.toast.err('Account number must be 9 to 18 digits');
      if (!/^[A-Za-z]{4}0[A-Za-z0-9]{6}$/.test(t(m.ifsc))) return this.toast.err('Invalid IFSC (example: HDFC0001234)');
    } else if (!/^[\w.\-]{2,64}@[A-Za-z][A-Za-z0-9]{1,30}$/.test(t(m.upiId))) return this.toast.err('Enter a valid UPI ID (example: name@okbank)');
    const fd = new FormData();
    for (const k of ['type', 'label', 'holderName', 'bankName', 'accountNumber', 'ifsc', 'branch', 'accountType', 'upiId', 'note']) fd.append(k, t(m[k]));
    fd.append('active', String(!!m.active)); fd.append('removeQr', String(!!m.removeQr)); if (this.qr) fd.append('qr', this.qr);
    this.busy.set(true);
    const req = m._id ? this.api.put<any>('/admin/payment-accounts/' + m._id, fd) : this.api.post<any>('/admin/payment-accounts', fd);
    req.subscribe({ next: () => { this.busy.set(false); this.m = null; this.toast.ok('Payment account saved'); this.load(); }, error: (e) => { this.busy.set(false); this.toast.err(e); } });
  }
  toggle(a: any) { this.api.patch('/admin/payment-accounts/' + a._id + '/toggle').subscribe({ next: () => this.load(), error: (e) => this.toast.err(e) }); }
  async remove(a: any) {
    if (!(await this.confirm.ask('Delete this payment account?', 'Past deposit requests keep their record. Users will no longer see this account.', true))) return;
    this.api.del('/admin/payment-accounts/' + a._id).subscribe({ next: () => { this.toast.ok('Deleted'); this.load(); }, error: (e) => this.toast.err(e) });
  }
}

/* ============ BANNERS (landing page) ============ */
@Component({ standalone: true, imports: COMMON, template: `
  <div class="page-head"><div><h2>Banners</h2><p class="muted">Images shown in a slider at the very top of the user landing page. Best size: 1600 × 600 px (wide). Lowest order number is shown first.</p></div>
    <button type="button" class="btn btn-gold" (click)="openForm(null)"><lucide-icon name="plus" [size]="16"/> Upload banner</button></div>
  @if (loading()) { <app-skeleton [n]="2" [h]="150"/> }
  @else if (!items().length) { <div class="card"><app-empty title="No banners yet" text="Upload an image to show it on the landing page."/></div> }
  @else { <div class="grid g2">@for (b of items(); track b._id) {
    <div class="card bn" [class.off]="!b.active"><img [src]="file(b.image)" alt="" class="bimg" (error)="broken[b._id] = true">@if (broken[b._id]) { <p class="sm" style="color:var(--danger);margin:0">The picture file is missing on the server. Press Edit and choose the image again.</p> }
      <div class="row between"><div><b>{{b.title || 'Untitled banner'}}</b><div class="sm muted">{{b.subtitle}}</div>@if (b.link) { <div class="sm muted">{{b.link}}</div> }</div><app-badge [v]="b.active ? 'active' : 'suspended'"/></div>
      <div class="row wrap mt"><span class="sm muted">Order {{b.order}}</span><div class="grow"></div><button type="button" class="btn btn-ghost btn-sm" (click)="openForm(b)"><lucide-icon name="pencil" [size]="14"/> Edit</button>
        <button type="button" class="btn btn-ghost btn-sm" (click)="toggle(b)">{{b.active ? 'Hide' : 'Show'}}</button><button type="button" class="btn btn-danger btn-sm" (click)="remove(b)"><lucide-icon name="trash-2" [size]="14"/> Delete</button></div>
    </div> }</div> }

  <app-modal [open]="!!m" [drawer]="true" [title]="m?._id ? 'Edit banner' : 'Upload banner'" (close)="m = null">
    @if (m) { <form (ngSubmit)="save()" novalidate>
      <div class="field"><label for="b-img">Banner image {{m._id ? '(leave empty to keep the current one)' : ''}}</label><input id="b-img" type="file" accept="image/png,image/jpeg,image/webp" (change)="pick($event)">
        @if (preview() || m.image) { <img [src]="preview() || file(m.image)" class="bimg" alt="Banner preview"> }</div>
      <div class="field"><label for="b-t">Title (optional)</label><input id="b-t" name="title" [(ngModel)]="m.title" maxlength="80"></div>
      <div class="field"><label for="b-s">Sub-title (optional)</label><input id="b-s" name="subtitle" [(ngModel)]="m.subtitle" maxlength="160"></div>
      <div class="field"><label for="b-l">Link when clicked (optional)</label><input id="b-l" name="link" [(ngModel)]="m.link" maxlength="300" placeholder="https://…" autocapitalize="none"></div>
      @if (m._id) { <div class="field"><label for="b-o">Order</label><input id="b-o" type="number" name="order" [(ngModel)]="m.order" min="0"></div> }
      <label class="row sm mb"><input type="checkbox" name="active" [(ngModel)]="m.active"> Show on the landing page</label>
      <button class="btn btn-primary btn-block" [disabled]="busy()">{{busy() ? 'Saving…' : 'Save banner'}}</button>
    </form> }
  </app-modal>`,
  styles: [`.bn{display:grid;gap:10px;align-content:start}.bn.off{opacity:.65}.bimg{width:100%;aspect-ratio:16/6;object-fit:cover;border-radius:12px;border:1px solid var(--border);background:#111}`] })
export class AdminBannersPage implements OnInit {
  api = inject(Api); toast = inject(ToastService); confirm = inject(Confirm); file = fileUrl;
  items = signal<any[]>([]); loading = signal(true); busy = signal(false); preview = signal(''); m: any = null; img: File | null = null;
  ngOnInit() { this.load(); }
  load() { this.api.get<any[]>('/admin/banners').subscribe({ next: (r) => { this.items.set(r); this.loading.set(false); }, error: (e) => { this.loading.set(false); this.toast.err(e); } }); }
  openForm(b: any) { this.img = null; this.preview.set(''); this.m = b ? { ...b } : { _id: '', image: '', title: '', subtitle: '', link: '', order: 0, active: true }; }
  pick(e: Event) {
    const f = (e.target as HTMLInputElement).files?.[0] || null;
    if (f && (!f.type.startsWith('image/') || f.size > 5 * 1024 * 1024)) { this.toast.err('Choose an image under 5 MB'); (e.target as HTMLInputElement).value = ''; return; }
    this.img = f; this.preview.set(f ? URL.createObjectURL(f) : '');
  }
  save() {
    const m = this.m; if (!m._id && !this.img) return this.toast.err('Choose a banner image');
    const link = String(m.link || '').trim(); if (link && !/^https?:\/\//i.test(link)) return this.toast.err('The link must start with http:// or https://');
    const fd = new FormData(); fd.append('title', String(m.title || '').trim()); fd.append('subtitle', String(m.subtitle || '').trim()); fd.append('link', link);
    fd.append('active', String(!!m.active)); fd.append('order', String(m.order || 0)); if (this.img) fd.append('image', this.img);
    this.busy.set(true);
    const req = m._id ? this.api.put<any>('/admin/banners/' + m._id, fd) : this.api.post<any>('/admin/banners', fd);
    req.subscribe({ next: () => { this.busy.set(false); this.m = null; this.toast.ok('Banner saved'); this.load(); }, error: (e) => { this.busy.set(false); this.toast.err(e); } });
  }
  toggle(b: any) { this.api.patch('/admin/banners/' + b._id + '/toggle').subscribe({ next: () => this.load(), error: (e) => this.toast.err(e) }); }
  async remove(b: any) {
    if (!(await this.confirm.ask('Delete this banner?', 'It will disappear from the landing page.', true))) return;
    this.api.del('/admin/banners/' + b._id).subscribe({ next: () => { this.toast.ok('Deleted'); this.load(); }, error: (e) => this.toast.err(e) });
  }
}


/* ============ NOTIFICATION SOUND (played to every user and admin when a notification arrives) ============ */
@Component({ standalone: true, imports: COMMON, template: `
  <div class="page-head"><div><h2>Notification sound</h2><p class="muted">The sound users and admins hear when a new notification arrives. Pick a built-in sound or upload your own.</p></div></div>
  @if (loading()) { <app-skeleton [n]="1" [h]="260"/> } @else {
  <div class="card">
    <h3 class="mb">Choose a sound</h3>
    @for (o of presets; track o[0]) { <div class="row between li"><label class="row" style="gap:10px;cursor:pointer"><input type="radio" name="snd" [checked]="cur().preset === o[0]" (change)="choose(o[0])"><span><b>{{o[1]}}</b><span class="muted sm"> · {{o[2]}}</span></span></label>
      <button type="button" class="btn btn-ghost btn-sm" (click)="preview(o[0])"><lucide-icon name="play" [size]="14"/> Play</button></div> }
    <div class="row between li"><label class="row" style="gap:10px;cursor:pointer"><input type="radio" name="snd" [checked]="cur().preset === 'custom'" [disabled]="!cur().custom" (change)="choose('custom')"><span><b>Your own sound</b><span class="muted sm"> · {{cur().custom ? (cur().custom.name + ' (' + kb(cur().custom.size) + ' KB)') : 'no file uploaded yet'}}</span></span></label>
      <div class="row" style="gap:6px">@if (cur().custom) { <button type="button" class="btn btn-ghost btn-sm" (click)="preview('custom')"><lucide-icon name="play" [size]="14"/> Play</button><button type="button" class="btn btn-ghost btn-sm" (click)="remove()"><lucide-icon name="trash-2" [size]="14"/> Remove</button> }</div></div>
  </div>
  <div class="card mt">
    <h3 class="mb">Upload your own</h3>
    <p class="muted sm mb">MP3, WAV, OGG or M4A, up to 600 KB. A short sound of 1–3 seconds works best. It is stored in the database, so it is kept when the site is redeployed.</p>
    <div class="row" style="gap:10px;flex-wrap:wrap"><input type="file" accept="audio/*,.mp3,.wav,.ogg,.m4a" (change)="pick($event)"><button type="button" class="btn btn-gold" [disabled]="!file || busy()" (click)="upload()">{{busy() ? 'Uploading…' : 'Upload and use'}}</button></div>
  </div>
  <p class="muted sm mt">Sound plays only while the site is open in a browser tab, and only after the person has clicked or tapped the page once. People can mute it with the speaker button next to the bell. Changes reach open tabs the next time they reload.</p> }`,
  styles: [`.li{padding:12px 0;border-bottom:1px solid var(--border);gap:12px}.li:last-child{border:0}.mt{margin-top:16px}`] })
export class AdminSoundPage implements OnInit {
  api = inject(Api); toast = inject(ToastService); snd = inject(NotifySound);
  loading = signal(true); busy = signal(false); cur = signal<any>({ preset: 'ding', custom: null, v: 0 }); file: File | null = null;
  presets = [['ding', 'Ding-ding', 'two soft rising notes'], ['beep', 'Single beep', 'one short note'], ['chime', 'Chime', 'three notes, a longer ring'], ['coin', 'Coin', 'bright, quick, suits money alerts']];
  kb(n: number) { return Math.max(1, Math.round((n || 0) / 1024)); }
  ngOnInit() { this.api.get<any>('/admin/sound').subscribe({ next: (r) => { this.cur.set(r); this.loading.set(false); }, error: (e) => { this.loading.set(false); this.toast.err(e); } }); }
  preview(p: string) { this.snd.play(p, this.cur().v); }
  private applied(r: any) { this.cur.set(r); this.snd.cfg.set({ preset: r.preset, v: r.v }); }
  choose(p: string) { this.api.put<any>('/admin/sound', { preset: p }).subscribe({ next: (r) => { this.applied(r); this.toast.ok('Notification sound saved'); this.snd.play(r.preset, r.v); }, error: (e) => this.toast.err(e) }); }
  pick(e: Event) { const f = (e.target as HTMLInputElement).files?.[0] || null; if (f && f.size > 600 * 1024) { this.file = null; (e.target as HTMLInputElement).value = ''; return this.toast.err('That file is over 600 KB. Choose a shorter sound.'); } this.file = f; }
  upload() { if (!this.file) return; const fd = new FormData(); fd.append('file', this.file); this.busy.set(true);
    this.api.post<any>('/admin/sound/upload', fd).subscribe({ next: (r) => { this.busy.set(false); this.file = null; this.applied(r); this.toast.ok('Your sound is now the notification sound'); this.snd.play('custom', r.v); }, error: (e) => { this.busy.set(false); this.toast.err(e); } }); }
  remove() { this.api.del<any>('/admin/sound/custom').subscribe({ next: (r) => { this.applied(r); this.toast.ok('Custom sound removed'); }, error: (e) => this.toast.err(e) }); }
}

/* ============ ADMIN: vendors. New registrations wait here until approved. ============ */
@Component({ standalone: true, imports: COMMON, template: `
  <div class="page-head"><div><h2>Vendors</h2><p class="muted">Approve new vendor registrations. Only approved vendors appear to users.</p></div></div>
  <div class="card" style="padding:14px 16px;margin-bottom:14px"><div class="grid g2">
    <div class="field"><label for="av-q">Search</label><input id="av-q" type="search" placeholder="Company, name, mobile, address, pincode" [(ngModel)]="q" (ngModelChange)="load()"></div>
    <div class="field"><label for="av-s">Status</label><select id="av-s" [(ngModel)]="status" (ngModelChange)="load()"><option value="">All</option><option value="pending">Waiting for approval</option><option value="active">Approved</option><option value="blocked">Blocked</option></select></div></div></div>
  @if (loading()) { <app-skeleton [n]="3" [h]="110"/> }
  @else if (!items().length) { <div class="card"><app-empty title="No vendors" text="Vendors who register from the Vendors page will appear here."/></div> }
  @else { <div class="grid g2">@for (v of items(); track v._id) {
    <article class="card" style="padding:16px 18px;display:grid;gap:6px">
      <div class="row between wrap"><h3 style="margin:0">{{v.companyName}}</h3><app-badge [v]="v.status === 'active' ? 'approved' : v.status === 'blocked' ? 'suspended' : 'pending'"/></div>
      <p class="sm muted" style="margin:0">{{v.name}} · <span class="mono">{{v.mobile}}</span> · {{v.vendorId}}</p>
      <p class="sm" style="margin:0">{{v.address}}{{v.city ? ', ' + v.city : ''}}{{v.pincode ? ' - ' + v.pincode : ''}}</p>
      <p class="sm muted" style="margin:0">{{v.location ? 'Map location set' : 'No map location yet'}} · {{v.menu?.length || 0}} menu item(s)</p>
      <div class="row wrap" style="gap:8px;margin-top:6px">
        @if (v.status !== 'active') { <button type="button" class="btn btn-primary btn-sm" (click)="set(v, 'active')">{{v.status === 'blocked' ? 'Unblock' : 'Approve'}}</button> }
        @if (v.status !== 'blocked') { <button type="button" class="btn btn-ghost btn-sm" (click)="set(v, 'blocked')">Block</button> }
        <button type="button" class="btn btn-danger btn-sm" (click)="del(v)">Delete</button></div>
    </article> }</div> }`})
export class AdminVendorsPage implements OnInit {
  api = inject(Api); toast = inject(ToastService); confirm = inject(Confirm);
  items = signal<any[]>([]); loading = signal(true); q = ''; status = ''; private t: any;
  ngOnInit() { this.fetch(); }
  load() { clearTimeout(this.t); this.t = setTimeout(() => this.fetch(), 300); }
  fetch() { const p: any = { limit: 100 }; if (this.q.trim()) p.search = this.q.trim(); if (this.status) p.status = this.status; this.api.get<any>('/admin/vendors', p).subscribe({ next: (r) => { this.items.set(r.items || []); this.loading.set(false); }, error: (e) => { this.loading.set(false); this.toast.err(e); } }); }
  async set(v: any, status: string) {
    if (status === 'blocked' && !(await this.confirm.ask('Block this vendor?', 'They will not be able to sign in and will be hidden from users.', true))) return;
    this.api.patch<any>('/admin/vendors/' + v._id, { status }).subscribe({ next: () => { this.toast.ok('Vendor updated'); this.fetch(); }, error: (e) => this.toast.err(e) });
  }
  async del(v: any) {
    if (!(await this.confirm.ask('Delete this vendor?', 'The vendor and their menu card are removed permanently.', true))) return;
    this.api.del<any>('/admin/vendors/' + v._id).subscribe({ next: () => { this.toast.ok('Vendor deleted'); this.fetch(); }, error: (e) => this.toast.err(e) });
  }
}
