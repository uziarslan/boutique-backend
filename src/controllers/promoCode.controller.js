import crypto from 'crypto';
import mongoose from 'mongoose';
import PromoCode from '../models/PromoCode.js';
import PromoRedemption from '../models/PromoRedemption.js';
import RetailProduct from '../models/RetailProduct.js';
import RetailVariant from '../models/RetailVariant.js';
import Outlet from '../models/Outlet.js';
import SaleSession from '../models/SaleSession.js';
import Customer from '../models/Customer.js';
import { normalizePromoCode, promoError, quotePromo } from '../services/promoCode.service.js';
import { shopifyGraphql } from '../services/shopifyAdminApi.js';

const integer = (value, label) => {
  if (value == null || value === '') return null;
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw promoError(`Enter a positive whole number for ${label}.`);
  return n;
};
const money = (value, label, fallback = null) => {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0 || n > 1e9 || Math.abs(Math.round(n * 100) - n * 100) > 0.000001) throw promoError(`Enter a valid amount for ${label}.`);
  return n;
};
const date = (value, label) => {
  if (!value) return null;
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) throw promoError(`Enter a valid ${label}.`);
  return d;
};
const objectIds = (values, label) => {
  if (!Array.isArray(values) || values.length > 500 || values.some((id) => !mongoose.isValidObjectId(id))) throw promoError(`Invalid ${label} selection.`);
  return [...new Set(values.map(String))];
};
const parsePromo = async (body) => {
  const code = normalizePromoCode(body.code);
  const name = String(body.name || '').trim();
  if (!/^[A-Z0-9][A-Z0-9_-]{2,39}$/.test(code)) throw promoError('Use 3–40 letters, numbers, hyphens or underscores for the code.');
  if (!name || name.length > 120) throw promoError('Enter a name of up to 120 characters.');
  if (!['amount', 'percent'].includes(body.type)) throw promoError('Choose a fixed amount or percentage.');
  const value = money(body.value, 'discount value');
  if (!value || (body.type === 'percent' && value > 100)) throw promoError('Enter a positive discount, up to 100% for percentage codes.');
  const maxDiscount = money(body.maxDiscount, 'maximum discount');
  if (maxDiscount === 0) throw promoError('Maximum discount must be greater than zero.');
  const startsAt = date(body.startsAt, 'start date');
  const expiresAt = date(body.expiresAt, 'expiry date');
  if (startsAt && expiresAt && startsAt >= expiresAt) throw promoError('Expiry must be after the start date.');
  const outlets = objectIds(body.outlets || [], 'outlet');
  const products = objectIds(body.products || [], 'product');
  const collections = [...new Set((Array.isArray(body.collections) ? body.collections : []).map(String))];
  if (collections.length > 50 || collections.some((id) => !/^gid:\/\/shopify\/Collection\/\d+$/.test(id))) throw promoError('Invalid Shopify collection selection.');
  const scope = body.scope === 'selected' ? 'selected' : 'all';
  if (scope === 'selected' && !products.length && !collections.length) throw promoError('Select at least one product or collection.');
  if (outlets.length && await Outlet.countDocuments({ _id: { $in: outlets }, isActive: { $ne: false } }) !== outlets.length) throw promoError('An outlet is unavailable.');
  if (products.length && await RetailProduct.countDocuments({ _id: { $in: products }, deletedAt: null }) !== products.length) throw promoError('A selected product is unavailable.');
  if (!['active', 'paused'].includes(body.status)) throw promoError('Choose an active or paused status.');
  return {
    code, name, type: body.type, value, maxDiscount, minOrder: money(body.minOrder, 'minimum order', 0),
    startsAt, expiresAt, usageLimit: integer(body.usageLimit, 'total uses'),
    customerLimit: integer(body.customerLimit, 'uses per customer'), outlets,
    scope, products: scope === 'selected' ? products : [], collections: scope === 'selected' ? collections : [], status: body.status,
  };
};
export const listPromos = async (_req, res) => {
  const promos = await PromoCode.find().sort({ createdAt: -1 }).populate('products', 'title').lean();
  const totals = await PromoRedemption.aggregate([{ $match: { status: 'active' } }, { $group: {
    _id: '$promo', discount: { $sum: '$discount' }, sales: { $sum: '$saleTotal' },
  } }]);
  const byId = new Map(totals.map((row) => [String(row._id), row]));
  res.json({ success: true, data: promos.map((p) => ({ ...p, totals: byId.get(String(p._id)) || { discount: 0, sales: 0 } })) });
};
export const savePromo = async (req, res) => {
  const input = await parsePromo(req.body);
  try {
    let promo;
    if (req.params.id) {
      if (!mongoose.isValidObjectId(req.params.id)) throw promoError('Promo code not found.', 'PROMO_NOT_FOUND', 404);
      promo = await PromoCode.findByIdAndUpdate(req.params.id, { $set: input, $inc: { revision: 1 } }, { new: true, runValidators: true });
      if (!promo) throw promoError('Promo code not found.', 'PROMO_NOT_FOUND', 404);
    } else {
      promo = await PromoCode.create({ ...input, createdBy: req.user.id });
    }
    res.status(req.params.id ? 200 : 201).json({ success: true, data: promo });
  } catch (error) {
    if (error.code === 11000) throw promoError('This promo code already exists.', 'PROMO_DUPLICATE', 409);
    throw error;
  }
};
export const promoHistory = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) throw promoError('Promo code not found.', 'PROMO_NOT_FOUND', 404);
  const rows = await PromoRedemption.find({ promo: req.params.id }).sort({ createdAt: -1 }).limit(100)
    .populate('sale', 'transactionNumber').populate('customer', 'name phone').populate('outlet', 'name').lean();
  res.json({ success: true, data: rows });
};
export const generatePromo = async (_req, res) => {
  res.json({ success: true, data: { code: crypto.randomBytes(5).toString('hex').toUpperCase() } });
};
export const promoOptions = async (req, res) => {
  const q = String(req.query.q || '').trim().slice(0, 100);
  if (req.query.kind === 'outlets') {
    const data = await Outlet.find({ isActive: { $ne: false } }).select('name code').sort({ name: 1 }).lean();
    return res.json({ success: true, data });
  }
  if (req.query.kind === 'collections') {
    const { data } = await shopifyGraphql('query PromoCollections($q: String) { collections(first: 100, query: $q) { nodes { id title } } }', { q: q || null });
    return res.json({ success: true, data: data.collections.nodes });
  }
  const regex = new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  const data = await RetailProduct.find({ deletedAt: null, ...(q ? { title: regex } : {}) }).select('title imageUrl').sort({ title: 1 }).limit(100).lean();
  res.json({ success: true, data });
};
export const validatePosPromo = async (req, res) => {
  const { sessionId, customerId, items, code } = req.body || {};
  if (!mongoose.isValidObjectId(sessionId)) throw promoError('Open a cashier session first.');
  const shift = await SaleSession.findOne({ _id: sessionId, cashier: req.user.id, status: 'open' }).lean();
  if (!shift) throw promoError('Open a cashier session first.', 'SESSION_NOT_FOUND', 409);
  if (customerId && (!mongoose.isValidObjectId(customerId) || !await Customer.exists({ _id: customerId }))) throw promoError('Customer not found.');
  if (!Array.isArray(items) || !items.length || items.length > 100 || items.some((i) => !mongoose.isValidObjectId(i.variantId) || !Number.isSafeInteger(i.quantity) || i.quantity < 1 || i.quantity > 1000)) throw promoError('Choose valid products first.');
  const variants = await RetailVariant.find({ _id: { $in: items.map((i) => i.variantId) }, isActive: true, deletedAt: null }).populate('product', '_id shopifyProductId').lean();
  const byId = new Map(variants.map((v) => [String(v._id), v]));
  const lines = items.map((item) => {
    const v = byId.get(String(item.variantId));
    if (!v) throw promoError('A product is no longer available.');
    return { product: v.product, unitPrice: Number(v.price), quantity: item.quantity };
  });
  const subtotal = Math.round(lines.reduce((sum, line) => sum + line.unitPrice * line.quantity, 0) * 100) / 100;
  const quote = await quotePromo({ code, outletId: shift.outlet, customerId, subtotal, lines });
  res.json({ success: true, data: { code: quote.promo.code, name: quote.promo.name, type: quote.promo.type, value: quote.promo.value, maxDiscount: quote.promo.maxDiscount, amount: quote.amount } });
};
