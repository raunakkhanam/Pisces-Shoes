const axios = require('axios');

const RAZORPAY_API = 'https://api.razorpay.com/v1';

const getAuth = () => ({ username: process.env.RAZORPAY_KEY_ID, password: process.env.RAZORPAY_KEY_SECRET });

// These calls run inside the checkout's MongoDB transaction, so a hung one holds write locks and
// a pooled connection until it is answered. axios has no timeout by default: always pass one.
const RZP_TIMEOUT = Number(process.env.RAZORPAY_TIMEOUT_MS) || 20000;
const cfg = (auth) => ({ auth: auth || getAuth(), timeout: RZP_TIMEOUT });

const isRazorpayConfigured = () => Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET);

/**
 * Confirms `paymentId` is an INR payment of `expectedAmount` rupees (±₹1) and makes sure the
 * money is captured. The storefront opens Razorpay Checkout without a server-side order, so a
 * payment can arrive only "authorized" — and Razorpay voids authorized payments after a few
 * days unless they are captured, leaving an order marked Paid with no money behind it.
 * Throws on any mismatch; Razorpay API errors carry `response.data.error.description`.
 */
const verifyAndCapturePayment = async (paymentId, expectedAmount) => {
  const auth = getAuth();
  const { data: payment } = await axios.get(`${RAZORPAY_API}/payments/${paymentId}`, cfg(auth));

  if (!payment || (payment.status !== 'captured' && payment.status !== 'authorized')) {
    throw new Error('Razorpay payment is not captured or authorized.');
  }
  if (payment.currency !== 'INR') {
    throw new Error('Currency mismatch. Only INR is supported.');
  }
  const paidAmountRupees = payment.amount / 100;
  if (Math.abs(paidAmountRupees - expectedAmount) > 1) {
    throw new Error(`Payment amount mismatch. Expected: ₹${expectedAmount}, Paid: ₹${paidAmountRupees}`);
  }

  if (payment.status === 'authorized') {
    try {
      await axios.post(`${RAZORPAY_API}/payments/${paymentId}/capture`, { amount: payment.amount, currency: 'INR' }, cfg(auth));
    } catch (captureErr) {
      // The account's auto-capture may have captured it in the meantime.
      const { data: latest } = await axios.get(`${RAZORPAY_API}/payments/${paymentId}`, cfg(auth));
      if (latest.status !== 'captured') throw captureErr;
    }
  }
  return payment;
};

const getPayment = async (paymentId) => {
  const { data } = await axios.get(`${RAZORPAY_API}/payments/${paymentId}`, cfg());
  return data;
};

/**
 * Refunds whatever is still unrefunded on a captured payment. Returns the refunded amount in
 * rupees, or 0 when there is nothing to refund (not captured, or already fully refunded).
 */
const refundPayment = async (paymentId, notes = {}) => {
  const payment = await getPayment(paymentId);
  const refundable = payment.amount - (payment.amount_refunded || 0);
  if (payment.status !== 'captured' || refundable <= 0) return 0;

  await axios.post(`${RAZORPAY_API}/payments/${paymentId}/refund`, { amount: refundable, notes }, cfg());
  return refundable / 100;
};

module.exports = { isRazorpayConfigured, verifyAndCapturePayment, getPayment, refundPayment };
