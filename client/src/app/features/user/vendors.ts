import { Component, inject, signal, OnInit, OnDestroy } from '@angular/core';
import { Subject, debounceTime, distinctUntilChanged, switchMap, takeUntil, catchError, of } from 'rxjs';
import { COMMON } from '../../shared/common';
import { RouterLink } from '@angular/router';
import { Api, ToastService, VendorAuth, fileUrl } from '../../core/core';

/* ============ USER PANEL: Vendors tab. Search by pincode or address; the map shows every result with its details. ============ */
@Component({ standalone: true, imports: [...COMMON, RouterLink], template: `
  <section class="container vl">
    <div class="page-head"><div><h2>Vendors</h2><p class="muted">Find trusted vendors near you. Search by pincode, area, address or company name.</p></div></div>
    <div class="card join"><div><b>Are you a vendor?</b><p class="muted sm">List your business here so customers can find you.</p></div>
      <div class="row wrap" style="gap:8px">
        @if (va.me()) { <a class="btn btn-gold btn-sm" routerLink="/vendor-portal/dashboard">Go to my vendor details</a> }
        @else { <a class="btn btn-gold btn-sm" routerLink="/vendor-portal" [queryParams]="{tab: 'register'}"><lucide-icon name="store" [size]="15"/> Register your service</a><a class="btn btn-ghost btn-sm" routerLink="/vendor-portal"><lucide-icon name="user" [size]="15"/> Login as vendor</a> }</div></div>
    <div class="card srch"><div class="grid g2">
      <div class="field"><label for="v-q">Address, area or company</label><input id="v-q" type="search" placeholder="e.g. Indiranagar, Movers…" [(ngModel)]="q" (ngModelChange)="go()"></div>
      <div class="field"><label for="v-pin">Pincode</label><input id="v-pin" inputmode="numeric" maxlength="6" placeholder="e.g. 560038" [(ngModel)]="pin" (ngModelChange)="pin = digits(pin); go()"></div></div></div>

    @if (loading()) { <app-skeleton [n]="3" [h]="130"/> }
    @else if (!items().length) { <div class="card"><app-empty title="No vendors found" [text]="q || pin ? 'Try a different pincode, or search by area name.' : 'No vendors have joined yet. Please check back soon.'"/></div> }
    @else {
      <p class="muted sm">{{items().length}} vendor{{items().length === 1 ? '' : 's'}} found</p>
      <div class="list">@for (v of items(); track v.id) {
        <article class="card vc">
          @if (v.images?.length) { <div class="ph">@for (im of v.images; track im) { <img [src]="file(im)" [alt]="v.companyName" loading="lazy" (click)="pic.set(file(im))"> }</div> }
          <div class="row between wrap"><div><h3>{{v.companyName}}</h3><p class="muted sm"><lucide-icon name="user" [size]="13"/> {{v.name}}</p></div>
            @if (v.pincode) { <span class="pin mono">{{v.pincode}}</span> }</div>
          <p class="addr"><lucide-icon name="map-pin" [size]="15"/> <span>{{v.address}}{{v.city ? ', ' + v.city : ''}}</span></p>
          @if (v.description) { <p class="desc">{{v.description}}</p> }
          <div class="row wrap acts">
            <button type="button" class="btn btn-ghost btn-sm" (click)="menu.set(v)"><lucide-icon name="shopping-bag" [size]="15"/> Menu card{{v.menu.length ? ' (' + v.menu.length + ')' : ''}}</button>
            <a class="btn btn-ghost btn-sm" [href]="'tel:+91' + v.mobile"><lucide-icon name="phone" [size]="15"/> Call</a>
            <a class="btn btn-ghost btn-sm" [href]="dir(v)" target="_blank" rel="noopener"><lucide-icon name="navigation" [size]="15"/> Directions</a></div>
        </article> }</div> }
  </section>
  <app-modal [open]="!!pic()" title="Photo" (close)="pic.set('')"><img [src]="pic()" alt="" style="width:100%;border-radius:12px"></app-modal>
  <app-modal [open]="!!menu()" [title]="(menu()?.companyName || '') + ' · Menu card'" (close)="menu.set(null)">
    @if (menu(); as v) { @if (!v.menu.length) { <p class="muted">This vendor has not added a menu card yet.</p> } @else {
      @for (it of v.menu; track $index) { <div class="mi row between"><div><b>{{it.name}}</b>@if (it.note) { <div class="sm muted">{{it.note}}</div> }</div>@if (it.price) { <span class="mono">{{it.price}}</span> }</div> } }
      <a class="btn btn-gold btn-block" style="margin-top:14px" [href]="'tel:+91' + v.mobile"><lucide-icon name="phone" [size]="16"/> Call {{v.name}}</a> }
  </app-modal>`,
  styles: [`.vl{padding:24px 0 90px;display:grid;gap:16px}.srch{padding:16px 18px}.join{padding:14px 18px;display:flex;gap:12px;align-items:center;justify-content:space-between;flex-wrap:wrap}.join p{margin:2px 0 0}.list{display:grid;gap:12px}.vc{padding:16px 18px;display:grid;gap:8px}.ph{display:flex;gap:8px;overflow-x:auto;padding-bottom:4px}.ph img{height:96px;width:128px;object-fit:cover;border-radius:10px;border:1px solid var(--border);cursor:zoom-in;flex:none}
  .vc h3{margin:0}.addr{display:flex;gap:8px;align-items:flex-start;margin:0}.addr lucide-icon{margin-top:2px;color:var(--gold-deep);flex:none}.desc{margin:0;color:var(--text-2,#475066);display:-webkit-box;-webkit-line-clamp:3;-webkit-box-orient:vertical;overflow:hidden}
  .pin{background:var(--gold-50);color:var(--gold-deep);padding:3px 10px;border-radius:99px;font-size:.82rem;font-weight:700}.acts{gap:8px;margin-top:4px}.mi{padding:11px 0;border-bottom:1px solid var(--border);gap:12px}.mi:last-of-type{border:0}`] })
export class VendorsPage implements OnInit, OnDestroy {
  va = inject(VendorAuth); private api = inject(Api); private toast = inject(ToastService);
  q = ''; pin = ''; items = signal<any[]>([]); loading = signal(true); menu = signal<any>(null); pic = signal(''); file = fileUrl;
  private search$ = new Subject<void>(); private gone$ = new Subject<void>();
  ngOnInit() {
    this.search$.pipe(debounceTime(350), switchMap(() => { this.loading.set(true); return this.api.get<any[]>('/vendors', { q: this.q.trim(), pincode: this.pin }).pipe(catchError((e) => { this.toast.err(e); return of([] as any[]); })); }), takeUntil(this.gone$))
      .subscribe((r) => { this.items.set(r); this.loading.set(false); });
    this.search$.next();
  }
  ngOnDestroy() { this.gone$.next(); this.gone$.complete(); }
  go() { this.search$.next(); }
  digits(v: string) { return (v || '').replace(/\D/g, '').slice(0, 6); }
  dir(v: any) { return v.location ? `https://www.google.com/maps/dir/?api=1&destination=${v.location.lat},${v.location.lng}` : `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(v.address + ' ' + (v.pincode || ''))}`; }
}
