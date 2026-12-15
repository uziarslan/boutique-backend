import PromoCode from '../models/PromoCode.js';
import PromoRedemption from '../models/PromoRedemption.js';
import { shopifyGraphql } from './shopifyAdminApi.js';
import { getTenantConnection } from '../db/tenantContext.js';

export const promoError = (message, code = 'PROMO_INVALID', statusCode = 422) =>
  Object.assign(new Error(message), { code, statusCode });
export const normalizePromoCode = (value) => String(value || '').trim().toUpperCase();
const cents = (value) => Math.round((Number(value) + Number.EPSILON) * 100);

export const checkPromoRules = (promo, { outletId, customerId, subtotal, now = new Date() }) => {
  if (!promo || promo.status !== 'active') throw promoError('Promo code is unavailable.', 'PROMO_UNAVAILABLE');
  if (promo.startsAt && now < new Date(promo.startsAt)) throw promoError('This promo code has not started yet.', 'PROMO_NOT_STARTED');
  if (promo.expiresAt && now >= new Date(promo.expiresAt)) throw promoError('This promo code has expired.', 'PROMO_EXPIRED');
  if (promo.outlets?.length && !promo.outlets.some((id) => String(id) === String(outletId))) {
    throw promoError('This promo code is unavailable at this outlet.', 'PROMO_OUTLET');
  }
  if (promo.customerLimit && !customerId) throw promoError('Select a customer to use this promo code.', 'PROMO_CUSTOMER_REQUIRED');
  if (promo.usageLimit && Number(promo.usedCount || 0) >= promo.usageLimit) throw promoError('This promo code has reached its usage limit.', 'PROMO_EXHAUSTED');
  if (cents(subtotal) < cents(promo.minOrder || 0)) throw promoError('The order is below the minimum for this promo code.', 'PROMO_MIN_ORDER');
};

// Allocate in cents so returned items retain their share of the discount.
export const calculatePromo = (promo, lines, collectionProductIds = new Set()) => {
  const eligible = lines.map((line) => {
    const product = line.product;
    const matches = promo.scope === 'all'
      || (promo.products || []).some((id) => String(id) === String(product?._id))
      || Boolean(product?.shopifyProductId && collectionProductIds.has(String(product.shopifyProductId)));
    return matches ? cents(line.unitPrice * line.quantity) : 0;
  });
  const base = eligible.reduce((sum, value) => sum + value, 0);
  if (!base) throw promoError('No products in this order qualify for this promo code.', 'PROMO_NO_PRODUCTS');
  let discount = promo.type === 'percent' ? Math.round(base * promo.value / 100) : cents(promo.value);
  if (promo.maxDiscount != null) discount = Math.min(discount, cents(promo.maxDiscount));
  discount = Math.min(base, discount);
  if (discount <= 0) throw promoError('This promo code does not give a discount on this order.');
  const shares = eligible.map((value) => Math.floor(discount * value / base));
  let remainder = discount - shares.reduce((sum, value) => sum + value, 0);
  const priority = eligible.map((value, index) => ({ index, fraction: (discount * value) % base }))
    .sort((a, b) => b.fraction - a.fraction || a.index - b.index);
  for (const { index } of priority) {
    if (!remainder) break;
    shares[index] += 1;
    remainder -= 1;
  }
  return { amount: discount / 100, allocations: shares.map((value) => value / 100) };
};

export const collectionProducts = async (ids) => {
  const products = new Set();
  for (const id of ids || []) {
    let after = null;
    let pages = 0;
    do {
      if (++pages > 200) throw promoError('This Shopify collection is too large to verify.', 'PROMO_COLLECTION_UNAVAILABLE', 503);
      let data;
      try {
        ({ data } = await shopifyGraphql(`query PromoCollection($id: ID!, $after: String) {
          collection(id: $id) { products(first: 100, after: $after) {
            nodes { id } pageInfo { hasNextPage endCursor }
          } }
        }`, { id, after }));
      } catch {
        throw promoError('Shopify collection membership could not be verified. Try again online.', 'PROMO_COLLECTION_UNAVAILABLE', 503);
      }
      if (!data?.collection) throw promoError('A selected Shopify collection no longer exists.', 'PROMO_COLLECTION_UNAVAILABLE', 409);
      const connection = data.collection.products;
      for (const product of connection.nodes) products.add(String(product.id));
      after = connection.pageInfo.hasNextPage ? connection.pageInfo.endCursor : null;
      if (connection.pageInfo.hasNextPage && !after) throw promoError('Could not verify Shopify collection.', 'PROMO_COLLECTION_UNAVAILABLE', 503);
    } while (after);
  }
  return products;
};

export const quotePromo = async ({ code, outletId, customerId, subtotal, lines, session = null }) => {
  const query = PromoCode.findOne({ code: normalizePromoCode(code) });
  if (session) query.session(session);
  const promo = await query.lean();
  checkPromoRules(promo, { outletId, customerId, subtotal });
  if (promo.customerLimit) {
    const count = PromoRedemption.countDocuments({ promo: promo._id, customer: customerId, status: 'active' });
    if (session) count.session(session);
    if (await count >= promo.customerLimit) throw promoError('This customer has reached the promo usage limit.', 'PROMO_CUSTOMER_LIMIT');
  }
  const members = promo.scope === 'selected' && promo.collections?.length ? await collectionProducts(promo.collections) : new Set();
  return { promo, ...calculatePromo(promo, lines, members) };
};

// All checkouts write the same promo document inside the sale transaction.
// Concurrent transactions retry on write conflict before the customer count is checked.
export const redeemPromo = async ({ quote, sale, customerId, outletId, session }) => {
  const now = new Date();
  const promo = await PromoCode.findOneAndUpdate({
    _id: quote.promo._id, revision: quote.promo.revision, status: 'active',
    $and: [
      { $or: [{ startsAt: null }, { startsAt: { $lte: now } }] },
      { $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }] },
      { $or: [{ usageLimit: null }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }] },
    ],
  }, { $inc: { usedCount: 1 } }, { new: true, session });
  if (!promo) throw promoError('This promo changed or is no longer available. Check it again.', 'PROMO_CHANGED', 409);
  if (promo.customerLimit) {
    const count = await PromoRedemption.countDocuments({ promo: promo._id, customer: customerId, status: 'active' }).session(session);
    if (!customerId || count >= promo.customerLimit) throw promoError('This customer has reached the promo usage limit.', 'PROMO_CUSTOMER_LIMIT');
  }
  await PromoRedemption.create([{
    promo: promo._id, sale, customer: customerId || null, outlet: outletId,
    code: promo.code, discount: quote.amount, saleTotal: Number(quote.saleTotal),
  }], { session });
};

export const releasePromo = async (saleId) => {
  const session = await getTenantConnection().startSession();
  try {
    await session.withTransaction(async () => {
      const redemption = await PromoRedemption.findOneAndUpdate(
        { sale: saleId, status: 'active' }, { $set: { status: 'released', releasedAt: new Date() } }, { new: true, session },
      );
      if (redemption) await PromoCode.updateOne({ _id: redemption.promo, usedCount: { $gt: 0 } }, { $inc: { usedCount: -1 } }, { session });
    });
  } finally { await session.endSession(); }
};
