import mongoose from 'mongoose';
import { defineModel } from '../db/defineModel.js';

const redemptionSchema = new mongoose.Schema({
  promo: { type: mongoose.Schema.Types.ObjectId, ref: 'PromoCode', required: true, index: true },
  sale: { type: mongoose.Schema.Types.ObjectId, ref: 'SaleTransaction', required: true, unique: true },
  customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
  outlet: { type: mongoose.Schema.Types.ObjectId, ref: 'Outlet', required: true },
  code: { type: String, required: true },
  discount: { type: Number, required: true, min: 0 },
  saleTotal: { type: Number, required: true, min: 0 },
  status: { type: String, enum: ['active', 'released'], default: 'active' },
  releasedAt: { type: Date, default: null },
}, { timestamps: true });
redemptionSchema.index({ promo: 1, customer: 1, status: 1 });
export default defineModel('PromoRedemption', redemptionSchema);
