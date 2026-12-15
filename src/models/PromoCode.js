import mongoose from 'mongoose';
import { defineModel } from '../db/defineModel.js';

const promoSchema = new mongoose.Schema({
  code: { type: String, required: true, uppercase: true, trim: true, unique: true },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  type: { type: String, enum: ['amount', 'percent'], required: true },
  value: { type: Number, required: true, min: 0.01 },
  maxDiscount: { type: Number, default: null, min: 0.01 },
  minOrder: { type: Number, default: 0, min: 0 },
  startsAt: { type: Date, default: null },
  expiresAt: { type: Date, default: null },
  usageLimit: { type: Number, default: null, min: 1 },
  customerLimit: { type: Number, default: null, min: 1 },
  outlets: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Outlet' }],
  scope: { type: String, enum: ['all', 'selected'], default: 'all' },
  products: [{ type: mongoose.Schema.Types.ObjectId, ref: 'RetailProduct' }],
  collections: [{ type: String }],
  status: { type: String, enum: ['active', 'paused'], default: 'active' },
  usedCount: { type: Number, default: 0, min: 0 },
  revision: { type: Number, default: 0 },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
}, { timestamps: true });

export default defineModel('PromoCode', promoSchema);
