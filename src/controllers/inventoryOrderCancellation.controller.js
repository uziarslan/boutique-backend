import mongoose from 'mongoose';
import SaleTransaction from '../models/SaleTransaction.js';
import { voidTransaction } from './sale.controller.js';

// The Waste Log collects the preparation confirmation needed to reverse a
// punched order. KDS is not part of the boutique workflow.
export const cancelPunchedOrder = async (req, res) => {
  if (!mongoose.isValidObjectId(req.params.id)) {
    return res.status(400).json({ success: false, message: 'Invalid transaction ID.' });
  }
  const sale = await SaleTransaction.findById(req.params.id).select('outlet status').lean();
  if (!sale) return res.status(404).json({ success: false, message: 'Transaction not found.' });
  if (!['completed', 'out-for-delivery'].includes(sale.status)) {
    return res.status(409).json({ success: false, message: `Cannot void a transaction with status '${sale.status}'.` });
  }

  return voidTransaction(req, res);
};
