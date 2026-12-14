import mongoose from 'mongoose';
import Customer from '../models/Customer.js';
import StoreCredit from '../models/StoreCredit.js';
import SaleTransaction from '../models/SaleTransaction.js';
import RetailVariant from '../models/RetailVariant.js';
import RetailProduct from '../models/RetailProduct.js';
import MenuItem from '../models/MenuItem.js';

// ─── GET /api/customers/search?phone=<query> ──────────────────────────────────
// Cashier searches by phone (partial match).
// Returns up to 10 matches.
export const searchCustomers = async (req, res) => {
    const query = String(req.query.q ?? req.query.phone ?? '').trim();
    if (query.length < 3) {
        return res.status(400).json({ success: false, message: 'Enter at least 3 characters to search.' });
    }

    const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const customers = await Customer.find({
        $or: [
            { phone: { $regex: escaped, $options: 'i' } },
            { name: { $regex: escaped, $options: 'i' } },
            { email: { $regex: escaped, $options: 'i' } },
        ],
    })
        .select('name phone email addresses pointsBalance lifetimePointsEarned lifetimePointsRedeemed membershipCardNumber membershipCardIssuedAt pointsExpireAt')
        .limit(10)
        .lean();

    return res.json({ success: true, data: customers });
};

// ─── GET /api/customers/management?page=1&limit=25&search=<query> ─────────────
// Paginated customer directory for management users.
export const listCustomersForManagement = async (req, res) => {
    const page = Math.max(1, Number.parseInt(req.query.page, 10) || 1);
    const limit = Math.min(100, Math.max(1, Number.parseInt(req.query.limit, 10) || 25));
    const query = String(req.query.search ?? req.query.q ?? '').trim();
    const customerFilter = {};

    if (query) {
        const escaped = query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        customerFilter.$or = [
            { name: { $regex: escaped, $options: 'i' } },
            { phone: { $regex: escaped, $options: 'i' } },
            { email: { $regex: escaped, $options: 'i' } },
            { 'addresses.street': { $regex: escaped, $options: 'i' } },
            { 'addresses.area': { $regex: escaped, $options: 'i' } },
            { 'addresses.city': { $regex: escaped, $options: 'i' } },
        ];
    }

    const customerDocs = await Customer.find(customerFilter)
            .select('name phone email addresses pointsBalance createdAt')
            .sort({ createdAt: -1, _id: -1 })
            .lean();
    const customerIds = customerDocs.map((customer) => customer._id);
    const orderMatch = { customer: { $in: customerIds }, status: 'completed' };
    if (req.query.from) orderMatch.businessDate = { ...(orderMatch.businessDate || {}), $gte: String(req.query.from) };
    if (req.query.to) orderMatch.businessDate = { ...(orderMatch.businessDate || {}), $lte: String(req.query.to) };
    if (req.query.outlet && mongoose.Types.ObjectId.isValid(req.query.outlet)) {
        orderMatch.outlet = new mongoose.Types.ObjectId(req.query.outlet);
    }
    if (req.query.orderType) orderMatch.orderType = String(req.query.orderType);

    const activity = customerIds.length ? await SaleTransaction.aggregate([
        { $match: orderMatch },
        { $sort: { createdAt: 1, _id: 1 } },
        {
            $group: {
                _id: '$customer',
                orderCount: { $sum: 1 },
                totalSpend: { $sum: '$totalAmount' },
                averageOrderValue: { $avg: '$totalAmount' },
                lastOrderAt: { $max: '$createdAt' },
                lastBusinessDate: { $max: '$businessDate' },
                orderDates: { $push: '$createdAt' },
            },
        },
    ]) : [];
    const statsByCustomer = new Map(activity.map((row) => [String(row._id), row]));
    let customers = customerDocs.map((customer) => {
        const stats = statsByCustomer.get(String(customer._id));
        let intervalDays = null;
        if (stats?.orderDates?.length > 1) {
            const gaps = stats.orderDates.slice(1).map((date, index) => date - stats.orderDates[index]);
            intervalDays = gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length / 86_400_000;
        }
        return {
            ...customer,
            activity: {
                orderCount: stats?.orderCount || 0,
                totalSpend: Math.round((stats?.totalSpend || 0) * 100) / 100,
                averageOrderValue: Math.round((stats?.averageOrderValue || 0) * 100) / 100,
                lastOrderAt: stats?.lastOrderAt || null,
                lastBusinessDate: stats?.lastBusinessDate || '',
                averageOrderIntervalDays: intervalDays == null ? null : Math.round(intervalDays * 100) / 100,
            },
        };
    });

    const numeric = (value) => value !== undefined && value !== '' && Number.isFinite(Number(value)) ? Number(value) : null;
    const minOrders = numeric(req.query.minOrders);
    const maxOrders = numeric(req.query.maxOrders);
    const minSpend = numeric(req.query.minSpend);
    const maxSpend = numeric(req.query.maxSpend);
    const customerType = String(req.query.customerType || 'all');
    const lastFrom = String(req.query.lastOrderFrom || '');
    const lastTo = String(req.query.lastOrderTo || '');
    customers = customers.filter((customer) => {
        const { orderCount, totalSpend, lastBusinessDate } = customer.activity;
        if (customerType === 'repeat' && orderCount < 2) return false;
        if (customerType === 'one-time' && orderCount !== 1) return false;
        if (minOrders != null && orderCount < minOrders) return false;
        if (maxOrders != null && orderCount > maxOrders) return false;
        if (minSpend != null && totalSpend < minSpend) return false;
        if (maxSpend != null && totalSpend > maxSpend) return false;
        if (lastFrom && (!lastBusinessDate || lastBusinessDate < lastFrom)) return false;
        if (lastTo && (!lastBusinessDate || lastBusinessDate > lastTo)) return false;
        return true;
    });

    const sort = String(req.query.sort || 'recent');
    customers.sort((a, b) => {
        if (sort === 'orders') return b.activity.orderCount - a.activity.orderCount || b.createdAt - a.createdAt;
        if (sort === 'spend') return b.activity.totalSpend - a.activity.totalSpend || b.createdAt - a.createdAt;
        if (sort === 'name') return String(a.name || '').localeCompare(String(b.name || ''));
        if (sort === 'oldest') return new Date(a.createdAt) - new Date(b.createdAt);
        return new Date(b.activity.lastOrderAt || b.createdAt) - new Date(a.activity.lastOrderAt || a.createdAt);
    });

    const activeCustomers = customers.filter((customer) => customer.activity.orderCount > 0);
    const repeatCustomers = activeCustomers.filter((customer) => customer.activity.orderCount > 1);
    const totalOrders = activeCustomers.reduce((sum, customer) => sum + customer.activity.orderCount, 0);
    const totalSpend = activeCustomers.reduce((sum, customer) => sum + customer.activity.totalSpend, 0);
    const intervalValues = repeatCustomers.map((customer) => customer.activity.averageOrderIntervalDays).filter(Number.isFinite);
    const summary = {
        totalProfiles: customers.length,
        uniqueCustomers: activeCustomers.length,
        repeatCustomers: repeatCustomers.length,
        oneTimeCustomers: activeCustomers.filter((customer) => customer.activity.orderCount === 1).length,
        averageOrders: activeCustomers.length ? Math.round((totalOrders / activeCustomers.length) * 100) / 100 : 0,
        averageOrderIntervalDays: intervalValues.length ? Math.round((intervalValues.reduce((sum, value) => sum + value, 0) / intervalValues.length) * 100) / 100 : null,
        totalSpend: Math.round(totalSpend * 100) / 100,
    };
    const total = customers.length;
    const pagedCustomers = customers.slice((page - 1) * limit, page * limit);

    return res.json({
        success: true,
        data: pagedCustomers,
        pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
        summary,
    });
};

// ─── GET /api/customers/management/:id ────────────────────────────────────────
// Full customer profile and lifetime order history for the management drawer.
export const getCustomerManagementProfile = async (req, res) => {
    const customer = await Customer.findById(req.params.id)
        .select('name phone email addresses pointsBalance lifetimePointsEarned lifetimePointsRedeemed membershipCardNumber membershipCardIssuedAt pointsExpireAt createdAt')
        .lean();
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });

    const [summaryRows, orders, usualItems, storeCredits] = await Promise.all([
        SaleTransaction.aggregate([
            { $match: { customer: customer._id, status: 'completed' } },
            { $group: {
                _id: null,
                orderCount: { $sum: 1 },
                totalSpend: { $sum: '$totalAmount' },
                averageOrderValue: { $avg: '$totalAmount' },
                firstOrderAt: { $min: '$createdAt' },
                lastOrderAt: { $max: '$createdAt' },
                orderDates: { $push: '$createdAt' },
            } },
        ]),
        SaleTransaction.find({ customer: customer._id, status: { $in: ['completed', 'refunded'] } })
            .select('transactionNumber businessDate createdAt status totalAmount subtotal taxAmount deliveryChargeAmount orderType deliveryAddressText deliveryAddress items outlet')
            .populate('outlet', 'name')
            .populate({ path: 'items.menuItem', model: MenuItem, select: 'name imageUrl' })
            .populate({ path: 'items.retailVariant', model: RetailVariant, select: 'product title sku options', populate: { path: 'product', model: RetailProduct, select: 'title imageUrl' } })
            .sort({ createdAt: -1, _id: -1 })
            .limit(100)
            .lean(),
        SaleTransaction.aggregate([
            { $match: { customer: customer._id, status: 'completed' } },
            { $unwind: '$items' },
            { $group: { _id: '$items.name', quantity: { $sum: '$items.qty' }, orders: { $sum: 1 } } },
            { $sort: { quantity: -1, orders: -1, _id: 1 } },
            { $limit: 8 },
        ]),
        StoreCredit.find({
            customer: customer._id,
            status: 'active',
            balance: { $gt: 0 },
            $or: [{ expiresAt: null }, { expiresAt: { $gt: new Date() } }],
        })
            .select('code currency issuedAmount balance expiresAt createdAt outlet')
            .populate('outlet', 'name')
            .sort({ createdAt: -1 })
            .lean(),
    ]);
    const stats = summaryRows[0] || { orderCount: 0, totalSpend: 0, averageOrderValue: 0, orderDates: [] };
    let intervalDays = null;
    if (stats.orderDates?.length > 1) {
        const dates = stats.orderDates.sort((a, b) => a - b);
        const gaps = dates.slice(1).map((date, index) => date - dates[index]);
        intervalDays = Math.round((gaps.reduce((sum, gap) => sum + gap, 0) / gaps.length / 86_400_000) * 100) / 100;
    }
    return res.json({
        success: true,
        data: {
            customer,
            lifetime: {
                orderCount: stats.orderCount,
                totalSpend: Math.round((stats.totalSpend || 0) * 100) / 100,
                averageOrderValue: Math.round((stats.averageOrderValue || 0) * 100) / 100,
                averageOrderIntervalDays: intervalDays,
                firstOrderAt: stats.firstOrderAt || null,
                lastOrderAt: stats.lastOrderAt || null,
            },
            orders,
            usualItems,
            storeCredits,
            storeCreditBalance: Math.round(storeCredits.reduce((sum, credit) => sum + Number(credit.balance || 0), 0) * 100) / 100,
        },
    });
};

// ─── PATCH /api/customers/management/:id ──────────────────────────────────────
// Management profile editor; POS customer updates remain on the existing route.
export const updateCustomerManagementProfile = async (req, res) => {
    const customer = await Customer.findById(req.params.id);
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });

    const { name, phone, email, address } = req.body;
    if (name !== undefined) customer.name = String(name).trim();
    if (email !== undefined) customer.email = String(email).trim().toLowerCase();
    if (phone !== undefined) {
        const normalizedPhone = String(phone).trim();
        if (!normalizedPhone) return res.status(400).json({ success: false, message: 'Phone number is required.' });
        const duplicate = await Customer.exists({ _id: { $ne: customer._id }, phone: normalizedPhone });
        if (duplicate) return res.status(409).json({ success: false, message: 'A customer with this phone number already exists.' });
        customer.phone = normalizedPhone;
    }
    if (address && typeof address === 'object') {
        let targetAddress = customer.addresses.find((row) => row.isDefault) || customer.addresses[0];
        const hasDetails = [address.street, address.area, address.city].some((value) => String(value || '').trim());
        if (!targetAddress && hasDetails) {
            customer.addresses.push({ label: 'Home', isDefault: true });
            targetAddress = customer.addresses[customer.addresses.length - 1];
        }
        if (targetAddress) {
            targetAddress.street = String(address.street || '').trim();
            targetAddress.area = String(address.area || '').trim();
            targetAddress.city = String(address.city || '').trim();
        }
    }

    await customer.save();
    return res.json({
        success: true,
        data: await Customer.findById(customer._id)
            .select('name phone email addresses pointsBalance lifetimePointsEarned lifetimePointsRedeemed membershipCardNumber membershipCardIssuedAt pointsExpireAt createdAt')
            .lean(),
    });
};

// ─── GET /api/customers/:id ───────────────────────────────────────────────────
export const getCustomer = async (req, res) => {
    const customer = await Customer.findById(req.params.id)
        .select('name phone email addresses pointsBalance lifetimePointsEarned lifetimePointsRedeemed membershipCardNumber membershipCardIssuedAt pointsExpireAt')
        .lean();
    if (!customer) {
        return res.status(404).json({ success: false, message: 'Customer not found.' });
    }
    return res.json({ success: true, data: customer });
};

export const getCustomerStoreCredits = async (req, res) => {
    const customer = await Customer.exists({ _id: req.params.id });
    if (!customer) return res.status(404).json({ success: false, message: 'Customer not found.' });
    const credits = await StoreCredit.find({ customer: req.params.id })
        .select('code currency issuedAmount balance status expiresAt outlet createdAt')
        .populate('outlet', 'name code')
        .sort({ createdAt: -1 })
        .limit(100)
        .lean();
    return res.json({ success: true, data: credits });
};

// ─── POST /api/customers ──────────────────────────────────────────────────────
// Create or update by phone.  If phone already exists, update name/email.
export const upsertCustomer = async (req, res) => {
    const { phone, name, email } = req.body;
    if (!phone) {
        return res.status(400).json({ success: false, message: 'phone is required.' });
    }

    const update = {};
    if (name !== undefined) update.name = name;
    if (email !== undefined) update.email = email;

    const customer = await Customer.findOneAndUpdate(
        { phone: phone.trim() },
        { $set: update, $setOnInsert: { phone: phone.trim() } },
        { upsert: true, returnDocument: 'after', runValidators: true }
    ).select('name phone email addresses pointsBalance lifetimePointsEarned lifetimePointsRedeemed membershipCardNumber membershipCardIssuedAt pointsExpireAt');

    return res.status(200).json({ success: true, data: customer });
};

// ─── POST /api/customers/:id/addresses ───────────────────────────────────────
// Add a new address to a customer.
export const addAddress = async (req, res) => {
    const { label, street, area, city, isDefault } = req.body;

    const customer = await Customer.findById(req.params.id);
    if (!customer) {
        return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    // If new address is default, unset all others.
    if (isDefault) {
        customer.addresses.forEach((a) => { a.isDefault = false; });
    }

    customer.addresses.push({ label, street, area, city, isDefault: !!isDefault });
    await customer.save();

    return res.status(201).json({ success: true, data: customer.addresses });
};

// ─── PATCH /api/customers/:id/addresses/:addressId ────────────────────────────
// Update an existing saved delivery address.
export const updateAddress = async (req, res) => {
    const { label, street, area, city, isDefault } = req.body;
    const customer = await Customer.findById(req.params.id);
    if (!customer) {
        return res.status(404).json({ success: false, message: 'Customer not found.' });
    }

    const address = customer.addresses.id(req.params.addressId);
    if (!address) {
        return res.status(404).json({ success: false, message: 'Address not found.' });
    }

    if (isDefault === true) {
        customer.addresses.forEach((row) => { row.isDefault = false; });
    }
    if (label !== undefined) address.label = label;
    if (street !== undefined) address.street = street;
    if (area !== undefined) address.area = area;
    if (city !== undefined) address.city = city;
    if (isDefault !== undefined) address.isDefault = !!isDefault;

    await customer.save();
    return res.json({ success: true, data: customer.addresses });
};

// ─── PATCH /api/customers/:id ─────────────────────────────────────────────────
// Update name / email.
export const updateCustomer = async (req, res) => {
    const { name, email } = req.body;
    const update = {};
    if (name !== undefined) update.name = name;
    if (email !== undefined) update.email = email;

    const customer = await Customer.findByIdAndUpdate(
        req.params.id,
        { $set: update },
        { returnDocument: 'after', runValidators: true }
    ).select('name phone email addresses pointsBalance lifetimePointsEarned lifetimePointsRedeemed membershipCardNumber membershipCardIssuedAt pointsExpireAt');

    if (!customer) {
        return res.status(404).json({ success: false, message: 'Customer not found.' });
    }
    return res.json({ success: true, data: customer });
};
