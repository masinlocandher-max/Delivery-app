// Thin wrapper around Leaflet + OpenStreetMap tiles. If Leaflet can't load, shows a plain placeholder.
const DEFAULT_CENTER = [14.5580, 121.0244]; // Makati CBD

function pin(emoji, cls = '') {
  return window.L.divIcon({
    className: '',
    html: `<div class="map-pin ${cls}"><span>${emoji}</span></div>`,
    iconSize: [36, 36],
    iconAnchor: [18, 34],
  });
}

export function createMap(el, { center = DEFAULT_CENTER, zoom = 14, onClick } = {}) {
  if (!window.L) {
    el.classList.add('map-fallback');
    el.textContent = 'Map unavailable offline';
    return { setMarker() {}, removeMarker() {}, fit() {}, setRoute() {}, invalidate() {} };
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

  return {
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
    fit(padding = 40) {
      const pts = [...markers.values()].map((m) => m.getLatLng());
      if (pts.length === 1) map.setView(pts[0], 15);
      else if (pts.length > 1) map.fitBounds(L.latLngBounds(pts), { padding: [padding, padding] });
    },
    invalidate() { setTimeout(() => map.invalidateSize(), 50); },
  };
}
