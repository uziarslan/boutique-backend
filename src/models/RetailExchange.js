import mongoose from 'mongoose';
import { defineModel } from '../db/defineModel.js';

const exchangeLineSchema = new mongoose.Schema({
  variant: { type: mongoose.Schema.Types.ObjectId, ref: 'RetailVariant', required: true },
  quantity: { type: Number, required: true, min: 1 },
  unitPrice: { type: Number, required: true, min: 0 },
  lineTotal: { type: Number, required: true, min: 0 },
  title: { type: String, trim: true, default: '' },
  direction: { type: String, enum: ['returned', 'replacement'], required: true },
}, { _id: false });

const retailExchangeSchema = new mongoose.Schema({
  exchangeNumber: { type: String, required: true, unique: true, trim: true },
  clientExchangeId: { type: String, required: true, unique: true, trim: true },
  originalSale: { type: mongoose.Schema.Types.ObjectId, ref: 'SaleTransaction', required: true },
  replacementSale: { type: mongoose.Schema.Types.ObjectId, ref: 'SaleTransaction', required: true },
  returnRecord: { type: mongoose.Schema.Types.ObjectId, ref: 'SaleReturn', required: true },
  customer: { type: mongoose.Schema.Types.ObjectId, ref: 'Customer', default: null },
  outlet: { type: mongoose.Schema.Types.ObjectId, ref: 'Outlet', required: true },
  returnedLines: { type: [exchangeLineSchema], default: [] },
  replacementLines: { type: [exchangeLineSchema], default: [] },
  returnedValue: { type: Number, required: true, min: 0 },
  replacementValue: { type: Number, required: true, min: 0 },
  amountCollected: { type: Number, required: true, min: 0 },
  storeCreditIssued: { type: mongoose.Schema.Types.ObjectId, ref: 'StoreCredit', default: null },
  paymentMethod: { type: String, enum: ['none', 'cash', 'card', 'online-transfer'], default: 'none' },
  reason: { type: String, trim: true, maxlength: 500, default: '' },
  createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
}, { timestamps: true });

retailExchangeSchema.index({ originalSale: 1, createdAt: -1 });
retailExchangeSchema.index({ customer: 1, createdAt: -1 });

export default defineModel('RetailExchange', retailExchangeSchema);
