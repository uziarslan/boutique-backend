import { Router } from 'express';
import protect from '../middleware/auth.middleware.js';
import requirePermission, { requireAnyPermission } from '../middleware/permission.middleware.js';
import {
    searchCustomers,
    listCustomersForManagement,
    getCustomerManagementProfile,
    updateCustomerManagementProfile,
    getCustomer,
    getCustomerStoreCredits,
    upsertCustomer,
    addAddress,
    updateAddress,
    updateCustomer,
} from '../controllers/customer.controller.js';

const router = Router();

// All customer routes require a logged-in cashier JWT (same auth as POS).
router.use(protect);

router.get('/management', requireAnyPermission('customers.view', 'customers.edit'), listCustomersForManagement);
router.get('/management/:id', requireAnyPermission('customers.view', 'customers.edit'), getCustomerManagementProfile);
router.patch('/management/:id', requirePermission('customers.edit'), updateCustomerManagementProfile);
router.get('/search', searchCustomers);
router.get('/:id/store-credits', getCustomerStoreCredits);
router.get('/:id', getCustomer);
router.post('/', upsertCustomer);
router.post('/:id/addresses', addAddress);
router.patch('/:id/addresses/:addressId', updateAddress);
router.patch('/:id', updateCustomer);

export default router;
