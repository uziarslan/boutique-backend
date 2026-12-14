import crypto from 'crypto';
import mongoose from 'mongoose';
import SaleSession from '../models/SaleSession.js';
import SaleTransaction from '../models/SaleTransaction.js';
import SaleReturn from '../models/SaleReturn.js';
import RetailVariant from '../models/RetailVariant.js';
import RetailInventoryMovement from '../models/RetailInventoryMovement.js';
import StoreCredit from '../models/StoreCredit.js';
import StoreCreditMovement from '../models/StoreCreditMovement.js';
import Customer from '../models/Customer.js';
import RetailExchange from '../models/RetailExchange.js';
import Outlet from '../models/Outlet.js';
import { getTenantConnection } from '../db/tenantContext.js';
import { postRetailRefund, postSale } from '../accounting/journalEngine.js';
import { getBusinessDate } from '../utils/businessDate.js';
import generateTransactionNumber from '../utils/transactionNumber.js';

const fail = (message, statusCode = 400, code) => Object.assign(new Error(message), { statusCode, code });
const round2 = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;
const makeReturnNumber = () => `RET-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
const itemRefundUnit = (item) => round2((Number(item.lineTotal || 0) + Number(item.taxAmount || 0)) / Math.max(1, Number(item.qty || 1)));
const exchangeNumber = () => `EX-${new Date().toISOString().slice(0, 10).replaceAll('-', '')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;

const getSaleForReturn = async (transactionNumber) => {
  const sale = await SaleTransaction.findOne({ transactionNumber: String(transactionNumber || '').trim() })
    .populate('outlet', 'name code retailExchangeWindowDays')
    .populate('customer', 'name phone email addresses')
    .populate({ path: 'items.retailVariant', select: 'product', populate: { path: 'product', select: 'imageUrl title' } })
    .lean();
  if (!sale || !['completed', 'refunded'].includes(sale.status) || sale.source !== 'cashier') {
    throw fail('Completed boutique POS sale not found. Shopify online orders must be refunded in Shopify.', 404, 'SALE_NOT_FOUND');
  }
  return sale;
};

const returnedQuantities = async (saleId, session = null) => {
  const returns = await SaleReturn.find({ saleTransaction: saleId }).session(session).lean();
  const byIndex = new Map();
  let amount = 0;
  for (const ret of returns) {
    amount += Number(ret.refundAmount || 0);
    for (const line of ret.lines || []) byIndex.set(line.originalSaleItemIndex, (byIndex.get(line.originalSaleItemIndex) || 0) + Number(line.quantity || 0));
  }
  return { returns, byIndex, amount: round2(amount) };
};

export const getRetailSaleReturnable = async (req, res) => {
  let sales;
  if (req.query.q) {
    const query = String(req.query.q).trim();
    if (query.length < 3) return res.json({ success: true, data: { sale: null, sales: [] } });
    const activeSession = req.user.role === 'cashier'
      ? await SaleSession.findOne({ cashier: req.user.id, status: 'open' }).select('outlet').lean()
      : null;
    if (req.user.role === 'cashier' && !activeSession) throw fail('Open a cashier shift before finding a sale.', 409);
    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const filter = {
      transactionNumber: { $regex: escaped, $options: 'i' },
      source: 'cashier', status: { $in: ['completed', 'refunded'] },
      'items.retailVariant': { $exists: true },
    };
    if (activeSession) filter.outlet = activeSession.outlet;
    sales = await SaleTransaction.find(filter).sort({ createdAt: -1 }).limit(10)
      .populate('outlet', 'name code retailExchangeWindowDays')
      .populate('customer', 'name phone email addresses')
      .populate({ path: 'items.retailVariant', select: 'product', populate: { path: 'product', select: 'imageUrl title' } }).lean();
  } else if (req.query.customerId) {
    if (!mongoose.isValidObjectId(String(req.query.customerId))) throw fail('Choose a valid customer profile.', 422);
    const filter = { customer: req.query.customerId, source: 'cashier', status: { $in: ['completed', 'refunded'] }, 'items.retailVariant': { $exists: true } };
    if (req.user.role === 'cashier') {
      const activeSession = await SaleSession.findOne({ cashier: req.user.id, status: 'open' }).select('outlet').lean();
      if (!activeSession) throw fail('Open a cashier shift before finding a customer sale.', 409);
      filter.outlet = activeSession.outlet;
    }
    sales = await SaleTransaction.find(filter).sort({ createdAt: -1 }).limit(25)
      .populate('outlet', 'name code retailExchangeWindowDays')
      .populate('customer', 'name phone email addresses')
      .populate({ path: 'items.retailVariant', select: 'product', populate: { path: 'product', select: 'imageUrl title' } }).lean();
  } else {
    sales = [await getSaleForReturn(req.query.transactionNumber)];
  }
  if (req.user.role === 'cashier') {
    const activeSession = await SaleSession.findOne({ cashier: req.user.id, status: 'open' }).select('outlet').lean();
    if (!activeSession) throw fail('Open a cashier shift before finding a sale.', 409);
    if (sales.some((sale) => String(activeSession.outlet) !== String(sale.outlet?._id || sale.outlet))) throw fail('This sale belongs to another outlet or there is no open shift.', 403);
  }
  const results = await Promise.all(sales.map(async (sale) => {
    const { byIndex } = await returnedQuantities(sale._id);
    const items = (sale.items || []).flatMap((item, index) => item.retailVariant ? [{
      index, name: item.name, sku: item.skuSnapshot || '', barcode: item.barcodeSnapshot || '', options: item.optionsSnapshot || [],
      imageUrl: item.retailVariant?.product?.imageUrl || '',
      soldQuantity: Number(item.qty || 0), returnedQuantity: byIndex.get(index) || 0,
      remainingQuantity: Math.max(0, Number(item.qty || 0) - (byIndex.get(index) || 0)),
      unitRefund: itemRefundUnit(item), restockUnitCost: Number(item.unitCostSnapshot || 0),
    }] : []);
    const outlet = sale.outlet?._id ? sale.outlet : await Outlet.findById(sale.outlet).select('name code retailExchangeWindowDays').lean();
    return { _id: sale._id, transactionNumber: sale.transactionNumber, outlet, customer: sale.customer || null, totalAmount: sale.totalAmount, createdAt: sale.createdAt, items };
  }));
  res.json({ success: true, data: { sale: results[0] || null, sales: results } });
};

export const processRetailReturn = async (req, res) => {
  const clientReturnId = String(req.body?.clientReturnId || '').trim();
  if (!clientReturnId || clientReturnId.length > 120) throw fail('A return request ID is required.', 422);
  const duplicate = await SaleReturn.findOne({ clientReturnId }).populate({ path: 'storeCredit', populate: { path: 'customer', select: 'name phone email' } }).lean();
  if (duplicate) return res.json({ success: true, data: { return: duplicate, duplicate: true } });

  const saleId = String(req.body?.saleTransactionId || '').trim();
  if (!mongoose.isValidObjectId(saleId)) throw fail('Choose a valid POS sale.', 422);
  const inputLines = req.body?.lines;
  if (!Array.isArray(inputLines) || inputLines.length < 1 || inputLines.length > 50) throw fail('Choose at least one sale line to return.', 422);
  const refundMethod = String(req.body?.refundMethod || '').trim();
  if (!['cash', 'card', 'online-transfer', 'store-credit'].includes(refundMethod)) throw fail('Choose cash, card, online transfer, or store credit.', 422);
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  const customerId = String(req.body?.customerId || '').trim();
  if (refundMethod === 'store-credit' && !mongoose.isValidObjectId(customerId)) {
    throw fail('Select a customer profile before issuing store credit.', 422, 'CUSTOMER_REQUIRED');
  }
  if (reason.length < 3) throw fail('Enter a return reason with at least three characters.', 422);
  const normalized = inputLines.map((line) => ({
    originalSaleItemIndex: Number(line.originalSaleItemIndex),
    quantity: Number(line.quantity),
    restock: line.restock !== false,
    condition: ['resalable', 'damaged', 'altered', 'other'].includes(line.condition) ? line.condition : 'resalable',
    reason: String(line.reason || '').trim().slice(0, 300),
  }));
  if (normalized.some((line) => !Number.isInteger(line.originalSaleItemIndex) || !Number.isInteger(line.quantity) || line.quantity < 1)) {
    throw fail('Return quantities and sale lines must be whole numbers.', 422);
  }
  const actorId = req.user.id;
  const activeSession = req.user.role === 'cashier'
    ? await SaleSession.findOne({ cashier: actorId, status: 'open' }).select('outlet').lean()
    : null;
  if (req.user.role === 'cashier' && !activeSession) throw fail('Open a cashier shift before recording a return.', 409);

  const connection = getTenantConnection();
  const session = await connection.startSession();
  let savedReturn;
  try {
    await session.withTransaction(async () => {
      if (refundMethod === 'store-credit' && !await Customer.exists({ _id: customerId }).session(session)) {
        throw fail('The selected customer profile could not be found.', 404, 'CUSTOMER_NOT_FOUND');
      }
      const sale = await SaleTransaction.findById(saleId).session(session);
      if (!sale || sale.source !== 'cashier' || !['completed', 'refunded'].includes(sale.status)) throw fail('Completed boutique POS sale not found.', 404, 'SALE_NOT_FOUND');
      if (activeSession && String(activeSession.outlet) !== String(sale.outlet)) throw fail('This sale belongs to another outlet.', 403);
      const prior = await returnedQuantities(sale._id, session);
      const lineByIndex = new Map();
      let refundAmount = 0;
      let taxAmount = 0;
      let unitCostReturned = 0;
      const savedLines = [];
      const inventoryRows = [];
      const deduped = new Map();
      for (const line of normalized) {
        const current = deduped.get(line.originalSaleItemIndex);
        if (current) {
          current.quantity += line.quantity;
          current.restock = current.restock && line.restock;
          if (current.condition !== line.condition) current.condition = 'other';
          current.reason ||= line.reason;
        } else deduped.set(line.originalSaleItemIndex, { ...line });
      }
      for (const line of deduped.values()) {
        const original = sale.items[line.originalSaleItemIndex];
        if (!original?.retailVariant) throw fail(`Sale line ${line.originalSaleItemIndex + 1} is not a retail product.`, 422);
        const alreadyReturned = prior.byIndex.get(line.originalSaleItemIndex) || 0;
        if (alreadyReturned + line.quantity > Number(original.qty || 0)) throw fail(`Return quantity exceeds the remaining quantity for ${original.name}.`, 409, 'RETURN_QTY_EXCEEDED');
        const unitRefund = itemRefundUnit(original);
        const unitTax = round2(Number(original.taxAmount || 0) / Math.max(1, Number(original.qty || 1)));
        refundAmount += unitRefund * line.quantity;
        taxAmount += unitTax * line.quantity;
        const returnableCost = line.restock && line.condition === 'resalable' ? Number(original.unitCostSnapshot || 0) * line.quantity : 0;
        unitCostReturned += returnableCost;
        savedLines.push({
          variant: original.retailVariant,
          originalSaleItemIndex: line.originalSaleItemIndex,
          quantity: line.quantity,
          unitRefund: round2(unitRefund - unitTax),
          restock: line.restock,
          condition: line.condition,
          reason: line.reason,
        });
        if (line.restock) {
          const variant = await RetailVariant.findById(original.retailVariant).session(session);
          if (!variant) throw fail(`Retail product ${original.name} no longer exists.`, 409);
          const stock = variant.inventoryByLocation.find((entry) => String(entry.outlet || '') === String(sale.outlet));
          if (!stock) throw fail(`No outlet stock record exists for ${original.name}.`, 409, 'LOCATION_NOT_MAPPED');
          if (line.condition !== 'resalable') throw fail('Damaged or altered items cannot be returned to sellable stock.', 422);
          stock.available = Number(stock.available || 0) + line.quantity;
          stock.onHand = Number(stock.onHand || 0) + line.quantity;
          stock.updatedAt = new Date();
          await variant.save({ session });
          const key = crypto.createHash('sha256').update(`${clientReturnId}:${line.originalSaleItemIndex}:${variant._id}:${stock.shopifyLocationId}`).digest('hex');
          inventoryRows.push({
            variant: variant._id,
            outlet: sale.outlet,
            shopifyLocationId: stock.shopifyLocationId,
            quantityDelta: line.quantity,
            unitCost: Number(original.unitCostSnapshot || 0),
            type: 'return',
            referenceType: 'sale-return',
            idempotencyKey: key,
            syncStatus: variant.shopifyVariantId ? 'pending' : 'not-required',
            createdBy: actorId,
            occurredAt: new Date(),
          });
        }
      }
      refundAmount = round2(refundAmount);
      taxAmount = round2(taxAmount);
      if (refundAmount <= 0) throw fail('This sale line has no refundable value.', 422);
      if (prior.amount + refundAmount > Number(sale.totalAmount) + 0.01) throw fail('Return value exceeds the amount remaining on this sale.', 409, 'RETURN_VALUE_EXCEEDED');

      const returnNumber = makeReturnNumber();
      const [created] = await SaleReturn.create([{
        returnNumber,
        saleTransaction: sale._id,
        session: activeSession?._id || null,
        outlet: sale.outlet,
        lines: savedLines,
        refundAmount: round2(refundAmount),
        refundMethod,
        reason,
        clientReturnId,
        unitCostReturned: round2(unitCostReturned),
        createdBy: actorId,
      }], { session });
      savedReturn = created;
      if (inventoryRows.length) await RetailInventoryMovement.insertMany(inventoryRows, { session, ordered: true });

      if (refundMethod === 'store-credit') {
        const code = `BC-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
        const [credit] = await StoreCredit.create([{
          code,
          currency: 'PKR',
          issuedAmount: savedReturn.refundAmount,
          balance: savedReturn.refundAmount,
          outlet: sale.outlet,
          customer: customerId,
          issuedFromReturn: savedReturn._id,
          createdBy: actorId,
        }], { session });
        savedReturn.storeCredit = credit._id;
        await savedReturn.save({ session });
        await StoreCreditMovement.create([{
          storeCredit: credit._id,
          type: 'issue',
          amount: savedReturn.refundAmount,
          saleReturn: savedReturn._id,
          idempotencyKey: `${clientReturnId}:issue`,
          note: `Issued for ${returnNumber}`,
          createdBy: actorId,
        }], { session });
      }

      const journal = await postRetailRefund({
        sale,
        returnDoc: savedReturn,
        refundAmount: savedReturn.refundAmount,
        taxAmount,
        costOfGoodsSold: unitCostReturned,
        refundMethod,
        createdBy: actorId,
        session,
      });
      savedReturn.journalEntry = journal?._id || null;
      await savedReturn.save({ session });
      sale.retailReturnUpdatedAt = new Date();
      if (prior.amount + savedReturn.refundAmount >= Number(sale.totalAmount) - 0.01) {
        sale.retailReturnStatus = 'fully-returned';
      } else sale.retailReturnStatus = 'partial';
      await sale.save({ session });
    });
  } catch (error) {
    if (error?.code === 11000) {
      const racedDuplicate = await SaleReturn.findOne({ clientReturnId }).populate({ path: 'storeCredit', populate: { path: 'customer', select: 'name phone email' } }).lean();
      if (racedDuplicate) return res.json({ success: true, data: { return: racedDuplicate, duplicate: true } });
    }
    throw error;
  } finally {
    await session.endSession();
  }
  const data = await SaleReturn.findById(savedReturn._id).populate({ path: 'storeCredit', populate: { path: 'customer', select: 'name phone email' } }).lean();
  res.status(201).json({ success: true, data: { return: data } });
};

export const processRetailExchange = async (req, res) => {
  const clientExchangeId = String(req.body?.clientExchangeId || '').trim();
  if (!clientExchangeId || clientExchangeId.length > 120) throw fail('An exchange request ID is required.', 422);
  const existing = await RetailExchange.findOne({ clientExchangeId }).populate('storeCreditIssued').lean();
  if (existing) return res.json({ success: true, data: { exchange: existing, duplicate: true } });

  const saleId = String(req.body?.saleTransactionId || '').trim();
  const customerId = String(req.body?.customerId || '').trim();
  const reason = String(req.body?.reason || '').trim().slice(0, 500);
  const returned = Array.isArray(req.body?.returnedLines) ? req.body.returnedLines : [];
  const replacements = Array.isArray(req.body?.replacementLines) ? req.body.replacementLines : [];
  if (!mongoose.isValidObjectId(saleId)) throw fail('Choose a valid original POS sale.', 422);
  if (customerId && !mongoose.isValidObjectId(customerId)) throw fail('Choose a valid customer profile.', 422);
  if (!returned.length || !replacements.length || returned.length > 50 || replacements.length > 50) throw fail('Choose returned items and replacement items.', 422);
  if (reason.length < 3) throw fail('Enter an exchange reason.', 422);
  const normalizedReturns = returned.map((line) => ({ index: Number(line.originalSaleItemIndex), quantity: Number(line.quantity) }));
  const replacementTotals = new Map();
  for (const line of replacements) {
    const variantId = String(line.variantId || '').trim();
    const quantity = Number(line.quantity);
    if (!mongoose.isValidObjectId(variantId) || !Number.isInteger(quantity) || quantity < 1) throw fail('Check the selected replacement products and quantities.', 422);
    replacementTotals.set(variantId, (replacementTotals.get(variantId) || 0) + quantity);
  }
  const normalizedReplacements = [...replacementTotals].map(([variantId, quantity]) => ({ variantId, quantity }));
  if (normalizedReturns.some((line) => !Number.isInteger(line.index) || !Number.isInteger(line.quantity) || line.quantity < 1)
    || normalizedReplacements.some((line) => !mongoose.isValidObjectId(line.variantId) || !Number.isInteger(line.quantity) || line.quantity < 1)) {
    throw fail('Check the selected products and quantities.', 422);
  }
  const paymentMethod = String(req.body?.paymentMethod || 'cash');
  if (!['cash', 'card', 'online-transfer'].includes(paymentMethod)) throw fail('Choose cash, card, or online transfer for any balance due.', 422);
  const actorId = req.user.id;
  const activeSession = await SaleSession.findOne({ cashier: actorId, status: 'open' }).select('_id outlet').lean();
  if (!activeSession) throw fail('Open a cashier shift before recording an exchange.', 409);
  const conn = getTenantConnection();
  const session = await conn.startSession();
  let savedExchange;
  try {
    await session.withTransaction(async () => {
      const duplicate = await RetailExchange.findOne({ clientExchangeId }).session(session);
      if (duplicate) { savedExchange = duplicate; return; }
      const sale = await SaleTransaction.findById(saleId).session(session);
      if (!sale || sale.source !== 'cashier' || !['completed', 'refunded'].includes(sale.status)) throw fail('Completed boutique POS sale not found.', 404, 'SALE_NOT_FOUND');
      if (String(activeSession.outlet) !== String(sale.outlet)) throw fail('This sale belongs to another outlet.', 403);
      const outlet = await Outlet.findById(sale.outlet).session(session);
      const windowDays = Number(outlet?.retailExchangeWindowDays ?? 30);
      if (!windowDays) throw fail('Exchanges are disabled for this outlet.', 409, 'EXCHANGES_DISABLED');
      const ageMs = Date.now() - new Date(sale.createdAt).getTime();
      if (ageMs < 0 || ageMs > windowDays * 86400000) throw fail(`This purchase is outside the ${windowDays}-day exchange period.`, 409, 'EXCHANGE_WINDOW_EXPIRED');
      const selectedCustomer = customerId ? await Customer.findById(customerId).session(session) : null;
      if (customerId && !selectedCustomer) throw fail('The selected customer profile could not be found.', 404, 'CUSTOMER_NOT_FOUND');
      if (sale.customer && selectedCustomer && String(sale.customer) !== customerId) throw fail('The selected profile does not match the customer linked to the original sale.', 403, 'CUSTOMER_MISMATCH');
      const customer = selectedCustomer || (sale.customer ? await Customer.findById(sale.customer).session(session) : null);
      const prior = await returnedQuantities(sale._id, session);
      const returnMap = new Map();
      normalizedReturns.forEach((line) => returnMap.set(line.index, (returnMap.get(line.index) || 0) + line.quantity));
      let returnedValue = 0;
      let returnedTax = 0;
      let returnedCogs = 0;
      const returnedLines = [];
      const movements = [];
      for (const [index, quantity] of returnMap) {
        const original = sale.items[index];
        if (!original?.retailVariant) throw fail(`Sale line ${index + 1} is not a boutique item.`, 422);
        if ((prior.byIndex.get(index) || 0) + quantity > Number(original.qty || 0)) throw fail(`Exchange quantity exceeds the quantity still available for ${original.name}.`, 409, 'RETURN_QTY_EXCEEDED');
        const unitGross = itemRefundUnit(original);
        const unitTax = round2(Number(original.taxAmount || 0) / Math.max(1, Number(original.qty || 1)));
        const variant = await RetailVariant.findById(original.retailVariant).session(session);
        if (!variant) throw fail(`Returned product ${original.name} is no longer in the catalog.`, 409);
        const stock = variant.inventoryByLocation.find((entry) => String(entry.outlet || '') === String(sale.outlet));
        if (variant.tracked && !stock) throw fail(`No outlet stock record exists for ${original.name}.`, 409, 'LOCATION_NOT_MAPPED');
        returnedValue += unitGross * quantity;
        returnedTax += unitTax * quantity;
        const unitCost = Number(original.unitCostSnapshot || 0);
        returnedCogs += unitCost * quantity;
        returnedLines.push({ variant: variant._id, originalSaleItemIndex: index, quantity, unitRefund: round2(unitGross - unitTax), restock: true, condition: 'resalable' });
        if (variant.tracked && stock) {
          stock.available = Number(stock.available || 0) + quantity;
          stock.onHand = Number(stock.onHand || 0) + quantity;
          stock.updatedAt = new Date();
          await variant.save({ session });
          movements.push({ variant: variant._id, outlet: sale.outlet, shopifyLocationId: stock.shopifyLocationId, quantityDelta: quantity, unitCost, type: 'exchange', referenceType: 'retail-exchange', idempotencyKey: crypto.createHash('sha256').update(`${clientExchangeId}:return:${index}:${variant._id}:${stock.shopifyLocationId}`).digest('hex'), syncStatus: variant.shopifyVariantId ? 'pending' : 'not-required', createdBy: actorId, occurredAt: new Date() });
        }
      }
      returnedValue = round2(returnedValue);
      returnedTax = round2(returnedTax);
      returnedCogs = round2(returnedCogs);
      if (returnedValue <= 0) throw fail('The selected returned items have no exchange value.', 422);
      const replacementIds = [...new Set(normalizedReplacements.map((line) => line.variantId))];
      const variants = await RetailVariant.find({ _id: { $in: replacementIds }, isActive: true, deletedAt: null }).populate('product', 'title').session(session);
      const byId = new Map(variants.map((variant) => [String(variant._id), variant]));
      let replacementValue = 0;
      let replacementCogs = 0;
      const saleItems = [];
      const replacementLines = [];
      for (const line of normalizedReplacements) {
        const variant = byId.get(line.variantId);
        if (!variant) throw fail('A replacement product is no longer available.', 409);
        const stock = variant.inventoryByLocation.find((entry) => String(entry.outlet || '') === String(sale.outlet));
        if (variant.tracked && !stock) throw fail(`${variant.product?.title || variant.title} has no stock record for this outlet.`, 409, 'LOCATION_NOT_MAPPED');
        if (variant.tracked && Number(stock.available || 0) < line.quantity) throw fail(`Not enough stock for ${variant.product?.title || variant.title}.`, 409, 'INSUFFICIENT_STOCK');
        const unitPrice = round2(variant.price);
        const lineTotal = round2(unitPrice * line.quantity);
        replacementValue += lineTotal;
        const unitCost = Number(variant.unitCost || 0);
        replacementCogs += unitCost * line.quantity;
        const title = [variant.product?.title, variant.title !== 'Default Title' ? variant.title : ''].filter(Boolean).join(' · ') || 'Boutique product';
        saleItems.push({ retailVariant: variant._id, externalItemId: variant.shopifyVariantId || '', skuSnapshot: variant.sku || '', barcodeSnapshot: variant.barcode || '', optionsSnapshot: variant.options || [], unitCostSnapshot: unitCost, unitCostStatusSnapshot: variant.unitCostStatus || 'review', name: title, qty: line.quantity, unitPrice, listedUnitPrice: unitPrice, lineTotal, taxAmount: 0, taxRate: 0, serviceChargeAmount: 0, serviceChargeRate: 0, discountAmount: 0 });
        replacementLines.push({ variant: variant._id, quantity: line.quantity, unitPrice, lineTotal, title, direction: 'replacement' });
        if (variant.tracked && stock) {
          stock.available = Number(stock.available || 0) - line.quantity;
          stock.onHand = Number(stock.onHand || 0) - line.quantity;
          stock.updatedAt = new Date();
          await variant.save({ session });
          movements.push({ variant: variant._id, outlet: sale.outlet, shopifyLocationId: stock.shopifyLocationId, quantityDelta: -line.quantity, unitCost, type: 'exchange', referenceType: 'retail-exchange', idempotencyKey: crypto.createHash('sha256').update(`${clientExchangeId}:replacement:${variant._id}:${stock.shopifyLocationId}`).digest('hex'), syncStatus: variant.shopifyVariantId ? 'pending' : 'not-required', createdBy: actorId, occurredAt: new Date() });
        }
      }
      replacementValue = round2(replacementValue);
      replacementCogs = round2(replacementCogs);
      if (replacementValue <= 0) throw fail('Replacement items must have a value greater than zero.', 422);
      const amountDue = round2(Math.max(0, replacementValue - returnedValue));
      const storeCreditAmount = round2(Math.min(returnedValue, replacementValue));
      const creditBalance = round2(Math.max(0, returnedValue - replacementValue));
      if (creditBalance > 0 && !customer) throw fail('Select a customer profile to receive the remaining value as store credit.', 422, 'CUSTOMER_REQUIRED');
      const cashTendered = Number(req.body?.cashTendered ?? amountDue);
      if (paymentMethod === 'cash' && cashTendered < amountDue) throw fail('Cash tendered is less than the amount due.', 422);
      const changeGiven = paymentMethod === 'cash' ? round2(Math.max(0, cashTendered - amountDue)) : 0;
      const businessDate = getBusinessDate(new Date(), outlet.timezone || 'Asia/Karachi', outlet.businessDayStart || '00:00', outlet.businessDayEnd || outlet.businessDayStart || '00:00');
      const transactionNumber = await generateTransactionNumber(businessDate);
      const exchangeId = exchangeNumber();
      const clientTransactionId = `exchange:${clientExchangeId}`;
      const [replacementSale] = await SaleTransaction.create([{
        transactionNumber, outlet: sale.outlet, businessDate, session: activeSession._id, cashier: actorId,
        items: saleItems, subtotal: replacementValue, taxAmount: 0, effectiveTaxRate: 0,
        serviceChargeAmount: 0, deliveryChargeAmount: 0, discountAmount: 0, totalAmount: replacementValue,
        paymentMethod: amountDue ? paymentMethod : 'store-credit', cashAmount: paymentMethod === 'cash' ? amountDue : 0,
        cardAmount: paymentMethod === 'card' ? amountDue : 0, onlineTransferAmount: paymentMethod === 'online-transfer' ? amountDue : 0,
        cashTendered: paymentMethod === 'cash' ? cashTendered : 0, changeGiven,
        status: 'completed', source: 'cashier', orderType: 'retail', clientTransactionId, customer: customer?._id || null,
        storeCreditRedeemed: storeCreditAmount, notes: `Exchange ${exchangeId} for ${sale.transactionNumber}`,
        costOfGoodsSold: replacementCogs, costingStatus: variants.some((variant) => variant.unitCostStatus !== 'complete') ? 'review' : 'complete',
      }], { session });
      const [returnDoc] = await SaleReturn.create([{
        returnNumber: `RET-${exchangeId.slice(3)}`, saleTransaction: sale._id, session: activeSession._id, outlet: sale.outlet,
        lines: returnedLines, refundAmount: returnedValue, refundMethod: 'store-credit', reason, clientReturnId: `exchange:${clientExchangeId}`,
        unitCostReturned: returnedCogs, createdBy: actorId,
      }], { session });
      const returnJournal = await postRetailRefund({ sale, returnDoc, refundAmount: returnedValue, taxAmount: returnedTax, costOfGoodsSold: returnedCogs, refundMethod: 'store-credit', createdBy: actorId, session });
      returnDoc.journalEntry = returnJournal?._id || null;
      const saleJournal = await postSale(replacementSale, [], { costOfGoodsSold: replacementCogs, storeCreditAmount, session });
      replacementSale.journalEntryId = saleJournal?._id || null;
      replacementSale.retailExchange = null;
      await replacementSale.save({ session });
      let credit = null;
      if (creditBalance > 0) {
        const code = `BC-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
        [credit] = await StoreCredit.create([{
          code, currency: 'PKR', issuedAmount: creditBalance, balance: creditBalance, outlet: sale.outlet,
          customer: customer._id, issuedFromReturn: returnDoc._id, createdBy: actorId,
        }], { session });
        returnDoc.storeCredit = credit._id;
        await StoreCreditMovement.create([{
          storeCredit: credit._id, type: 'issue', amount: creditBalance, saleReturn: returnDoc._id,
          idempotencyKey: `${clientExchangeId}:credit`, note: `Exchange balance ${exchangeId}`, createdBy: actorId,
        }], { session });
      }
      const [exchange] = await RetailExchange.create([{
        exchangeNumber: exchangeId, clientExchangeId, originalSale: sale._id, replacementSale: replacementSale._id,
        returnRecord: returnDoc._id, customer: customer?._id || null, outlet: sale.outlet,
        returnedLines: returnedLines.map((line) => ({ variant: line.variant, quantity: line.quantity, unitPrice: line.unitRefund, lineTotal: round2(line.unitRefund * line.quantity), direction: 'returned' })),
        replacementLines, returnedValue, replacementValue, amountCollected: amountDue,
        storeCreditIssued: credit?._id || null, paymentMethod: amountDue ? paymentMethod : 'none', reason, createdBy: actorId,
      }], { session });
      returnDoc.retailExchange = exchange._id;
      await returnDoc.save({ session });
      replacementSale.retailExchange = exchange._id;
      await replacementSale.save({ session });
      if (movements.length) {
        movements.forEach((movement) => { movement.referenceId = String(exchange._id); });
        await RetailInventoryMovement.insertMany(movements, { session, ordered: true });
      }
      sale.retailReturnUpdatedAt = new Date();
      if (!sale.customer && customer) sale.customer = customer._id;
      sale.retailReturnStatus = prior.amount + returnedValue >= Number(sale.totalAmount) - 0.01 ? 'fully-returned' : 'partial';
      await sale.save({ session });
      savedExchange = exchange;
    });
  } catch (error) {
    if (error?.code === 11000) {
      const duplicate = await RetailExchange.findOne({ clientExchangeId }).populate('storeCreditIssued').lean();
      if (duplicate) { savedExchange = duplicate; }
      else throw error;
    } else throw error;
  } finally { await session.endSession(); }
  const result = await RetailExchange.findById(savedExchange._id)
    .populate('customer', 'name phone email addresses')
    .populate('storeCreditIssued')
    .populate('originalSale', 'transactionNumber')
    .populate('replacementSale', 'transactionNumber totalAmount')
    .lean();
  res.status(201).json({ success: true, data: { exchange: result } });
};

export const getStoreCredit = async (req, res) => {
  const code = String(req.params.code || '').trim().toUpperCase();
  const credit = await StoreCredit.findOne({ code, status: 'active', balance: { $gt: 0 } })
    .select('code currency balance expiresAt outlet customer')
    .populate('outlet', 'name code').lean();
  if (!credit || (credit.expiresAt && credit.expiresAt <= new Date())) throw fail('Active store credit was not found.', 404);
  if (req.user.role === 'cashier' && String(credit.outlet?._id || credit.outlet) !== String(req.user.outletRef || '')) throw fail('Active store credit was not found.', 404);
  res.json({ success: true, data: credit });
};
