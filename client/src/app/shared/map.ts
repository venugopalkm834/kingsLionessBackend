import { Component, ElementRef, EventEmitter, Input, NgZone, OnChanges, OnDestroy, Output, SimpleChanges, ViewChild, AfterViewInit, inject, signal } from '@angular/core';

/** One place on the map. */
export interface MapPin { id?: string; lat: number; lng: number; title: string; sub?: string; text?: string; }

// The map is OpenStreetMap, drawn by Leaflet. It needs no API key and no npm package: the library is fetched from a CDN the first time a map is shown.
const LEAFLET = 'https://unpkg.com/leaflet@1.9.4/dist/';
let loading: Promise<any> | null = null;
export function loadLeaflet(): Promise<any> {
  const w = window as any;
  if (w.L) return Promise.resolve(w.L);
  return (loading ||= new Promise((resolve, reject) => {
    const css = document.createElement('link'); css.rel = 'stylesheet'; css.href = LEAFLET + 'leaflet.css'; document.head.appendChild(css);
    const js = document.createElement('script'); js.src = LEAFLET + 'leaflet.js';
    js.onload = () => resolve(w.L);
    js.onerror = () => { loading = null; reject(new Error('The map could not be loaded. Check your internet connection.')); };
    document.head.appendChild(js);
  }));
}

/**
 * Shows pins on a map (popup = company/name, address, description), or, with [pick]="true", lets the person tap the map or drag the marker to choose a location.
 * Popups are built with textContent, never innerHTML, so text typed by a vendor can never run as code.
 */
@Component({ selector: 'app-map', standalone: true, template: `
  <div #el class="map" role="application" aria-label="Map"></div>
  @if (error()) { <p class="hint err-t" style="margin-top:6px">{{error()}}</p> }`,
  styles: [`:host{display:block}.map{width:100%;height:var(--map-h,360px);border-radius:16px;overflow:hidden;border:1px solid var(--border);background:var(--bg);z-index:0}`] })
export class MapComponent implements AfterViewInit, OnChanges, OnDestroy {
  @ViewChild('el', { static: true }) el!: ElementRef<HTMLElement>;
  @Input() pins: MapPin[] = [];
  @Input() pick = false;
  @Input() point: { lat: number; lng: number } | null = null; // the chosen location in pick mode
  @Input() selectedId: string | null = null;
  @Output() picked = new EventEmitter<{ lat: number; lng: number }>();
  @Output() pinClick = new EventEmitter<string>();
  error = signal('');
  private zone = inject(NgZone); private L: any; private map: any; private layer: any; private chosen: any; private gone = false;

  ngAfterViewInit() {
    loadLeaflet().then((L) => {
      if (this.gone) return;
      this.L = L;
      this.zone.runOutsideAngular(() => {
        this.map = L.map(this.el.nativeElement, { scrollWheelZoom: false }).setView([20.5937, 78.9629], 5);
        L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' }).addTo(this.map);
        this.layer = L.layerGroup().addTo(this.map);
        if (this.pick) this.map.on('click', (e: any) => this.choose(e.latlng.lat, e.latlng.lng));
        this.map.once('focus', () => this.map.scrollWheelZoom.enable());
      });
      this.draw(); setTimeout(() => this.map?.invalidateSize(), 150);
    }).catch((e) => this.error.set(e.message));
  }
  ngOnChanges(c: SimpleChanges) {
    if (!this.map) return;
    if (c['pins']) this.draw();
    if (c['point']) this.showChosen(true);
    if (c['selectedId']) this.select();
  }
  ngOnDestroy() { this.gone = true; try { this.map?.remove(); } catch { /* already gone */ } }

  private popup(p: MapPin) {
    const d = document.createElement('div'); d.style.cssText = 'max-width:240px;font:14px/1.4 system-ui,sans-serif';
    const add = (tag: string, text: string | undefined, css = '') => { if (!text) return; const e = document.createElement(tag); e.textContent = text; e.style.cssText = css; d.appendChild(e); };
    add('strong', p.title, 'display:block;font-size:15px'); add('div', p.sub, 'color:#555;margin-top:2px'); add('div', p.text, 'margin-top:6px'); return d;
  }
  private draw() {
    if (!this.map) return; const L = this.L;
    this.zone.runOutsideAngular(() => {
      this.layer.clearLayers();
      const pts = (this.pins || []).filter((p) => isFinite(p.lat) && isFinite(p.lng));
      pts.forEach((p) => { const m = L.marker([p.lat, p.lng]).bindPopup(this.popup(p)); m._pid = p.id; m.on('click', () => { if (p.id) this.zone.run(() => this.pinClick.emit(p.id!)); }); m.addTo(this.layer); });
      if (!this.pick) { if (pts.length > 1) this.map.fitBounds(L.latLngBounds(pts.map((p) => [p.lat, p.lng])), { padding: [40, 40], maxZoom: 15 }); else if (pts.length === 1) this.map.setView([pts[0].lat, pts[0].lng], 15); }
    });
    this.showChosen(true); this.select();
  }
  private select() {
    if (!this.map || !this.selectedId) return;
    this.zone.runOutsideAngular(() => this.layer.eachLayer((m: any) => { if (m._pid === this.selectedId) { this.map.setView(m.getLatLng(), Math.max(this.map.getZoom(), 15)); m.openPopup(); } }));
  }
  private choose(lat: number, lng: number) { this.point = { lat, lng }; this.showChosen(false); this.zone.run(() => this.picked.emit({ lat: +lat.toFixed(6), lng: +lng.toFixed(6) })); }
  private showChosen(center: boolean) {
    if (!this.map || !this.pick) return; const L = this.L;
    this.zone.runOutsideAngular(() => {
      if (!this.point) { if (this.chosen) { this.map.removeLayer(this.chosen); this.chosen = null; } return; }
      const ll = [this.point.lat, this.point.lng];
      if (!this.chosen) { this.chosen = L.marker(ll, { draggable: true }).addTo(this.map); this.chosen.on('dragend', () => { const p = this.chosen.getLatLng(); this.choose(p.lat, p.lng); }); } else this.chosen.setLatLng(ll);
      if (center) this.map.setView(ll, Math.max(this.map.getZoom(), 15));
    });
  }
}
