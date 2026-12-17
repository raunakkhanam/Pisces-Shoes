const Order = require('../Models/Order');
const Cart = require('../Models/Cart');
const Coupon = require('../Models/Coupon');
const Product = require('../Models/Product');
const User = require('../Models/User');
const shiprocketService = require('../Router/shiprocketService');
const mongoose = require('mongoose');
const CouponUsage = require('../Models/CouponUsage');
const { handleOrderCancellationStockAndCoupon, handleOrderCancellationRefunds } = require('../utils/orderHelper');
const walletService = require('../utils/walletService');
const refundPayout = require('../utils/refundPayout');
const { isRazorpayConfigured, verifyAndCapturePayment, refundPayment } = require('../utils/razorpayService');
const { loadShippingDetails, buildShiprocketOrderPayload, cheapestCourier, shiprocketCostsFor } = require('../utils/shiprocketPayload');
const { isFallbackQuote } = require('../utils/shippingFallback');
const { checkoutBillingDetails, applyItemTaxSnapshot, orderDeliveryAddress, issueInvoiceSafely, isDeliveredForInvoice } = require('../utils/invoiceService');

// Resolves the price the customer actually pays for a line (admin selling price, or the
// variation's own selling price) — never the MRP.
const resolveLinePricing = (product, variationSku) => {
  if (!variationSku) {
    return { price: product.sellingPrice, mrp: product.mrp, stock: product.stock };
  }
  const variant = (product.variations || []).find(v => v.sku === variationSku);
  if (!variant) return null;
  return {
    price: (!variant.useDefaultPricing && variant.sellingPrice !== undefined) ? variant.sellingPrice : product.sellingPrice,
    mrp: (!variant.useDefaultPricing && variant.mrp !== undefined) ? variant.mrp : product.mrp,
    stock: variant.stock
  };
};
// A checkout problem caused by the request (bad input, stock, coupon, payment) rather than the
// server, answered with its own 4xx status instead of 500.
const checkoutError = (message, status = 400) => Object.assign(new Error(message), { status });

// Our costs (Shiprocket charges, product cost price) are admin-only — never sent to customers.
const toCustomerOrder = (order) => {
  const o = typeof order.toJSON === 'function' ? order.toJSON() : { ...order };
  delete o.shippingCost;
  delete o.shiprocketCodFee;
  o.items = (o.items || []).map(({ costPrice, ...item }) => item);
  // Invoice: number/date only (the snapshot is rendered server-side), and whether the customer
  // can download it yet (only after delivery).
  o.invoice = o.invoice && o.invoice.number ? { number: o.invoice.number, date: o.invoice.date } : null;
  o.invoiceAvailable = isDeliveredForInvoice(o.status) && (!!o.invoice || !!o.taxDataCapturedAt);
  // Raw courier API payloads are internal: never useful to the app, and they would expose how the
  // order is being fulfilled.
  delete o.shiprocketResponses;
  // Manually fulfilled orders have no carrier behind them. Strip the shipment fields so the app
  // shows the plain status timeline (Pending -> Shipped -> Delivered) and the delivery estimate,
  // with no courier panel and no tracking number. TrackOrderPage already renders that block only
  // when awbCode is present, so removing it hides the section rather than emptying it.
  if (o.fulfillmentMode === 'manual') {
    delete o.awbCode;
    delete o.courierName;
    delete o.courierId;
    delete o.courierSelection;
    delete o.awbHistory;
    delete o.shiprocketOrderId;
    delete o.shipmentId;
  }
  delete o.fulfillmentMode;
  return o;
};

// One checkout attempt. A write conflict with another checkout of the same product answers
// 503 CHECKOUT_BUSY after rolling everything back; createOrder retries those.
const createOrderAttempt = async (req, res) => {
  let decrementedProducts = [];
  let couponUsageIncremented = false;
  let couponCodeClean = null;
  
  const session = await mongoose.startSession();
  let transactionActive = false;
  // Compensation steps registered by walletService, replayed only on the non-transactional path
  const walletUndo = [];

  try {
    // The client's `total` is not used: the payable amount is always recalculated below (and can
    // legitimately be ₹0, e.g. when the prepaid discount or wallet covers everything).
    const { items, deliveryAddress, paymentMethod, paymentId, couponCode, etd, redeemWallet, redeemReferralCoins, redeemRefundWallet } = req.body;

    if (!items || items.length === 0 || !deliveryAddress || !paymentMethod) {
      return res.status(400).json({ success: false, message: 'Please provide all required fields' });
    }

    // Optional GSTIN for a B2B tax invoice: rejected up front if invalid, never silently dropped.
    const billing = checkoutBillingDetails(req.body);
    if (billing.error) {
      return res.status(400).json({ success: false, message: billing.error });
    }

    // Try starting transaction (if replica set supports it)
    try {
      session.startTransaction();
      transactionActive = true;
    } catch (txErr) {
      console.warn('MongoDB transactions not supported by deployment. Falling back to non-transactional execution.');
    }

    const sessionOpt = transactionActive ? { session } : {};

    // 1. Fetch line items from database to verify and retrieve actual prices
    const productIds = items.map(item => item.productId);
    const products = await Product.find({ _id: { $in: productIds } }, null, sessionOpt);
    const productMap = {};
    products.forEach(p => {
      productMap[p._id.toString()] = p;
    });

    let calculatedSubtotal = 0;
    let totalOrderWeight = 0;
    const validatedItems = [];

    for (const item of items) {
      const product = productMap[item.productId];
      if (!product) {
        throw checkoutError(`Product "${item.name}" not found.`, 400);
      }
      if (product.status !== 'Approved') {
        throw checkoutError(`"${product.name}" is not available for purchase.`, 400);
      }
      // A negative/fractional quantity would pass the `stock >= qty` guard, add stock back and
      // lower the order total.
      const qty = item.quantity === undefined || item.quantity === null ? 1 : Number(item.quantity);
      if (!Number.isInteger(qty) || qty < 1) {
        throw checkoutError(`Invalid quantity for "${product.name}".`, 400);
      }
      // A variant product is sold (and stocked) per variant; `stock` is only their total.
      if (!item.variationSku && product.variations && product.variations.length > 0) {
        throw checkoutError(`Please select a size/colour for "${product.name}".`, 400);
      }

      const pricing = resolveLinePricing(product, item.variationSku);
      if (!pricing) {
        throw checkoutError(`Variation "${item.variationSku}" of "${product.name}" not found.`, 400);
      }
      const itemPrice = pricing.price;
      const itemMrp = pricing.mrp;

      calculatedSubtotal += itemPrice * qty;
      const productWeight = (product.shippingSpecs && product.shippingSpecs.weight) ? product.shippingSpecs.weight : 0.5;
      totalOrderWeight += (productWeight * qty);

      validatedItems.push({
        productId: item.productId,
        name: product.name,
        price: itemPrice,
        mrp: itemMrp,
        quantity: qty,
        image: item.image || (product.images && product.images[0]) || '',
        variationSku: item.variationSku || null,
        article: product.article || null,
        attributes: item.attributes || {},
        costPrice: product.costPrice != null ? product.costPrice : null
      });
    }

    // Delivery charge — always from Shiprocket's live quote, never from the app's request (a
    // failed quote used to fall back to the client value, i.e. free delivery). Fetched before any
    // stock write, so this network call doesn't hold the products' rows locked in the transaction.
    let serviceResponse;
    try {
      const pickupPincode = process.env.SHIPROCKET_PICKUP_PINCODE || '201301';
      serviceResponse = await shiprocketService.checkServiceability(
        pickupPincode,
        deliveryAddress.pincode,
        totalOrderWeight || 0.5,
        paymentMethod === 'COD' ? 1 : 0
      );
    } catch (svcErr) {
      console.error('Serviceability check failed during price calculation:', svcErr.message);
      throw checkoutError('We could not calculate the delivery charge right now. Please try again in a few minutes.', 503);
    }
    const bestCourier = cheapestCourier(serviceResponse?.data?.available_courier_companies);
    if (!bestCourier) {
      throw checkoutError(`Sorry, delivery is not available to pincode ${deliveryAddress.pincode}${paymentMethod === 'COD' ? ' with Cash on Delivery' : ''}.`, 400);
    }

    // 2. Verify and decrement stock atomically
    for (const item of validatedItems) {
      let result;
      if (item.variationSku) {
        result = await Product.findOneAndUpdate(
          {
            _id: item.productId,
            variations: {
              $elemMatch: { sku: item.variationSku, stock: { $gte: item.quantity } }
            }
          },
          {
            $inc: {
              'variations.$.stock': -item.quantity,
              stock: -item.quantity,
              sales: item.quantity
            }
          },
          { new: true, ...sessionOpt }
        );
      } else {
        result = await Product.findOneAndUpdate(
          { 
            _id: item.productId, 
            stock: { $gte: item.quantity } 
          },
          { 
            $inc: { 
              stock: -item.quantity, 
              sales: item.quantity 
            } 
          },
          { new: true, ...sessionOpt }
        );
      }
      if (!result) {
        throw checkoutError(`"${item.name}" is out of stock or does not have enough quantity.`, 409);
      }
      decrementedProducts.push({ 
        productId: item.productId, 
        quantity: item.quantity,
        variationSku: item.variationSku || null
      });
    }

    // 3. Validate Coupon
    let discountAmount = 0;
    if (couponCode) {
      couponCodeClean = couponCode.toUpperCase().trim();
      const coupon = await Coupon.findOneAndUpdate(
        {
          code: couponCodeClean,
          status: 'Active',
          expiry: { $gt: new Date() },
          $expr: { $lt: ['$usage', '$usageLimit'] }
        },
        { $inc: { usage: 1 } },
        { new: true, ...sessionOpt }
      );
      if (!coupon) {
        throw checkoutError('Invalid, expired, or fully used coupon.', 400);
      }
      couponUsageIncremented = true;

      // Enforce per-user coupon limit (Atomic check & increment to prevent race condition)
      await CouponUsage.findOneAndUpdate(
        { couponId: coupon._id, userId: req.user._id },
        { $setOnInsert: { usageCount: 0 } },
        { upsert: true, new: true, ...sessionOpt }
      );

      const updatedUsage = await CouponUsage.findOneAndUpdate(
        { 
          couponId: coupon._id, 
          userId: req.user._id,
          usageCount: { $lt: coupon.perUserLimit || 1 }
        },
        { $inc: { usageCount: 1 } },
        { new: true, ...sessionOpt }
      );

      if (!updatedUsage) {
        throw checkoutError('You have already used this coupon.', 400);
      }

      // Apply discount based on coupon rules (min amount or min quantity)
      const totalQuantity = validatedItems.reduce((sum, item) => sum + (Number(item.quantity) || 0), 0);
      const conditionError = Coupon.getConditionError(coupon, calculatedSubtotal, totalQuantity);
      if (!conditionError) {
        if (coupon.type === 'Percentage') {
          discountAmount = Math.round((calculatedSubtotal * coupon.value) / 100);
          if (coupon.maxDiscount && discountAmount > coupon.maxDiscount) {
            discountAmount = coupon.maxDiscount;
          }
        } else if (coupon.type === 'Fixed' || coupon.type === 'Fixed Amount') {
          discountAmount = coupon.value;
        }
        discountAmount = Math.min(discountAmount, calculatedSubtotal);
      } else {
        throw checkoutError(conditionError, 400);
      }
    }

    // 4. Calculate platform fee (no GST is charged on orders)
    const SystemConfig = require('../Models/SystemConfig');
    const systemConfig = await SystemConfig.findOne({}, null, sessionOpt);
    // GST invoice data: each line's HSN / rate override as of checkout
    validatedItems.forEach(item => applyItemTaxSnapshot(item, productMap[item.productId], systemConfig));
    const platformCommission = systemConfig && systemConfig.commission !== undefined ? systemConfig.commission : 15;
    const gstAmount = 0;

    // Free Shipping for Customers (Admin setting, on by default): the customer is billed ₹0 for
    // delivery and Shiprocket's freight is our expense (recorded below as shippingCost).
    const freeShipping = !systemConfig || systemConfig.freeShippingEnabled !== false;
    const calculatedDeliveryCharge = freeShipping ? 0 : bestCourier.charge;

    const isCodChargeEnabled = systemConfig && systemConfig.codChargeEnabled !== undefined ? systemConfig.codChargeEnabled : true;
    const codChargeAmount = systemConfig && systemConfig.codChargeAmount !== undefined ? systemConfig.codChargeAmount : 150;
    const isPrepaidDiscountEnabled = systemConfig && systemConfig.prepaidDiscountEnabled !== undefined ? systemConfig.prepaidDiscountEnabled : true;
    const prepaidDiscountAmount = systemConfig && systemConfig.prepaidDiscountAmount !== undefined ? systemConfig.prepaidDiscountAmount : 100;

    const codCharge = (isCodChargeEnabled && paymentMethod === 'COD') ? codChargeAmount : 0;
    const prepaidDiscount = (isPrepaidDiscountEnabled && paymentMethod === 'Online') ? prepaidDiscountAmount : 0;

    const finalCalculatedTotal = Math.max(0, calculatedSubtotal - discountAmount + gstAmount + platformCommission + calculatedDeliveryCharge + codCharge - prepaidDiscount);

    const newOrderId = new mongoose.Types.ObjectId();

    // Reward/redemption basis: the product selling value only (selling price x qty) —
    // excludes GST, delivery, platform fee and COD charges. Calculated in integer paise.
    const walletConfig = await walletService.getWalletConfig(sessionOpt);
    const eligibleProductValue = walletService.calculateEligibleProductValue(validatedItems);
    const rewardCoinsExpected = walletService.calculateOrderRewardCoins(eligibleProductValue, walletConfig);

    // Single combined wallet: redeem up to walletRedemptionPercentage% of the eligible
    // product value (and never more than the spendable, unlocked balance). `redeemReferralCoins`
    // is accepted from older app builds as an alias for the same single wallet.
    let walletUsedAmount = 0;
    if (redeemWallet || redeemReferralCoins) {
      const redemption = await walletService.redeemForOrder({
        userId: req.user._id,
        orderId: newOrderId,
        eligibleProductValue,
        payableTotal: finalCalculatedTotal
      }, { sessionOpt, session: transactionActive ? session : null, undo: walletUndo });
      walletUsedAmount = redemption.amount;
    }

    // Refund Wallet (actual money, separate from coins): no % limit — up to 100% of the
    // balance, capped only by what is still payable after the coins.
    let refundWalletUsedAmount = 0;
    if (redeemRefundWallet) {
      const refundUse = await walletService.useRefundWalletForOrder({
        userId: req.user._id,
        orderId: newOrderId,
        payableTotal: walletService.roundMoney(Math.max(0, finalCalculatedTotal - walletUsedAmount))
      }, { sessionOpt, session: transactionActive ? session : null, undo: walletUndo });
      refundWalletUsedAmount = refundUse.amount;
    }

    const finalPayableTotal = walletService.roundMoney(Math.max(0, finalCalculatedTotal - walletUsedAmount - refundWalletUsedAmount));

    // Shiprocket's charges to us for this shipment (expense tracking only). Its COD fee applies
    // only when the courier actually collects cash — a COD order fully paid by wallet ships as Prepaid.
    const shiprocketCosts = shiprocketCostsFor(bestCourier.courier, { isCod: paymentMethod === 'COD' && finalPayableTotal > 0 });

    // 6. Verify Razorpay payment if paymentMethod is Online. Nothing left to pay (prepaid
    // discount / wallet cover the total) needs no payment, but a payment that was made is checked.
    if (paymentMethod === 'Online' && (finalPayableTotal > 0 || paymentId)) {
      if (isRazorpayConfigured()) {
        if (!paymentId) {
          throw checkoutError('Payment ID is required for Online payments.', 400);
        }

        try {
          await verifyAndCapturePayment(paymentId, finalPayableTotal);
        } catch (paymentErr) {
          console.error('Razorpay verification error:', paymentErr.response?.data || paymentErr.message);
          throw checkoutError(`Payment verification failed: ${paymentErr.response?.data?.error?.description || paymentErr.message}`, 400);
        }
      } else {
        console.warn('RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET not set in environment. Bypassing live verification.');
        if (process.env.ENV === 'production') {
          throw new Error('Razorpay keys not configured on server.');
        }
      }
    }

    // 7. Create the Order
    const orderData = {
      _id: newOrderId,
      userId: req.user._id,
      items: validatedItems,
      subtotal: calculatedSubtotal,
      discountAmount,
      gstAmount,
      platformCommission,
      total: finalPayableTotal,
      walletUsed: walletUsedAmount,
      refundWalletUsed: refundWalletUsedAmount,
      eligibleProductValue,
      rewardCoinsExpected,
      deliveryAddress: orderDeliveryAddress(deliveryAddress),
      buyerGstin: billing.buyerGstin,
      buyerBusinessName: billing.buyerBusinessName,
      taxDataCapturedAt: new Date(),
      paymentMethod,
      paymentStatus: paymentMethod === 'Online' ? 'Paid' : 'Pending',
      status: 'Pending',
      couponCode: couponCodeClean || null,
      deliveryCharge: calculatedDeliveryCharge,
      codCharge,
      prepaidDiscount,
      shippingCost: shiprocketCosts.shippingCost,
      shiprocketCodFee: shiprocketCosts.shiprocketCodFee,
      etd: etd || '',
      fulfillmentMode: isFallbackQuote(serviceResponse) ? 'manual' : 'shiprocket'
    };
    if (paymentId) {
      orderData.paymentId = paymentId;
    }

    const orderDocs = await Order.create([orderData], sessionOpt);
    const order = orderDocs[0];

    // CouponUsage already incremented atomically during validation

    // Commit transaction if active
    if (transactionActive) {
      await session.commitTransaction();
      transactionActive = false;
    }
    // The session is closed by the `finally` at the end of this function, on every path.

    // Keep the quote the customer was charged from, and the delivery estimate they were shown.
    // Recorded before any Shiprocket call so a booking failure can never lose the ETD — the
    // customer is promised a delivery date at checkout either way. The delivery charge itself is
    // not touched here: it is already part of the order total the customer agreed to.
    order.shiprocketResponses.push({ type: 'SERVICEABILITY', data: serviceResponse });
    if (bestCourier.courier.etd) {
      order.etd = bestCourier.courier.etd;
    }

    // Send order to Shiprocket (outside database transaction to avoid locking write rows during
    // network call). Skipped entirely for manually fulfilled orders — there is no account to
    // book against, and the admin moves these through the statuses by hand.
    if (order.fulfillmentMode !== 'manual') {
      try {
        const user = await User.findById(req.user._id);
        const shipping = await loadShippingDetails(order.items);
        // Built from the saved order: COD amount = order.total (after coins / Refund Wallet).
        const shiprocketOrderData = buildShiprocketOrderPayload(order, user, { ...shipping, weight: totalOrderWeight });

        const srResponse = await shiprocketService.createShiprocketOrder(shiprocketOrderData);

        if (srResponse) {
          order.shiprocketResponses.push({ type: 'CREATE_ORDER', data: srResponse });
          if (srResponse.order_id) {
            order.shiprocketOrderId = srResponse.order_id;
            order.shipmentId = srResponse.shipment_id;
          }
        }
      } catch (srError) {
        console.error('Shiprocket order creation failed, will need manual sync:', srError.message);
      }
    }

    try {
      await order.save();
    } catch (saveErr) {
      console.error('Failed to save shipping details on order:', saveErr.message);
    }

    // Clear user cart
    const cart = await Cart.findOne({ userId: req.user._id });
    if (cart) {
      cart.items = [];
      await cart.save();
    }

    // Send push notification to Admins outside app
    try {
      const { sendNotificationToAdmins } = require('../Router/firebaseAdmin');
      const orderShortId = order._id.toString().slice(-6).toUpperCase();
      sendNotificationToAdmins({
        title: '🛍️ New Order Received!',
        body: `Order #${orderShortId} placed by ${deliveryAddress.name || 'Customer'} for ₹${finalPayableTotal}.`,
        data: {
          url: '/orders',
          orderId: order._id.toString(),
          type: 'NEW_ORDER'
        }
      });
    } catch (notifErr) {
      console.error('Failed to notify admins of new order:', notifErr.message);
    }

    res.status(201).json({ success: true, message: 'Order placed successfully', order: toCustomerOrder(order) });
  } catch (error) {
    console.error("Error creating order:", error);

    if (transactionActive) {
      await session.abortTransaction();
      // The `finally` below ends the session: it is the single owner, so every exit path
      // (including the early validation returns) gives its pooled connection back.
    } else {
      // Fallback manual rollback for standalone Mongo DBs
      for (const rolledBack of decrementedProducts) {
        if (rolledBack.variationSku) {
          await Product.findOneAndUpdate(
            { _id: rolledBack.productId, 'variations.sku': rolledBack.variationSku },
            { 
              $inc: { 
                'variations.$.stock': rolledBack.quantity,
                stock: rolledBack.quantity,
                sales: -rolledBack.quantity
              } 
            }
          );
        } else {
          await Product.findByIdAndUpdate(rolledBack.productId, {
            $inc: { 
              stock: rolledBack.quantity, 
              sales: -rolledBack.quantity 
            }
          });
        }
      }

      if (couponUsageIncremented && couponCodeClean) {
        await Coupon.findOneAndUpdate(
          { code: couponCodeClean },
          { $inc: { usage: -1 } }
        );
        // Also rollback CouponUsage for this user
        const coupon = await Coupon.findOne({ code: couponCodeClean });
        if (coupon) {
          await CouponUsage.findOneAndUpdate(
            { couponId: coupon._id, userId: req.user._id },
            { $inc: { usageCount: -1 } }
          );
        }
      }
      // Undo the wallet redemption (balance + its ledger entry) for this failed checkout
      for (const undoStep of [...walletUndo].reverse()) {
        try {
          await undoStep();
        } catch (undoErr) {
          console.error('CRITICAL: failed to roll back wallet redemption after checkout failure. Manual reconciliation required.', undoErr);
        }
      }
    }

    let status = error.status || 500;
    if (error.name === 'ValidationError' || error.name === 'CastError') status = 400;
    if (error.code === 11000 && error.keyPattern && error.keyPattern.paymentId) {
      // An order for this payment already exists (double submit, or the Razorpay webhook got there first)
      return res.status(409).json({ success: false, code: 'PAYMENT_ALREADY_USED', message: 'This payment has already been used for another order.' });
    }
    // Two checkouts writing the same product at once: safe to retry, so don't report it as a crash
    if (error.errorLabels?.includes?.('TransientTransactionError') || (error.hasErrorLabel && error.hasErrorLabel('TransientTransactionError'))) {
      return res.status(503).json({ success: false, code: 'CHECKOUT_BUSY', message: 'Many people are ordering right now. Please try again.' });
    }
    res.status(status).json({ success: false, message: error.message });
  } finally {
    // Every exit from this function must give its pooled connection back. The early validation
    // returns and the non-transactional rollback path used to leak a session each; ~20 of those
    // (maxPoolSize) and every query in the process blocks forever, so the server stops answering
    // without crashing. endSession() is idempotent, so the paths that already closed are fine.
    try {
      if (session.inTransaction()) await session.abortTransaction();
    } catch (abortErr) {
      console.error('Could not abort checkout transaction during cleanup:', abortErr.message);
    }
    session.endSession();
  }
};

const MAX_CHECKOUT_ATTEMPTS = 8;

// @desc    Create a new order
// @route   POST /api/orders
// @access  Private
// Concurrent checkouts of the same product collide inside their MongoDB transactions; the loser
// is rolled back and retried here, so a busy product doesn't fail orders while stock remains.
// Re-running is safe: payment verification accepts an already-captured payment.
exports.createOrder = async (req, res) => {
  for (let attempt = 1; ; attempt++) {
    const result = {};
    await createOrderAttempt(req, {
      status(code) { result.statusCode = code; return this; },
      json(body) { result.body = body; return this; }
    });

    const busy = result.statusCode === 503 && result.body?.code === 'CHECKOUT_BUSY';
    if (busy && attempt < MAX_CHECKOUT_ATTEMPTS) {
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt + Math.random() * 80));
      continue;
    }
    if (result.statusCode >= 400 && result.statusCode < 500) {
      await refundRejectedPayment(req, result.body);
    }
    return res.status(result.statusCode).json(result.body);
  }
};

// Razorpay auto-captures payments, so the customer's money is already taken when the order is
// sent. When the order is rejected for good (4xx: stock, coupon, amount...), give it back —
// unless this payment does belong to an order (double submit, or the webhook created it).
// 5xx answers are not refunded: the app keeps the payment and retries the same order.
const refundRejectedPayment = async (req, body) => {
  const { paymentMethod, paymentId } = req.body || {};
  if (paymentMethod !== 'Online' || !paymentId || typeof paymentId !== 'string' || !isRazorpayConfigured()) return;
  if (body?.code === 'PAYMENT_ALREADY_USED') return;

  try {
    if (await Order.exists({ paymentId })) return;
    const refunded = await refundPayment(paymentId, { reason: 'Order rejected at checkout', userId: String(req.user._id) });
    if (refunded > 0) {
      console.log(`💸 Refunded ₹${refunded} of payment ${paymentId}: order rejected (${body?.message})`);
      body.paymentRefunded = true;
      body.message = `${body.message} Your payment of ₹${refunded} has been refunded and will reach your account in 5-7 working days.`;
    }
  } catch (refundErr) {
    console.error(`CRITICAL: could not refund payment ${paymentId} of a rejected order. Refund it manually from the Razorpay dashboard.`,
      refundErr.response?.data || refundErr.message);
  }
};

// @desc    Wallet redemption + reward preview for the checkout screen (backend-calculated)
// @route   POST /api/orders/wallet-preview   body: { items: [{ productId, variationSku, quantity }], payableTotal? }
// @access  Private
exports.getWalletPreview = async (req, res) => {
  try {
    const { items, payableTotal } = req.body || {}; // payableTotal: order total before any wallet use
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, message: 'items are required' });
    }

    const products = await Product.find({ _id: { $in: items.map(i => i.productId) } }, 'sellingPrice mrp stock variations').lean();
    const productMap = new Map(products.map(p => [p._id.toString(), p]));

    const pricedItems = [];
    for (const item of items) {
      const product = productMap.get(String(item.productId));
      const pricing = product && resolveLinePricing(product, item.variationSku);
      if (!pricing) continue;
      pricedItems.push({ price: pricing.price, quantity: Math.max(1, Math.floor(Number(item.quantity) || 1)) });
    }

    const eligibleProductValue = walletService.calculateEligibleProductValue(pricedItems);
    const payable = payableTotal !== undefined && payableTotal !== null && Number.isFinite(Number(payableTotal)) ? Number(payableTotal) : null;
    const preview = await walletService.getRedemptionPreview(req.user._id, { eligibleProductValue, payableTotal: payable });

    res.status(200).json({ success: true, ...preview });
  } catch (error) {
    console.error('Wallet preview error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Get logged in user's orders (with pagination)
// @route   GET /api/orders
// @access  Private
exports.getUserOrders = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, parseInt(req.query.limit) || 20);
    const skip = (page - 1) * limit;

    const [orders, total] = await Promise.all([
      Order.find({ userId: req.user._id })
        .select('-invoice.data')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Order.countDocuments({ userId: req.user._id })
    ]);

    res.status(200).json({ 
      success: true, 
      count: orders.length, 
      total,
      page,
      pages: Math.ceil(total / limit),
      orders: orders.map(toCustomerOrder)
    });
  } catch (error) {
    console.error("Error fetching orders:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Get all orders (Admin only, with pagination)
// @route   GET /api/orders/admin/all
// @access  Private/Admin
exports.getAllOrders = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page) || 1);
    const limit = Math.min(100, parseInt(req.query.limit) || 20);
    const skip = (page - 1) * limit;

    // Filters run on the server so they cover every order, not just the loaded page.
    const match = {};
    if (req.query.status && req.query.status !== 'All') match.status = String(req.query.status);
    const search = String(req.query.search || '').trim();
    if (search) {
      const rx = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const User = require('../Models/User');
      const users = await User.find({ $or: [{ name: new RegExp(rx, 'i') }, { email: new RegExp(rx, 'i') }, { phone: new RegExp(rx, 'i') }] })
        .select('_id').limit(500).lean();
      match.$or = [
        { $expr: { $regexMatch: { input: { $toString: '$_id' }, regex: rx, options: 'i' } } },
        { userId: { $in: users.map(u => u._id) } }
      ];
    }

    const [orders, total, statusStats] = await Promise.all([
      Order.find(match)
        .select('-invoice.data')
        .populate('userId', 'name email phone')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Order.countDocuments(match),
      // Header cards and tab counts: across ALL orders
      Order.aggregate([{ $group: { _id: '$status', count: { $sum: 1 }, total: { $sum: { $ifNull: ['$total', 0] } } } }])
    ]);

    const statusCounts = {};
    let allCount = 0; let totalSales = 0;
    statusStats.forEach(s => {
      statusCounts[s._id] = s.count;
      allCount += s.count;
      if (s._id !== 'Cancelled') totalSales += s.total;
    });
    statusCounts.All = allCount;

    res.status(200).json({ 
      success: true, 
      count: orders.length, 
      total,
      page,
      pages: Math.max(1, Math.ceil(total / limit)),
      orders,
      stats: {
        totalSales: Math.round(totalSales * 100) / 100,
        pending: statusCounts.Pending || 0,
        inTransit: (statusCounts.Shipped || 0) + (statusCounts['Out for Delivery'] || 0),
        cancelled: statusCounts.Cancelled || 0,
        statusCounts
      }
    });
  } catch (error) {
    console.error("Error fetching all orders for admin:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Update order status (Admin only)
// @route   PUT /api/orders/admin/:id/status
// @access  Private/Admin
exports.updateOrderStatus = async (req, res) => {
  try {
    const { status, paymentStatus } = req.body;
    const order = await Order.findById(req.params.id);

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const previousStatus = order.status;
    const targetStatus = status || order.status;
    const targetPaymentStatus = paymentStatus || order.paymentStatus;

    // Prevent processing unpaid/failed Online orders
    const advancedStatuses = ['Processing', 'Shipped', 'Out for Delivery', 'Delivered'];
    if (order.paymentMethod === 'Online' && advancedStatuses.includes(targetStatus)) {
      if (targetPaymentStatus === 'Pending') {
        return res.status(400).json({
          success: false,
          message: `Cannot change status to '${targetStatus}' because online payment is still Pending.`
        });
      }
      if (targetPaymentStatus === 'Failed') {
        return res.status(400).json({
          success: false,
          message: `Cannot change status to '${targetStatus}' because online payment Failed.`
        });
      }
    }

    // Generic fallback for COD Delivered/Failed
    if (targetStatus === 'Delivered' && targetPaymentStatus === 'Failed') {
      return res.status(400).json({
        success: false,
        message: 'Cannot have order status as Delivered when payment status is Failed.'
      });
    }

    if (status && status !== order.status) {
      const validTransitions = {
        'Pending': ['Processing', 'Cancelled'],
        'Processing': ['Shipped', 'Cancelled'],
        'Shipped': ['Out for Delivery', 'Cancelled'],
        'Out for Delivery': ['Delivered', 'Cancelled'],
        'Delivered': ['Return Requested', 'Refunded', 'Partially Refunded', 'Exchange Requested'],
        // Once a ReturnRequest exists ('Return Requested'), the refund MUST go through the
        // dedicated /returns/admin/:id/status endpoint (returnController.updateReturnStatus),
        // which restores stock for the specific returned items and processes the tracked
        // refundAmount atomically. Allowing 'Refunded'/'Partially Refunded' here would let an
        // admin bypass that per-item accounting via this generic endpoint (money/coins refunded,
        // stock and shipment left untouched). Only 'Cancelled' remains available here.
        'Return Requested': ['Cancelled'],
        'Cancelled': [],
        'Refunded': [],
        'Partially Refunded': [],
        // Exchange FSM
        'Exchange Requested': ['Exchange Approved', 'Exchange Rejected'],
        'Exchange Approved': ['Pickup Scheduled', 'Exchange Cancelled', 'Exchange Failed', 'Manual Review'],
        'Pickup Scheduled': ['Old Item Picked Up', 'Exchange Failed', 'Manual Review'],
        'Old Item Picked Up': ['Replacement Dispatched', 'Exchange Failed', 'Manual Review'],
        'Replacement Dispatched': ['Exchange Completed', 'Exchange Failed', 'Manual Review'],
        'Exchange Completed': [],
        'Exchange Rejected': [],
        'Exchange Cancelled': [],
        'Exchange Failed': ['Manual Review'],
        'Manual Review': ['Exchange Approved', 'Exchange Cancelled', 'Exchange Failed', 'Exchange Completed']
      };

      const allowed = validTransitions[order.status];
      if (!allowed || !allowed.includes(status)) {
        return res.status(400).json({
          success: false,
          message: `Cannot transition order status from '${order.status}' to '${status}'.`
        });
      }
    }

    if (status === 'Cancelled' && order.status !== 'Cancelled') {
      // Stock/coupon restore and reward clawback happen atomically together inside
      // handleOrderCancellationRefunds. Redeemed coins are non-returnable and not restored.
      await handleOrderCancellationRefunds(order);
    }

    // A full refund set directly through this generic endpoint (bypassing the dedicated
    // returns flow) must still claw back the order's locked reward coins and process the
    // payment refund. We deliberately do
    // NOT do this for 'Partially Refunded' here: that status has no tracked partial amount at
    // this endpoint (unlike the dedicated return flow, which tracks per-item quantities and an
    // explicit refundAmount), so applying the full-order refund logic would over-refund. We
    // also skip stock restoration here — a generic status change isn't necessarily a physical
    // return of goods.
    if (status === 'Refunded' && order.status !== 'Refunded') {
      await handleOrderCancellationRefunds(order, { restoreStock: false });
    }

    if (status && status !== order.status) {
      try {
        const Notification = require('../Models/Notification');
        const { sendNotificationToUser } = require('../Router/firebaseAdmin');

        const title = `Order Status: ${status}`;
        const body = `Your order #${order._id.toString().substring(order._id.toString().length - 6).toUpperCase()} is now ${status}.`;

        const newNotification = new Notification({
          title,
          body,
          target: 'Selected Users',
          targetUserIds: [order.userId],
          status: 'Delivered',
          sentAt: new Date()
        });
        await newNotification.save();

        // Trigger push notification asynchronously
        sendNotificationToUser(order.userId, { title, body }).catch(e => console.error('Push notification failed:', e));
      } catch (notifErr) {
        console.error('Error creating order notification:', notifErr);
      }
    }

    if (status) {
      order.status = status;
      if (status === 'Delivered') {
        order.paymentStatus = 'Paid';
      }
      if (status !== previousStatus) {
        order.trackingHistory = order.trackingHistory || [];
        order.trackingHistory.push({
          status,
          timestamp: new Date(),
          activity: `Order status updated to ${status}`
        });
      }
    }
    if (paymentStatus && status !== 'Delivered') {
      order.paymentStatus = paymentStatus;
    }

    await order.save();

    // Manual fulfilment path: same idempotent reward crediting as the Shiprocket webhook/sync
    // (customer's locked order reward + referrer's per-order referral reward).
    if (order.status === 'Delivered') {
      await walletService.processDeliveredOrderRewards(order._id);
    }

    // GST invoice is issued at dispatch (Shipped), or on delivery if it was missed then.
    if (status && status !== previousStatus && ['Shipped', 'Out for Delivery', 'Delivered'].includes(order.status)) {
      const issued = await issueInvoiceSafely(order._id);
      if (issued) order.invoice = issued.order.invoice;
    }

    res.status(200).json({ success: true, message: 'Order status updated successfully', order });
  } catch (error) {
    console.error("Error updating order status:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Get single order by ID
exports.getUserOrderById = async (req, res) => {
  try {
    const { id } = req.params;
    let order = null;

    if (mongoose.Types.ObjectId.isValid(id)) {
      order = await Order.findById(id);
    }

    // Fallback: match by short ID suffix from user's orders
    if (!order && id) {
      const userOrders = await Order.find({ userId: req.user._id });
      order = userOrders.find(o => 
        o._id.toString().toUpperCase().endsWith(id.toUpperCase()) ||
        (o.orderId && o.orderId.toUpperCase().includes(id.toUpperCase()))
      );
    }

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    if (order.userId.toString() !== req.user._id.toString()) {
      return res.status(401).json({ success: false, message: 'Not authorized to view this order' });
    }
    res.status(200).json({ success: true, order: toCustomerOrder(order) });
  } catch (error) {
    console.error("Error fetching order:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Get single order by ID (Admin)
// @route   GET /api/orders/admin/:id
// @access  Private/Admin
exports.getAdminOrderById = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id)
      .populate('userId', 'name email phone');
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }
    // Attach the product-level SKU/article so admins can identify the exact item
    // (variationSku is only set for variant products; older orders may lack article).
    const products = await Product.find({ _id: { $in: order.items.map(i => i.productId) } })
      .select('sku article').lean();
    const productById = new Map(products.map(p => [p._id.toString(), p]));
    const orderObj = order.toObject({ flattenMaps: true });
    orderObj.items = orderObj.items.map(item => {
      const p = productById.get(String(item.productId));
      return { ...item, productSku: p?.sku || null, article: item.article || p?.article || null };
    });
    res.status(200).json({ success: true, order: orderObj });
  } catch (error) {
    console.error("Error fetching order for admin:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Track order by ID (Public)
// @route   GET /api/orders/track/:id
// @access  Public
exports.trackOrderById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(400).json({ success: false, message: 'Invalid Order ID format' });
    }

    // 1. Get token from authorization header
    let token;
    if (req.headers.authorization && req.headers.authorization.startsWith('Bearer')) {
      token = req.headers.authorization.split(' ')[1];
    }

    if (!token) {
      return res.status(401).json({ success: false, message: 'Not authorized, token missing' });
    }

    const jwt = require('jsonwebtoken');

    // 2. Verify token
    let decoded;
    let isAdmin = false;
    let isUser = false;

    // Try admin secret first
    try {
      const adminSecret = process.env.JWT_ADMIN_SECRET || (process.env.JWT_SECRET ? process.env.JWT_SECRET + '_admin_secret_fallback' : 'admin_default_super_secret_key_1298471298');
      decoded = jwt.verify(token, adminSecret);
      if (decoded.aud === 'admin') {
        isAdmin = true;
      }
    } catch (err) {
      // Not admin, try user secret
    }

    if (!isAdmin) {
      try {
        decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded.aud === 'user') {
          isUser = true;
        }
      } catch (err) {
        return res.status(401).json({ success: false, message: 'Not authorized, invalid token' });
      }
    }

    if (!isAdmin && !isUser) {
      return res.status(401).json({ success: false, message: 'Not authorized, invalid token audience' });
    }

    // 3. Find order
    const order = await Order.findById(id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // 4. If user, verify ownership
    if (isUser && order.userId.toString() !== decoded.id) {
      return res.status(403).json({ success: false, message: 'Not authorized to view this order' });
    }

    // Sanitize order data to avoid exposing sensitive customer info publicly
    const sanitizedOrder = {
      _id: order._id,
      status: order.status,
      etd: order.etd,
      paymentMethod: order.paymentMethod,
      paymentStatus: order.paymentStatus,
      items: order.items.map(item => ({
        productId: item.productId,
        name: item.name,
        quantity: item.quantity,
        price: item.price,
        image: item.image
      })),
      trackingHistory: order.trackingHistory || [],
      createdAt: order.createdAt,
      awbCode: order.awbCode
    };

    res.status(200).json({ success: true, order: sanitizedOrder });
  } catch (error) {
    console.error("Error tracking order:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Delete order (Admin only)
// @route   DELETE /api/orders/admin/:id
// @access  Private/Admin
exports.deleteOrder = async (req, res) => {
  try {
    // Orders imported from the old site keep their text ids (e.g. "ORD-OTOLNE"), which can't be
    // cast to an ObjectId. They were never placed here (no stock/coupon/Shiprocket of ours), so
    // they are just removed from the collection.
    if (!/^[0-9a-f]{24}$/i.test(String(req.params.id))) {
      const result = await Order.collection.deleteOne({ _id: String(req.params.id) });
      if (!result.deletedCount) {
        return res.status(404).json({ success: false, message: 'Order not found' });
      }
      return res.status(200).json({ success: true, message: 'Old order deleted successfully' });
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // 1. Restore stock & coupon usage if the order wasn't already cancelled
    if (order.status !== 'Cancelled') {
      try {
        await handleOrderCancellationStockAndCoupon(order);
      } catch (stockErr) {
        console.error('Cancellation rollback failed during order deletion:', stockErr.message);
      }
    }

    // 2. Try to cancel on Shiprocket if shiprocketOrderId exists
    if (order.shiprocketOrderId && order.shipmentStatus !== 'Cancelled') {
      // Best-effort: a failed Shiprocket cancel is logged and ignored, as before.
      const srCancel = await shiprocketService.cancelShiprocketOrder(order.shiprocketOrderId);
      if (srCancel) console.log(`Shiprocket order ${order.shiprocketOrderId} cancelled successfully during delete.`);
    }

    // 3. Delete order from MongoDB database
    await Order.findByIdAndDelete(req.params.id);

    res.status(200).json({ success: true, message: 'Order deleted and cancelled on Shiprocket successfully' });
  } catch (error) {
    console.error("Error deleting order:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Cancel order (User only)
// @route   POST /api/orders/:id/cancel
// @access  Private (User)
exports.cancelOrder = async (req, res) => {
  try {
    const order = await Order.findById(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    // Verify ownership
    if (order.userId.toString() !== req.user._id.toString()) {
      return res.status(403).json({ success: false, message: 'Not authorized to cancel this order' });
    }

    // Only orders that haven't reached the customer can be cancelled. An allowlist (not a
    // denylist) so post-delivery states — returns and every exchange state — can never trigger
    // a full refund + restock.
    const cancellableStates = ['Pending', 'Processing', 'Shipped'];
    if (!cancellableStates.includes(order.status)) {
      return res.status(400).json({ 
        success: false, 
        message: `Cannot cancel order. Current status is ${order.status}` 
      });
    }

    // Restore stock & coupon usage and process the online payment refund. Coins redeemed on
    // the order are non-returnable and are not restored.
    await handleOrderCancellationRefunds(order);

    // Try to cancel on Shiprocket if shiprocketOrderId exists
    if (order.shiprocketOrderId && order.shipmentStatus !== 'Cancelled') {
      // Best-effort: a failed Shiprocket cancel is logged and ignored, as before.
      const srCancel = await shiprocketService.cancelShiprocketOrder(order.shiprocketOrderId);
      if (srCancel) console.log(`Shiprocket order ${order.shiprocketOrderId} cancelled successfully.`);
    }

    order.status = 'Cancelled';
    await order.save();

    // Create notification
    try {
      const Notification = require('../Models/Notification');
      const { sendNotificationToUser } = require('../Router/firebaseAdmin');

      const title = `Order Cancelled`;
      const body = `Your order #${order._id.toString().substring(order._id.toString().length - 6).toUpperCase()} has been cancelled successfully.`;

      const newNotification = new Notification({
        title,
        body,
        target: 'Selected Users',
        targetUserIds: [order.userId],
        status: 'Delivered',
        sentAt: new Date()
      });
      await newNotification.save();

      sendNotificationToUser(order.userId, { title, body }).catch(e => console.error('Push notification failed:', e));
    } catch (notifErr) {
      console.error('Error creating order cancellation notification:', notifErr);
    }

    res.status(200).json({ success: true, message: 'Order cancelled successfully', order });
  } catch (error) {
    console.error("Error cancelling order:", error);
    res.status(500).json({ success: false, message: error.message });
  }
};



// @desc    Refund/Cash Wallet money of an order that can be paid out to the customer's bank/UPI,
//          with the charges a bank refund deducts. ?walletAmount= also quotes a payout.
// @route   GET /api/orders/admin/:id/refund-payout
// @access  Private (Admin)
exports.getRefundPayout = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }
    const walletAmount = req.query.walletAmount !== undefined && req.query.walletAmount !== '' ? Number(req.query.walletAmount) : undefined;
    const summary = await refundPayout.getRefundPayoutSummary(req.params.id, { walletAmount: Number.isFinite(walletAmount) ? walletAmount : undefined });
    if (!summary) return res.status(404).json({ success: false, message: 'Order not found' });
    res.status(200).json({ success: true, summary });
  } catch (error) {
    console.error('getRefundPayout error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// @desc    Pay out Refund/Cash Wallet money to the customer's bank/UPI: deducts it from the wallet
//          and records the manual transfer.  { walletAmount, method: 'Bank'|'UPI', bankDetails, reference, note }
// @route   POST /api/orders/admin/:id/refund-payout
// @access  Private (Admin)
exports.createRefundPayout = async (req, res) => {
  try {
    if (!mongoose.Types.ObjectId.isValid(req.params.id)) {
      return res.status(400).json({ success: false, message: 'Invalid order id' });
    }
    const { walletAmount, method, bankDetails, reference, note } = req.body || {};
    const result = await refundPayout.createRefundPayout({
      orderId: req.params.id, walletAmount: Number(walletAmount), method, bankDetails, reference, note, admin: req.admin
    });
    const summary = await refundPayout.getRefundPayoutSummary(req.params.id);
    res.status(201).json({ success: true, message: `₹${result.quote.amount} payout recorded`, payout: result.payout, summary });
  } catch (error) {
    if (!error.status) console.error('createRefundPayout error:', error);
    res.status(error.status || 500).json({ success: false, message: error.message });
  }
};
