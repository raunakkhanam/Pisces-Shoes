// Shiprocket not configured: checkout must still work. The delivery charge/ETD come from a
// server-side distance estimate, the order is marked manual, it is never sent to Shiprocket, and
// the customer is shown no AWB and no courier -- the admin drives the status by hand.

process.env.JWT_SECRET = 'test_user_secret';
process.env.ENV = 'test';
delete process.env.SHIPROCKET_EMAIL;
delete process.env.SHIPROCKET_PASSWORD;
process.env.SHIPROCKET_PICKUP_PINCODE = '282010'; // Agra

const axios = require('axios');
jest.mock('axios');

const {
  isShiprocketConfigured, estimateDeliveryDays, fallbackServiceability, isFallbackQuote
} = require('../utils/shippingFallback');
const { cheapestCourier, shiprocketCostsFor } = require('../utils/shiprocketPayload');

describe('shipping fallback when Shiprocket is unconfigured', () => {
  test('credentials absent is detected', () => {
    expect(isShiprocketConfigured()).toBe(false);
  });

  test('delivery estimate scales with distance from the pickup pincode', () => {
    expect(estimateDeliveryDays('282010', '282005')).toBe(2); // same district
    expect(estimateDeliveryDays('282010', '285001')).toBe(3); // same region
    expect(estimateDeliveryDays('282010', '226001')).toBe(5); // same zone
    expect(estimateDeliveryDays('282010', '560001')).toBe(7); // across country
  });

  test('an unknown/invalid pincode quotes the far case rather than the near one', () => {
    expect(estimateDeliveryDays('282010', '')).toBe(7);
    expect(estimateDeliveryDays('282010', '28')).toBe(7);
  });

  test('checkServiceability returns a quote instead of throwing, and never calls Shiprocket', async () => {
    const shiprocketService = require('../Router/shiprocketService');
    axios.get.mockReset();
    axios.post.mockReset();

    const res = await shiprocketService.checkServiceability('282010', '560001', 0.5, 1);

    expect(isFallbackQuote(res)).toBe(true);
    expect(axios.get).not.toHaveBeenCalled();  // no serviceability call
    expect(axios.post).not.toHaveBeenCalled(); // no login attempt
  });

  test('the quote is shaped so the real checkout helpers consume it unchanged', () => {
    const res = fallbackServiceability('282010', '560001', 0.5, 1);
    const best = cheapestCourier(res.data.available_courier_companies);

    expect(best).not.toBeNull(); // checkout rejects the order when this is null
    expect(best.courier.etd).toMatch(/^[A-Z][a-z]{2} \d{1,2}, \d{4}$/); // Shiprocket's ETD format
    expect(new Date(best.courier.etd).toString()).not.toBe('Invalid Date'); // TrackOrderPage parses it

    const costs = shiprocketCostsFor(best.courier, { isCod: true });
    expect(Number.isFinite(costs.shippingCost)).toBe(true);
    expect(Number.isFinite(costs.shiprocketCodFee)).toBe(true);
  });

  test('the delivery charge comes from the server, never from the client request', () => {
    // Guards the original bug: a failed quote used to fall back to the client-sent charge (0).
    process.env.SHIPPING_FALLBACK_CHARGE = '80';
    const best = cheapestCourier(fallbackServiceability('282010', '560001', 0.5, 1).data.available_courier_companies);
    expect(shiprocketCostsFor(best.courier, { isCod: false }).shippingCost).toBe(80);
    delete process.env.SHIPPING_FALLBACK_CHARGE;
  });

  test('a live quote is not marked as fallback', () => {
    expect(isFallbackQuote({ data: { available_courier_companies: [] } })).toBe(false);
    expect(isFallbackQuote(null)).toBe(false);
  });
});
