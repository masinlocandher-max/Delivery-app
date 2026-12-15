// Device GPS helpers shared by every app, with plain-language errors.

export function distanceKm(lat1, lng1, lat2, lng2) {
  const r = (x) => (x * Math.PI) / 180;
  const s = Math.sin(r(lat2 - lat1) / 2) ** 2 + Math.cos(r(lat1)) * Math.cos(r(lat2)) * Math.sin(r(lng2 - lng1) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(s));
}

// Straight line × 1.3 approximates city roads (same rule as the server's pricing).
export const roadKm = (a, b, c, d) => Math.round(distanceKm(a, b, c, d) * 1.3 * 10) / 10;

export function formatDistance(km) {
  if (km == null || Number.isNaN(km)) return '';
  return km < 1 ? `${Math.max(10, Math.round((km * 1000) / 10) * 10)} m` : `${km.toFixed(1)} km`;
}

export function gpsSupported() {
  return 'geolocation' in navigator;
}

export function explainError(err) {
  if (!window.isSecureContext) return 'Location needs a secure (https://) connection.';
  if (!gpsSupported()) return 'This device or browser doesn’t share location.';
  switch (err?.code) {
    case 1: return 'Location permission is off. Allow location for this site in your browser settings.';
    case 2: return 'Can’t get a GPS signal right now. Try near a window or outdoors.';
    case 3: return 'Getting your location took too long. Please try again.';
    default: return 'Couldn’t get your location.';
  }
}

const toFix = (p) => ({
  lat: p.coords.latitude,
  lng: p.coords.longitude,
  accuracy: Math.max(1, Math.round(p.coords.accuracy || 0)),
  at: Date.now(),
});

// One-time position. Rejects with an Error whose message is ready to show users.
export function getPosition({ highAccuracy = true, timeout = 10000, maxAge = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    if (!gpsSupported() || !window.isSecureContext) return reject(new Error(explainError()));
    navigator.geolocation.getCurrentPosition(
      (p) => resolve(toFix(p)),
      (e) => reject(Object.assign(new Error(explainError(e)), { code: e.code })),
      { enableHighAccuracy: highAccuracy, timeout, maximumAge: maxAge });
  });
}

// Continuous tracking. Returns a stop() function.
export function watchPosition(onFix, onError) {
  if (!gpsSupported() || !window.isSecureContext) {
    onError?.(new Error(explainError()));
    return () => {};
  }
  const id = navigator.geolocation.watchPosition(
    (p) => onFix(toFix(p)),
    (e) => onError?.(Object.assign(new Error(explainError(e)), { code: e.code })),
    { enableHighAccuracy: true, maximumAge: 5000, timeout: 20000 });
  return () => navigator.geolocation.clearWatch(id);
}

// Whether the user already said yes/no, without triggering a prompt.
export async function permissionState() {
  try {
    return (await navigator.permissions.query({ name: 'geolocation' })).state; // granted | denied | prompt
  } catch {
    return 'unknown';
  }
}
