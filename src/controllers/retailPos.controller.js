import crypto from 'crypto';
import mongoose from 'mongoose';
import SaleSession from '../models/SaleSession.js';
import SaleTransaction from '../models/SaleTransaction.js';
import RetailVariant from '../models/RetailVariant.js';
import RetailInventoryMovement from '../models/RetailInventoryMovement.js';
import Outlet from '../models/Outlet.js';
import { getTenantConnection } from '../db/tenantContext.js';
import { getBusinessDate } from '../utils/businessDate.js';
import generateTransactionNumber from '../utils/transactionNumber.js';
import { postSale, postRetailDeliveryPayment, postRetailDeliveryStoreCredit, postCourierCodSettlement } from '../accounting/journalEngine.js';
import { enforceManualDiscountLimit } from '../utils/posDiscountLimit.js';
import { refreshClosedSessionTotals } from './sale.controller.js';
import Customer from '../models/Customer.js';
import StoreCredit from '../models/StoreCredit.js';
import StoreCreditMovement from '../models/StoreCreditMovement.js';
import { normalizePromoCode, promoError, quotePromo, redeemPromo } from '../services/promoCode.service.js';

const fail = (message, statusCode = 400, code) => Object.assign(new Error(message), { statusCode, code });
const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const idText = (value) => String(value || '').trim();

const saleResult = (transaction) => ({
  _id: transaction._id,
  transactionNumber: transaction.transactionNumber,
  clientTransactionId: transaction.clientTransactionId,
  status: transaction.status,
  totalAmount: transaction.totalAmount,
  subtotal: transaction.subtotal,
  taxAmount: transaction.taxAmount,
  serviceChargeAmount: transaction.serviceChargeAmount,
  discountAmount: transaction.discountAmount,
  discountMode: transaction.discountMode,
  discountPercent: transaction.discountPercent,
  promo: transaction.promo || null,
  paymentMethod: transaction.paymentMethod,
  cashAmount: transaction.cashAmount,
  cardAmount: transaction.cardAmount,
  cashTendered: transaction.cashTendered,
  changeGiven: transaction.changeGiven,
  createdAt: transaction.createdAt,
  offlineSync: transaction.offlineSync,
  orderType: transaction.orderType,
  customer: transaction.customer,
  items: transaction.items,
  createdAt: transaction.createdAt,
  deliveryAddressText: transaction.deliveryAddressText,
  storeCreditRedeemed: Number(transaction.storeCreditRedeemed || 0),
  storeCreditCode: transaction.storeCreditCode || '',
  deliveryPayments: transaction.deliveryPayments || [],
  amountPaid: round2(Number(transaction.storeCreditRedeemed || 0) + (transaction.deliveryPayments || []).reduce((sum, payment) => sum + Number(payment.amount || 0), 0)),
  balanceDue: round2(Math.max(0, Number(transaction.totalAmount || 0) - Number(transaction.storeCreditRedeemed || 0) - (transaction.deliveryPayments || []).reduce((sum, payment) => sum + Number(payment.amount || 0), 0))),
  codOutstanding: round2(Math.max(0, Number(transaction.codAmount || 0) - (transaction.deliveryCodSettlements || []).reduce((sum, row) => sum + Number(row.amount || 0), 0))),
});

const normalizeTender = (payload, total) => {
  const paymentMethod = String(payload.paymentMethod || 'cash');
  if (!['cash', 'card', 'online-transfer', 'split', 'store-credit'].includes(paymentMethod)) throw fail('Choose cash, card, online transfer, split payment, or store credit.');
  let cashAmount = 0;
  let cardAmount = 0;
  let onlineTransferAmount = 0;
  let cashTendered = 0;
  let changeGiven = 0;
  if (paymentMethod === 'store-credit') {
    if (total !== 0) throw fail('A payment method is required for the remaining amount due.', 422);
  } else if (paymentMethod === 'cash') {
    cashAmount = total;
    cashTendered = Number(payload.cashTendered ?? total);
    if (!Number.isFinite(cashTendered) || cashTendered < total) throw fail('Cash tendered is less than the sale total.', 422);
    changeGiven = round2(cashTendered - total);
  } else if (paymentMethod === 'card') {
    cardAmount = total;
  } else if (paymentMethod === 'online-transfer') {
    onlineTransferAmount = total;
  } else {
    cashAmount = round2(Number(payload.cashAmount || 0));
    cardAmount = round2(Number(payload.cardAmount || 0));
    if (cashAmount < 0 || cardAmount < 0 || round2(cashAmount + cardAmount) !== total) {
      throw fail('Split payment amounts must add up to the sale total.', 422);
    }
    cashTendered = Number(payload.cashTendered ?? cashAmount);
    if (cashTendered < cashAmount) throw fail('Cash tendered is less than the cash portion.', 422);
    changeGiven = round2(cashTendered - cashAmount);
  }
  return { paymentMethod, cashAmount, cardAmount, onlineTransferAmount, cashTendered, changeGiven };
};

const processSale = async ({ payload, actor, offline = false }) => {
  const clientTransactionId = idText(payload.clientTransactionId);
  const promoCode = normalizePromoCode(payload.promoCode);
  if (promoCode && offline) throw promoError('Promo codes require an online checkout.', 'PROMO_ONLINE_REQUIRED', 409);
  if (promoCode && !actor.hasPermission?.('pos.applyPromo')) throw promoError('You cannot apply promo codes.', 'PROMO_FORBIDDEN', 403);
  if (!clientTransactionId || clientTransactionId.length > 120) throw fail('A valid client transaction ID is required.', 422);
  if (!Array.isArray(payload.items) || payload.items.length < 1 || payload.items.length > 100) throw fail('A sale must contain between 1 and 100 product lines.', 422);
  if (offline && idText(payload.cashierId) !== String(actor.id)) throw fail('This offline sale belongs to another cashier.', 403, 'CASHIER_MISMATCH');

  const queuedAt = offline ? new Date(payload.queuedAt) : new Date();
  if (offline && (Number.isNaN(queuedAt.getTime()) || queuedAt.getTime() > Date.now() + 10 * 60_000)) {
    throw fail('The offline sale timestamp is invalid or too far in the future.', 422, 'INVALID_QUEUED_AT');
  }
  const existing = await SaleTransaction.findOne({ clientTransactionId });
  if (existing) {
    if (String(existing.cashier || '') !== String(actor.id)) throw fail('This transaction ID is already used by a different cashier.', 409, 'DUPLICATE_TRANSACTION');
    return { kind: 'skipped', transaction: existing };
  }

  const sessionId = idText(payload.sessionId);
  if (!mongoose.isValidObjectId(sessionId)) throw fail('An open cashier session is required.', 422);
  const cashierSession = await SaleSession.findOne({ _id: sessionId, cashier: actor.id });
  if (!cashierSession) throw fail('The original cashier session was not found.', 404, 'SESSION_NOT_FOUND');
  if (!offline && cashierSession.status !== 'open') throw fail('Open a cashier session before recording a sale.', 409);
  const outlet = await Outlet.findById(cashierSession.outlet).lean();
  const customerId = idText(payload.customerId);
  if (customerId && !mongoose.isValidObjectId(customerId)) throw fail('Select a valid customer profile.', 422);
  if (customerId && !await Customer.exists({ _id: customerId })) throw fail('The selected customer profile was not found.', 404);
  if (!outlet || outlet.isActive === false) throw fail('The cashier session outlet is not active.', 409);
  if (payload.outletCode && String(payload.outletCode) !== String(outlet.code)) throw fail('The offline sale outlet does not match its cashier session.', 409, 'OUTLET_MISMATCH');

  const requested = payload.items.map((item) => ({
    variantId: idText(item.variantId || item.id),
    shopifyLocationId: idText(item.shopifyLocationId),
    quantity: Number(item.quantity ?? item.qty),
    unitPriceSnapshot: item.unitPriceSnapshot == null ? null : Number(item.unitPriceSnapshot),
  }));
  if (requested.some((item) => !mongoose.isValidObjectId(item.variantId)
    || !Number.isInteger(item.quantity) || item.quantity < 1 || item.quantity > 1000
    || (offline && (!Number.isFinite(item.unitPriceSnapshot) || item.unitPriceSnapshot < 0)))) {
    throw fail('One or more product lines have an invalid variant, quantity, or offline price snapshot.', 422);
  }
  const merged = new Map();
  for (const item of requested) {
    const key = `${item.variantId}:${item.shopifyLocationId}`;
    const current = merged.get(key);
    if (current) current.quantity += item.quantity;
    else merged.set(key, { ...item });
  }

  const variants = await RetailVariant.find({ _id: { $in: [...new Set([...merged.values()].map((line) => line.variantId))] } })
    .populate('product', 'title shopifyProductId')
    .lean();
  const variantsById = new Map(variants.map((variant) => [String(variant._id), variant]));
  const prepared = [];
  for (const line of merged.values()) {
    const variant = variantsById.get(line.variantId);
    if (!variant) throw fail(`Retail variant ${line.variantId} is not in the local catalog. Refresh the POS catalog and retry.`, 409, 'VARIANT_NOT_FOUND');
    if (variant.deletedAt) throw fail(`${variant.product?.title || variant.title} was deleted from Shopify and is no longer available.`, 409, 'VARIANT_DELETED');
    if (!offline && !variant.isActive) throw fail(`${variant.product?.title || variant.title} is no longer active.`, 409, 'VARIANT_INACTIVE');
    const location = (variant.inventoryByLocation || []).find((stock) => String(stock.outlet || '') === String(outlet._id)
      && (!line.shopifyLocationId || stock.shopifyLocationId === line.shopifyLocationId));
    if (variant.tracked && !location) throw fail(`${variant.product?.title || variant.title} has no stock record for this outlet.`, 409, 'LOCATION_NOT_MAPPED');
    if (variant.tracked && !offline && Number(location.available || 0) < line.quantity) {
      throw fail(`Not enough stock for ${variant.product?.title || variant.title} ${variant.title === 'Default Title' ? '' : variant.title}.`, 409, 'INSUFFICIENT_STOCK');
    }
    const currentPrice = round2(variant.price);
    const unitPrice = offline ? round2(line.unitPriceSnapshot) : currentPrice;
    const priceMismatch = offline && Math.abs(unitPrice - currentPrice) >= 0.01;
    prepared.push({
      variant,
      location,
      quantity: line.quantity,
      unitPrice,
      currentPrice,
      priceMismatch,
      availableBefore: Number(location?.available || 0),
      title: [variant.product?.title, variant.title !== 'Default Title' ? variant.title : ''].filter(Boolean).join(' · ') || 'Retail product',
    });
  }
  const subtotal = round2(prepared.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0));
  let discountMode = payload.discountMode === 'percent' ? 'percent' : 'amount';
  const rawDiscount = Number(discountMode === 'percent' ? (payload.discountPercent ?? payload.discountValue ?? 0) : (payload.discountAmount || 0));
  if (!Number.isFinite(rawDiscount) || rawDiscount < 0 || (discountMode === 'percent' && rawDiscount > 100)) {
    throw fail('Enter a valid discount percentage or amount.', 422);
  }
  let discountPercent = discountMode === 'percent' ? rawDiscount : 0;
  let discountAmount = round2(discountMode === 'percent' ? subtotal * discountPercent / 100 : rawDiscount);
  let promoQuote = null;
  if (promoCode) {
    if (rawDiscount > 0 || Number(payload.discountAmount || 0) > 0) throw promoError('Remove the manual discount before applying a promo code.');
    promoQuote = await quotePromo({
      code: promoCode, outletId: outlet._id, customerId, subtotal,
      lines: prepared.map((line) => ({ product: line.variant.product, unitPrice: line.unitPrice, quantity: line.quantity })),
    });
    discountMode = promoQuote.promo.type;
    discountPercent = discountMode === 'percent' ? promoQuote.promo.value : 0;
    discountAmount = promoQuote.amount;
  }
  if (!Number.isFinite(discountAmount) || discountAmount < 0 || discountAmount > subtotal) throw fail('Discount must be between zero and the sale subtotal.', 422);
  if (!promoQuote) enforceManualDiscountLimit({ cashier: actor, subtotal, orderDiscount: discountAmount });
  const totalAmount = round2(subtotal - discountAmount);
  if (totalAmount < 0 || (totalAmount === 0 && !promoQuote)) throw fail('The sale total must be greater than zero unless a promo covers it.', 422);
  const deliveryOrder = payload.deliveryOrder === true;
  const deliveryAddressText = String(payload.deliveryAddress || '').trim().slice(0, 500);
  if (deliveryOrder && !deliveryAddressText) throw fail('Enter a delivery address before saving this order.', 422);
  const storeCreditCode = idText(payload.storeCreditCode).toUpperCase();
  let storeCredit = null;
  let storeCreditAmount = 0;
  if (storeCreditCode) {
    storeCredit = await StoreCredit.findOne({ code: storeCreditCode, status: 'active', balance: { $gt: 0 }, outlet: outlet._id }).lean();
    if (!storeCredit || (storeCredit.expiresAt && storeCredit.expiresAt <= new Date())) throw fail('Active store credit was not found for this outlet.', 404, 'STORE_CREDIT_NOT_FOUND');
    if (storeCredit.customer && String(storeCredit.customer) !== customerId) throw fail('This store credit belongs to a different customer profile.', 403, 'STORE_CREDIT_CUSTOMER_MISMATCH');
    storeCreditAmount = round2(Math.min(totalAmount, Number(storeCredit.balance), Number(payload.storeCreditAmount ?? totalAmount)));
    if (storeCreditAmount <= 0) throw fail('Enter a valid amount of store credit to use.', 422);
  }
  const externalDue = round2(totalAmount - storeCreditAmount);
  let initialPayment = null;
  let tender = null;
  if (deliveryOrder) {
    const amount = round2(payload.initialPayment?.amount || 0);
    const method = String(payload.initialPayment?.method || 'cash');
    if (!['cash', 'online-transfer', 'cod'].includes(method)) throw fail('Delivery payments must be cash, online transfer, or COD.', 422);
    if (!Number.isFinite(amount) || amount < 0 || amount > externalDue + 0.009) throw fail(`Initial payment must not exceed the remaining balance of PKR ${externalDue.toLocaleString('en-PK')} after store credit.`, 422);
    if (amount > 0) initialPayment = { paymentId: idText(payload.initialPayment?.paymentId) || crypto.randomUUID(), amount, method, reference: String(payload.initialPayment?.reference || '').trim().slice(0, 120), receivedAt: queuedAt };
    tender = { paymentMethod: 'cash', cashAmount: 0, cardAmount: 0, onlineTransferAmount: 0, cashTendered: 0, changeGiven: 0 };
  } else {
    const tenderPayload = { ...payload, paymentMethod: externalDue === 0 ? (storeCreditAmount > 0 ? 'store-credit' : 'cash') : payload.paymentMethod, ...(externalDue === 0 ? { cashTendered: 0 } : {}) };
    tender = normalizeTender(tenderPayload, externalDue);
  }
  const allocatedDiscount = promoQuote?.allocations || prepared.map((line) => round2(discountAmount * (line.unitPrice * line.quantity) / subtotal));
  if (!promoQuote && allocatedDiscount.length) allocatedDiscount[allocatedDiscount.length - 1] = round2(discountAmount - allocatedDiscount.slice(0, -1).reduce((sum, value) => sum + value, 0));

  const businessDate = getBusinessDate(queuedAt, outlet.timezone || 'Asia/Karachi', outlet.businessDayStart || '00:00', outlet.businessDayEnd || outlet.businessDayStart || '00:00');
  const transactionNumber = await generateTransactionNumber(businessDate);
  const saleItems = prepared.map((line, index) => {
    const listedTotal = round2(line.unitPrice * line.quantity);
    const lineDiscount = allocatedDiscount[index];
    const lineTotal = round2(listedTotal - lineDiscount);
    return {
      retailVariant: line.variant._id,
      externalItemId: line.variant.shopifyVariantId,
      retailLocationId: line.location?.shopifyLocationId || '',
      skuSnapshot: line.variant.sku,
      barcodeSnapshot: line.variant.barcode,
      optionsSnapshot: line.variant.options,
      unitCostSnapshot: Number(line.variant.unitCost || 0),
      unitCostStatusSnapshot: line.variant.unitCostStatus || 'review',
      offlinePriceMismatch: line.priceMismatch,
      name: line.title,
      qty: line.quantity,
      listedUnitPrice: line.unitPrice,
      unitPrice: lineTotal / line.quantity,
      lineTotal,
      taxAmount: 0,
      taxRate: 0,
      serviceChargeAmount: 0,
      serviceChargeRate: 0,
      discountAmount: lineDiscount,
    };
  });
  const costOfGoodsSold = round2(prepared.reduce((sum, line) => sum + Number(line.variant.unitCost || 0) * line.quantity, 0));
  const rawCardLast4 = payload.cardLast4 == null || payload.cardLast4 === '' ? '' : String(payload.cardLast4).replace(/\D/g, '');
  if (rawCardLast4 && rawCardLast4.length !== 4) throw fail('Card last four digits must contain exactly four digits.', 422);
  const cashLast4 = rawCardLast4 || null;

  const mongoSession = await getTenantConnection().startSession();
  let transaction;
  try {
    await mongoSession.withTransaction(async () => {
      const [created] = await SaleTransaction.create([{
        transactionNumber,
        outlet: outlet._id,
        businessDate,
        session: cashierSession._id,
        cashier: actor.id,
        items: saleItems,
        subtotal,
        taxAmount: 0,
        effectiveTaxRate: 0,
        serviceChargeAmount: 0,
        deliveryChargeAmount: 0,
        discountAmount,
        discountMode,
        discountPercent,
        promo: promoQuote ? {
          id: promoQuote.promo._id, code: promoQuote.promo.code, name: promoQuote.promo.name,
          type: promoQuote.promo.type, value: promoQuote.promo.value,
          maxDiscount: promoQuote.promo.maxDiscount, amount: discountAmount,
        } : undefined,
        totalAmount,
        paymentMethod: deliveryOrder ? 'cash' : tender.paymentMethod,
        cashAmount: deliveryOrder ? 0 : tender.cashAmount,
        cardAmount: tender.cardAmount,
        onlineTransferAmount: tender.onlineTransferAmount,
        cashTendered: tender.cashTendered,
        changeGiven: tender.changeGiven,
        storeCreditCode: storeCreditCode || '',
        storeCreditRedeemed: storeCreditAmount,
        cardLast4: cashLast4,
        status: deliveryOrder ? 'held' : 'completed',
        orderType: deliveryOrder ? 'delivery' : 'retail',
        deliveryAddressText: deliveryOrder ? deliveryAddressText : '',
        deliveryPayments: [],
        source: 'cashier',
        customer: customerId || null,
        clientTransactionId,
        punchedAt: queuedAt,
        offlineSync: offline ? {
          queuedAt,
          originalSession: cashierSession._id,
          originalCashier: actor.id,
          syncedAt: new Date(),
          clientTotal: Number(payload.totalAmount || totalAmount),
        } : undefined,
        notes: String(payload.notes || '').slice(0, 500),
      }], { session: mongoSession });
      transaction = created;
      if (promoQuote) {
        await redeemPromo({ quote: { ...promoQuote, saleTotal: totalAmount }, sale: transaction._id, customerId, outletId: outlet._id, session: mongoSession });
      }

      if (deliveryOrder) {
        if (storeCreditAmount > 0) {
          const updatedCredit = await StoreCredit.findOneAndUpdate(
            { _id: storeCredit._id, status: 'active', balance: { $gte: storeCreditAmount } },
            { $inc: { balance: -storeCreditAmount }, $set: { status: round2(Number(storeCredit.balance) - storeCreditAmount) <= 0 ? 'redeemed' : 'active' } },
            { new: true, session: mongoSession },
          );
          if (!updatedCredit) throw fail('This store credit balance changed. Check it and retry.', 409, 'STORE_CREDIT_BALANCE_CHANGED');
          await StoreCreditMovement.create([{
            storeCredit: updatedCredit._id, type: 'redeem', amount: storeCreditAmount, saleTransaction: transaction._id,
            idempotencyKey: `${clientTransactionId}:redeem`, note: `Applied to delivery order ${transactionNumber}`, createdBy: actor.id,
          }], { session: mongoSession });
          await postRetailDeliveryStoreCredit({ transaction, amount: storeCreditAmount, createdBy: actor.id, session: mongoSession });
        }
        if (initialPayment) {
          const payment = { ...initialPayment, receivedBy: actor.id, session: cashierSession._id };
          const entry = await postRetailDeliveryPayment({ transaction, payment, createdBy: actor.id, session: mongoSession });
          payment.journalEntryId = entry?._id;
          transaction.deliveryPayments.push(payment);
        }
        transaction.costOfGoodsSold = costOfGoodsSold;
        transaction.costingStatus = prepared.some((line) => line.variant.unitCost == null || line.variant.unitCostStatus !== 'complete') ? 'review' : 'complete';
        await transaction.save({ session: mongoSession });
        return;
      }

      if (storeCreditAmount > 0) {
        const updatedCredit = await StoreCredit.findOneAndUpdate(
          { _id: storeCredit._id, status: 'active', balance: { $gte: storeCreditAmount } },
          { $inc: { balance: -storeCreditAmount }, $set: { status: round2(Number(storeCredit.balance) - storeCreditAmount) <= 0 ? 'redeemed' : 'active' } },
          { new: true, session: mongoSession },
        );
        if (!updatedCredit) throw fail('This store credit balance changed. Check it and retry.', 409, 'STORE_CREDIT_BALANCE_CHANGED');
        await StoreCreditMovement.create([{
          storeCredit: updatedCredit._id, type: 'redeem', amount: storeCreditAmount, saleTransaction: transaction._id,
          idempotencyKey: `${clientTransactionId}:redeem`, note: `Redeemed on ${transactionNumber}`, createdBy: actor.id,
        }], { session: mongoSession });
      }

      for (const [index, line] of prepared.entries()) {
        if (!line.variant.tracked || !line.location) continue;
        const currentVariant = await RetailVariant.findById(line.variant._id).session(mongoSession);
        const stockIndex = currentVariant.inventoryByLocation.findIndex((stock) => String(stock.outlet || '') === String(outlet._id)
          && stock.shopifyLocationId === line.location.shopifyLocationId);
        if (stockIndex < 0) throw fail('The outlet stock record changed during checkout. Refresh the POS catalog.', 409, 'LOCATION_CHANGED');
        const currentAvailable = Number(currentVariant.inventoryByLocation[stockIndex].available || 0);
        if (!offline && currentAvailable < line.quantity) throw fail('Another sale used this stock while checkout was open. Refresh the POS catalog.', 409, 'INSUFFICIENT_STOCK');
        const hasShopifyVariant = Boolean(currentVariant.shopifyVariantId);
        const syncConflict = hasShopifyVariant && offline && currentAvailable < line.quantity;
        currentVariant.inventoryByLocation[stockIndex].available = currentAvailable - line.quantity;
        currentVariant.inventoryByLocation[stockIndex].onHand = Number(currentVariant.inventoryByLocation[stockIndex].onHand || currentAvailable) - line.quantity;
        currentVariant.inventoryByLocation[stockIndex].updatedAt = new Date();
        await currentVariant.save({ session: mongoSession });
        const key = `${clientTransactionId}:${line.variant._id}:${line.location.shopifyLocationId}`;
        await RetailInventoryMovement.create([{
          variant: line.variant._id,
          outlet: outlet._id,
          shopifyLocationId: line.location.shopifyLocationId,
          quantityDelta: -line.quantity,
          unitCost: Number(line.variant.unitCost || 0),
          type: 'pos-sale',
          referenceType: 'sale-transaction',
          referenceId: String(transaction._id),
          idempotencyKey: crypto.createHash('sha256').update(key).digest('hex'),
          syncStatus: !hasShopifyVariant ? 'not-required' : syncConflict ? 'conflict' : 'pending',
          syncError: syncConflict ? 'Offline sale exceeded the last server stock snapshot; review before sending the adjustment to Shopify.' : '',
          createdBy: actor.id,
          occurredAt: queuedAt,
        }], { session: mongoSession });
      }
      transaction.journalEntryId = (await postSale(transaction, [], { costOfGoodsSold, storeCreditAmount, session: mongoSession }))?._id || null;
      transaction.costOfGoodsSold = costOfGoodsSold;
      transaction.costingStatus = prepared.some((line) => line.variant.unitCost == null || line.variant.unitCostStatus !== 'complete') ? 'review' : 'complete';
      await transaction.save({ session: mongoSession });
    });
  } catch (error) {
    if (error?.code === 11000) {
      const duplicate = await SaleTransaction.findOne({ clientTransactionId });
      if (duplicate && String(duplicate.cashier || '') === String(actor.id)) return { kind: 'skipped', transaction: duplicate };
    }
    throw error;
  } finally {
    await mongoSession.endSession();
  }
  return { kind: 'synced', transaction };
};

export const processRetailSale = async (req, res) => {
  const result = await processSale({ payload: req.body, actor: req.user });
  res.status(result.kind === 'skipped' ? 200 : 201).json({ success: true, data: { transaction: saleResult(result.transaction), duplicate: result.kind === 'skipped' } });
};

export const createRetailDeliveryOrder = async (req, res) => {
  const payload = { ...req.body, deliveryOrder: true };
  const result = await processSale({ payload, actor: req.user });
  res.status(result.kind === 'skipped' ? 200 : 201).json({ success: true, data: { transaction: saleResult(result.transaction), duplicate: result.kind === 'skipped' } });
};

const activeCashierSessionForOrder = async (actor, transaction) => {
  const session = await SaleSession.findOne({ cashier: actor.id, status: 'open' });
  if (!session) throw fail('Open a cashier shift before recording this payment.', 409, 'SESSION_REQUIRED');
  if (String(session.outlet) !== String(transaction.outlet)) throw fail('This delivery order belongs to another outlet.', 403, 'OUTLET_MISMATCH');
  return session;
};

export const listRetailDeliveryOrders = async (req, res) => {
  const session = await SaleSession.findOne({ cashier: req.user.id, status: 'open' }).select('outlet').lean();
  if (!session) return res.status(409).json({ success: false, message: 'Open a cashier shift to view delivery orders.' });
  const orders = await SaleTransaction.find({ outlet: session.outlet, orderType: 'delivery', $or: [{ status: 'held' }, { status: 'completed', codAmount: { $gt: 0 } }] })
    .populate('customer', 'name phone email')
    .populate({ path: 'items.retailVariant', select: 'product title sku options', populate: { path: 'product', select: 'title imageUrl' } })
    .sort({ createdAt: -1 }).lean();
  return res.json({ success: true, data: orders.map(saleResult).filter((order) => order.status === 'held' || order.codOutstanding > 0) });
};

export const addRetailDeliveryPayment = async (req, res) => {
  const id = String(req.params.id || '');
  if (!mongoose.isValidObjectId(id)) throw fail('Invalid delivery order.', 400);
  const paymentId = idText(req.body.paymentId);
  const amount = round2(req.body.amount);
  const method = String(req.body.method || '');
  if (!paymentId || paymentId.length > 120) throw fail('A payment reference is required.', 422);
  if (!Number.isFinite(amount) || amount <= 0) throw fail('Enter a payment amount greater than zero.', 422);
  if (!['cash', 'online-transfer', 'cod'].includes(method)) throw fail('Choose cash, online transfer, or COD.', 422);
  const mongoSession = await getTenantConnection().startSession();
  let order;
  try {
    await mongoSession.withTransaction(async () => {
      order = await SaleTransaction.findOne({ _id: id, status: 'held', orderType: 'delivery' }).session(mongoSession);
      if (!order) throw fail('Held delivery order not found.', 404);
      const cashierSession = await activeCashierSessionForOrder(req.user, order);
      if ((order.deliveryPayments || []).some((payment) => payment.paymentId === paymentId)) return;
      const paid = round2(Number(order.storeCreditRedeemed || 0) + (order.deliveryPayments || []).reduce((sum, payment) => sum + Number(payment.amount || 0), 0));
      const balance = round2(Number(order.totalAmount || 0) - paid);
      if (amount > balance + 0.009) throw fail(`Payment exceeds the remaining balance of PKR ${balance.toLocaleString('en-PK')}.`, 422);
      const payment = { paymentId, amount, method, reference: String(req.body.reference || '').trim().slice(0, 120), receivedAt: new Date(), receivedBy: req.user.id, session: cashierSession._id };
      const entry = await postRetailDeliveryPayment({ transaction: order, payment, createdBy: req.user.id, session: mongoSession });
      payment.journalEntryId = entry?._id;
      order.deliveryPayments.push(payment);
      order.deliveryPaymentRevision = Number(order.deliveryPaymentRevision || 0) + 1;
      await order.save({ session: mongoSession });
    });
  } finally {
    await mongoSession.endSession();
  }
  const fresh = await SaleTransaction.findById(id).populate('customer', 'name phone email').lean();
  return res.json({ success: true, data: saleResult(fresh) });
};

export const completeRetailDeliveryOrder = async (req, res) => {
  const id = String(req.params.id || '');
  if (!mongoose.isValidObjectId(id)) throw fail('Invalid delivery order.', 400);
  const mongoSession = await getTenantConnection().startSession();
  let order;
  try {
    await mongoSession.withTransaction(async () => {
      order = await SaleTransaction.findOne({ _id: id, status: 'held', orderType: 'delivery' }).session(mongoSession);
      if (!order) throw fail('Held delivery order not found.', 404);
      const completionSession = await activeCashierSessionForOrder(req.user, order);
      const paymentAdvances = round2((order.deliveryPayments || []).reduce((sum, payment) => sum + Number(payment.amount || 0), 0));
      const paid = round2(Number(order.storeCreditRedeemed || 0) + paymentAdvances);
      if (paid + 0.009 < Number(order.totalAmount || 0)) throw fail(`Collect the remaining PKR ${round2(order.totalAmount - paid).toLocaleString('en-PK')} before marking this order as a sale.`, 409, 'BALANCE_DUE');
      for (const item of order.items || []) {
        if (!item.retailVariant || !item.retailLocationId) continue;
        const variant = await RetailVariant.findById(item.retailVariant).session(mongoSession);
        if (!variant || variant.deletedAt || !variant.isActive) throw fail(`${item.name} is no longer available in the catalog.`, 409, 'VARIANT_UNAVAILABLE');
        const stockIndex = variant.inventoryByLocation.findIndex((stock) => String(stock.outlet || '') === String(order.outlet) && stock.shopifyLocationId === item.retailLocationId);
        if (variant.tracked && stockIndex < 0) throw fail(`${item.name} has no stock record for this outlet.`, 409, 'LOCATION_CHANGED');
        if (variant.tracked && Number(variant.inventoryByLocation[stockIndex].available || 0) < Number(item.qty || 0)) throw fail(`Not enough stock for ${item.name}.`, 409, 'INSUFFICIENT_STOCK');
        if (!variant.tracked) continue;
        const stock = variant.inventoryByLocation[stockIndex];
        stock.available = Number(stock.available || 0) - Number(item.qty || 0);
        stock.onHand = Number(stock.onHand ?? stock.available) - Number(item.qty || 0);
        stock.updatedAt = new Date();
        await variant.save({ session: mongoSession });
        const idempotencyKey = crypto.createHash('sha256').update(`delivery:${order._id}:${item.retailVariant}:${item.retailLocationId}`).digest('hex');
        await RetailInventoryMovement.create([{
          variant: item.retailVariant, outlet: order.outlet, shopifyLocationId: item.retailLocationId,
          quantityDelta: -Number(item.qty || 0), unitCost: Number(item.unitCostSnapshot || 0), type: 'pos-sale',
          referenceType: 'sale-transaction', referenceId: String(order._id), idempotencyKey,
          syncStatus: variant.shopifyVariantId ? 'pending' : 'not-required', createdBy: req.user.id, occurredAt: new Date(),
        }], { session: mongoSession });
      }
      const codTotal = round2((order.deliveryPayments || []).filter((payment) => payment.method === 'cod').reduce((sum, payment) => sum + Number(payment.amount || 0), 0));
      order.paymentMethod = new Set((order.deliveryPayments || []).map((payment) => payment.method)).size > 1 ? 'split-bill' : (order.deliveryPayments?.[0]?.method === 'online-transfer' ? 'online-transfer' : 'cash');
      order.session = completionSession._id;
      order.cashier = req.user.id;
      order.status = 'completed';
      order.journalEntryId = (await postSale(order, [], { costOfGoodsSold: order.costOfGoodsSold || 0, storeCreditAmount: 0, deliveryAdvanceAmount: paid, session: mongoSession }))?._id || null;
      order.settledBy = req.user.id;
      order.settledAt = new Date();
      order.codAmount = codTotal;
      await order.save({ session: mongoSession });
    });
  } finally {
    await mongoSession.endSession();
  }
  const fresh = await SaleTransaction.findById(id).populate('customer', 'name phone email').lean();
  return res.json({ success: true, data: saleResult(fresh) });
};

export const settleRetailDeliveryCod = async (req, res) => {
  const id = String(req.params.id || '');
  if (!mongoose.isValidObjectId(id)) throw fail('Invalid delivery order.', 400);
  const amount = round2(req.body.amount);
  if (!Number.isFinite(amount) || amount <= 0) throw fail('Enter a remittance amount greater than zero.', 422);
  const mongoSession = await getTenantConnection().startSession();
  let order;
  try {
    await mongoSession.withTransaction(async () => {
      order = await SaleTransaction.findOne({ _id: id, orderType: 'delivery', status: 'completed' }).session(mongoSession);
      if (!order) throw fail('Completed delivery order not found.', 404);
      const cashierSession = await activeCashierSessionForOrder(req.user, order);
      const codTotal = round2((order.deliveryPayments || []).filter((payment) => payment.method === 'cod').reduce((sum, payment) => sum + Number(payment.amount || 0), 0));
      const settled = round2((order.deliveryCodSettlements || []).reduce((sum, receipt) => sum + Number(receipt.amount || 0), 0));
      const outstanding = round2(codTotal - settled);
      if (amount > outstanding + 0.009) throw fail(`Remittance exceeds the outstanding COD of PKR ${outstanding.toLocaleString('en-PK')}.`, 422);
      const receipt = { amount, reference: String(req.body.reference || '').trim().slice(0, 120), receivedAt: new Date(), receivedBy: req.user.id, session: cashierSession._id };
      const entry = await postCourierCodSettlement({ transaction: order, amount, createdBy: req.user.id, session: mongoSession });
      receipt.journalEntryId = entry?._id;
      order.deliveryCodSettlements.push(receipt);
      await order.save({ session: mongoSession });
    });
  } finally {
    await mongoSession.endSession();
  }
  return res.json({ success: true, data: saleResult(await SaleTransaction.findById(id).lean()) });
};

export const syncRetailOfflineSales = async (req, res) => {
  if (!Array.isArray(req.body?.transactions) || req.body.transactions.length > 50) throw fail('Provide up to 50 offline retail sales per sync.');
  const synced = [];
  const skipped = [];
  const failed = [];
  const affectedClosedSessions = new Set();
  for (const payload of req.body.transactions) {
    try {
      const result = await processSale({ payload, actor: req.user, offline: true });
      (result.kind === 'skipped' ? skipped : synced).push(saleResult(result.transaction));
      if (result.transaction?.session) affectedClosedSessions.add(String(result.transaction.session));
    } catch (error) {
      failed.push({
        clientTransactionId: payload?.clientTransactionId || null,
        code: error.code || (error.statusCode === 409 ? 'RETAIL_CONFLICT' : 'RETAIL_SYNC_FAILED'),
        retryable: !error.code || !['CASHIER_MISMATCH', 'SESSION_NOT_FOUND', 'OUTLET_MISMATCH'].includes(error.code),
        error: error.message || 'Offline retail sale could not be synced.',
      });
    }
  }
  for (const sessionId of affectedClosedSessions) await refreshClosedSessionTotals(sessionId);
  res.json({ success: true, data: { synced, skipped, failed } });
};
