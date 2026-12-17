// Regression: every exit from the checkout must return its pooled MongoDB connection.
// Leaked sessions pin connections; at maxPoolSize (20) every query in the process blocks
// forever and the server stops answering without crashing.
jest.mock('../Router/firebaseAdmin', () => ({
  sendNotificationToUser: jest.fn().mockResolvedValue(undefined),
  sendNotificationToAdmins: jest.fn()
}));
jest.mock('../Router/shiprocketService', () => ({
  checkServiceability: jest.fn().mockResolvedValue({ data: { available_courier_companies: [{ courier_company_id: 1, freight_charge: 0, cod_charges: 0, etd: '3 days' }] } }),
  createShiprocketOrder: jest.fn().mockResolvedValue(null),
  parseCityState: () => ({ city: 'Indore', state: 'MP' }),
  trackAWB: jest.fn()
}));
jest.mock('../utils/razorpayService', () => ({
  isRazorpayConfigured: () => true,
  verifyAndCapturePayment: jest.fn().mockResolvedValue({ status: 'captured' }),
  refundPayment: jest.fn().mockResolvedValue(1)
}));

const mongoose = require('mongoose');
const { startTestDb, stopTestDb, clearTestDb } = require('./testDb');
const User = require('../Models/User');
const Product = require('../Models/Product');
const { createOrder } = require('../Controllers/orderController');

jest.setTimeout(120000);

const mockRes = () => {
  const res = {};
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (body) => { res.body = body; return res; };
  return res;
};

// Counts sessions opened vs. ended across a checkout call.
const trackSessions = async (run) => {
  let opened = 0;
  let ended = 0;
  const realStart = mongoose.startSession.bind(mongoose);
  const spy = jest.spyOn(mongoose, 'startSession').mockImplementation(async (...args) => {
    const session = await realStart(...args);
    opened += 1;
    const realEnd = session.endSession.bind(session);
    session.endSession = (...endArgs) => { ended += 1; return realEnd(...endArgs); };
    return session;
  });
  try {
    await run();
  } finally {
    spy.mockRestore();
  }
  return { opened, ended };
};

let counter = 0;
beforeAll(startTestDb);
afterAll(stopTestDb);
beforeEach(clearTestDb);

describe('checkout never leaks a MongoDB session', () => {
  const address = { name: 'A', phone: '9500000001', pincode: '452001', city: 'Indore', state: 'MP', addressLine1: 'X', address: '12 Main Street', type: 'Home' };

  test('early return: missing required fields', async () => {
    counter += 1;
    const user = await User.create({ phone: `96${String(counter).padStart(8, '0')}`, name: 'U', isVerified: true });
    const res = mockRes();
    const { opened, ended } = await trackSessions(() =>
      createOrder({ user, body: { items: [] } }, res)
    );
    expect(res.statusCode).toBe(400);
    expect(opened).toBeGreaterThan(0);
    expect(ended).toBe(opened);
  });

  test('early return: invalid GSTIN', async () => {
    counter += 1;
    const user = await User.create({ phone: `97${String(counter).padStart(8, '0')}`, name: 'U', isVerified: true });
    counter += 1;
    const product = await Product.create({
      name: 'Shoe', category: 'Shoes', sellingPrice: 1000, mrp: 1200, stock: 50, sales: 0,
      article: `ART-L-${counter}-${Date.now()}`, sku: `SKU-L-${counter}-${Date.now()}`,
      shippingSpecs: { weight: 0.5 }, status: 'Approved'
    });
    const res = mockRes();
    const { opened, ended } = await trackSessions(() =>
      createOrder({ user, body: {
        items: [{ productId: product._id.toString(), quantity: 1 }],
        deliveryAddress: address, paymentMethod: 'COD', buyerGstin: 'NOT-A-GSTIN'
      } }, res)
    );
    expect(res.statusCode).toBe(400);
    expect(opened).toBeGreaterThan(0);
    expect(ended).toBe(opened);
  });

  test('failure mid-checkout: product does not exist', async () => {
    counter += 1;
    const user = await User.create({ phone: `98${String(counter).padStart(8, '0')}`, name: 'U', isVerified: true });
    const res = mockRes();
    const { opened, ended } = await trackSessions(() =>
      createOrder({ user, body: {
        items: [{ productId: new mongoose.Types.ObjectId().toString(), quantity: 1 }],
        deliveryAddress: address, paymentMethod: 'COD'
      } }, res)
    );
    expect(res.statusCode).toBeGreaterThanOrEqual(400);
    expect(opened).toBeGreaterThan(0);
    expect(ended).toBe(opened);
  });

  test('successful checkout', async () => {
    counter += 1;
    const user = await User.create({ phone: `99${String(counter).padStart(8, '0')}`, name: 'U', isVerified: true });
    counter += 1;
    const product = await Product.create({
      name: 'Shoe', category: 'Shoes', sellingPrice: 1000, mrp: 1200, stock: 50, sales: 0,
      article: `ART-S-${counter}-${Date.now()}`, sku: `SKU-S-${counter}-${Date.now()}`,
      shippingSpecs: { weight: 0.5 }, status: 'Approved'
    });
    const res = mockRes();
    const { opened, ended } = await trackSessions(() =>
      createOrder({ user, body: {
        items: [{ productId: product._id.toString(), quantity: 1 }],
        deliveryAddress: address, paymentMethod: 'COD'
      } }, res)
    );
    expect(res.statusCode).toBe(201);
    expect(opened).toBeGreaterThan(0);
    expect(ended).toBe(opened);
  });
});
