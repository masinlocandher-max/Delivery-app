// Thin wrapper around Leaflet + OpenStreetMap tiles. If Leaflet can't load, shows a plain placeholder.
import { getPosition } from './geo.js';
import { toast } from './core.js';

const DEFAULT_CENTER = [14.5580, 121.0244]; // Makati CBD

function pin(emoji, cls = '') {
  return window.L.divIcon({
    className: '',
    html: `<div class="map-pin ${cls}"><span>${emoji}</span></div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 34],
  });
}

// Options:
//   onClick(lat, lng)   map taps (e.g. to move a pin)
//   locate              show the "locate me" button (default true)
//   onLocate(fix)       called after the button finds the device; default just centers the map
export function createMap(el, { center = DEFAULT_CENTER, zoom = 14, onClick, locate = true, onLocate } = {}) {
  if (!window.L) {
    el.classList.add('map-fallback');
    el.textContent = 'Map unavailable offline';
    return { setMarker() {}, removeMarker() {}, fit() {}, setRoute() {}, invalidate() {}, setYou() {}, center() {} };
  }
  const L = window.L;
  const map = L.map(el, { zoomControl: true, attributionControl: true }).setView(center, zoom);
  L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19,
    attribution: '&copy; OpenStreetMap contributors',
  }).addTo(map);
  if (onClick) map.on('click', (e) => onClick(e.latlng.lat, e.latlng.lng));

  const markers = new Map();
  let route = null;
  let you = null;
  let youRing = null;

  const api = {
    map,
    setMarker(id, lat, lng, emoji, cls) {
      if (lat == null || lng == null) return;
      const existing = markers.get(id);
      if (existing) existing.setLatLng([lat, lng]);
      else markers.set(id, L.marker([lat, lng], { icon: pin(emoji, cls) }).addTo(map));
    },
    removeMarker(id) {
      markers.get(id)?.remove();
      markers.delete(id);
    },
    setRoute(points) {
      route?.remove();
      const pts = points.filter((p) => p && p[0] != null);
      route = pts.length > 1 ? L.polyline(pts, { color: '#0f5c4d', weight: 4, opacity: 0.7, dashArray: '6 8' }).addTo(map) : null;
    },
    // The device's own position: blue dot plus a faint circle showing GPS accuracy.
    setYou(fix) {
      if (!fix) return;
      const ll = [fix.lat, fix.lng];
      if (!you) {
        youRing = L.circle(ll, { radius: fix.accuracy || 30, color: '#2b5cab', weight: 1, fillOpacity: 0.08, interactive: false }).addTo(map);
        you = L.circleMarker(ll, { radius: 7, color: '#fff', weight: 3, fillColor: '#2b5cab', fillOpacity: 1 }).addTo(map);
      } else {
        you.setLatLng(ll);
        youRing.setLatLng(ll).setRadius(fix.accuracy || 30);
      }
    },
    center(lat, lng, z = 16) { map.setView([lat, lng], z); },
    fit(padding = 40) {
      const pts = [...markers.values()].map((m) => m.getLatLng());
      if (pts.length === 1) map.setView(pts[0], 15);
      else if (pts.length > 1) map.fitBounds(L.latLngBounds(pts), { padding: [padding, padding] });
    },
    invalidate() { setTimeout(() => map.invalidateSize(), 50); },
  };

  if (locate) {
    const Locate = L.Control.extend({
      options: { position: 'topright' },
      onAdd() {
        const btn = L.DomUtil.create('button', 'map-locate');
        btn.type = 'button';
        btn.title = 'Show my location';
        btn.setAttribute('aria-label', 'Show my location');
        btn.textContent = '📍';
        L.DomEvent.disableClickPropagation(btn);
        L.DomEvent.on(btn, 'click', async () => {
          btn.classList.add('busy');
          try {
            const fix = await getPosition();
            api.setYou(fix);
            if (onLocate) onLocate(fix);
            else api.center(fix.lat, fix.lng);
          } catch (e) {
            toast(e.message, 'red');
          } finally {
            btn.classList.remove('busy');
          }
        });
        return btn;
      },
    });
    map.addControl(new Locate());
  }
  return api;
}
