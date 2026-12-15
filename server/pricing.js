// Distance and delivery-fee rules. All money in centavos.
function haversineKm(lat1, lng1, lat2, lng2) {
  const R = 6371;
  const toRad = (d) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(a));
}

// Straight-line distance understates road distance; 1.3 is a common urban detour factor.
const ROAD_FACTOR = 1.3;

function quote(settings, merchant, lat, lng) {
  const km = Math.round(haversineKm(merchant.lat, merchant.lng, lat, lng) * ROAD_FACTOR * 10) / 10;
  const extraKm = Math.max(0, Math.ceil(km - settings.free_km));
  const fee = settings.base_fee + extraKm * settings.per_km_fee;
  const riderEarning = Math.round((fee * settings.rider_share_pct) / 100);
  const etaMinutes = merchant.prep_minutes + Math.ceil(km * 4) + 5; // ~15 km/h city speed + handoff
  return {
    distance_km: km,
    delivery_fee: fee,
    rider_earning: riderEarning,
    eta_minutes: etaMinutes,
    serviceable: km <= settings.max_distance_km,
  };
}

module.exports = { haversineKm, quote };
