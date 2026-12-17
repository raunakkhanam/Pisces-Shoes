/**
 * Fallback shipping quote for when Shiprocket is not configured.
 *
 * Without SHIPROCKET_EMAIL / SHIPROCKET_PASSWORD every serviceability call fails, and checkout
 * refuses the order ("could not calculate the delivery charge"). That is deliberate — an earlier
 * version fell back to the delivery charge sent by the client, which let anyone post 0 and get
 * free delivery. This module keeps that protection: the charge is decided here, on the server,
 * never taken from the request. It only replaces the *source* of the quote, not the rule.
 *
 * Orders quoted this way are marked fulfillmentMode: 'manual'. They are never sent to Shiprocket,
 * carry no AWB and no courier, and the admin moves them through the statuses by hand.
 */

// Shiprocket's own ETD format, e.g. "Oct 18, 2026" — TrackOrderPage does new Date(order.etd).
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const formatEtd = (d) => `${MONTHS[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;

// Sentinel courier id. Never a real Shiprocket courier_company_id, so a mock quote can never be
// mistaken for a bookable courier.
const FALLBACK_COURIER_ID = -1;
const FALLBACK_COURIER_NAME = 'Standard Delivery (manual fulfilment)';

const isShiprocketConfigured = () =>
  Boolean(process.env.SHIPROCKET_EMAIL && process.env.SHIPROCKET_PASSWORD);

/**
 * Rough transit time from how much of the pickup PIN the destination shares. Indian PINs are
 * allocated geographically: digit 1 = zone, 1-2 = postal circle/region, 1-3 = sorting district.
 * The more leading digits match, the closer the destination.
 */
const estimateDeliveryDays = (pickupPin, deliveryPin) => {
  const a = String(pickupPin || '').replace(/\D/g, '');
  const b = String(deliveryPin || '').replace(/\D/g, '');
  if (a.length < 6 || b.length < 6) return 7; // unknown destination: quote the far case
  if (a.slice(0, 3) === b.slice(0, 3)) return 2; // same sorting district
  if (a.slice(0, 2) === b.slice(0, 2)) return 3; // same postal region
  if (a[0] === b[0]) return 5;                   // same zone
  return 7;                                      // across the country
};

/**
 * A response shaped exactly like Shiprocket's serviceability payload, so cheapestCourier() and
 * shiprocketCostsFor() consume it unchanged. `__fallback` marks it for callers that must know.
 */
const fallbackServiceability = (pickupPin, deliveryPin, weight, cod) => {
  const days = estimateDeliveryDays(pickupPin, deliveryPin);
  const etd = new Date();
  etd.setDate(etd.getDate() + days);

  // Our notional cost of shipping this order. Customer-facing delivery charge is decided
  // separately by freeShippingEnabled, exactly as with a live quote.
  const freight = Number(process.env.SHIPPING_FALLBACK_CHARGE);

  return {
    __fallback: true,
    status: 200,
    data: {
      available_courier_companies: [{
        courier_company_id: FALLBACK_COURIER_ID,
        courier_name: FALLBACK_COURIER_NAME,
        freight_charge: Number.isFinite(freight) && freight >= 0 ? freight : 0,
        cod_charges: 0,
        etd: formatEtd(etd),
        estimated_delivery_days: String(days),
        cod: 1,
        is_surface: true
      }]
    }
  };
};

const isFallbackQuote = (serviceResponse) => Boolean(serviceResponse && serviceResponse.__fallback);

module.exports = {
  isShiprocketConfigured,
  estimateDeliveryDays,
  fallbackServiceability,
  isFallbackQuote,
  formatEtd,
  FALLBACK_COURIER_ID,
  FALLBACK_COURIER_NAME
};
