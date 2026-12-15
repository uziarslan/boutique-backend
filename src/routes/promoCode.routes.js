import { Router } from 'express';
import protect from '../middleware/auth.middleware.js';
import requirePermission, { requireAnyPermission } from '../middleware/permission.middleware.js';
import { listPromos, savePromo, promoHistory, generatePromo, promoOptions } from '../controllers/promoCode.controller.js';

const router = Router();
router.use(protect);
router.get('/', requireAnyPermission('promos.view', 'promos.manage'), listPromos);
router.get('/options', requirePermission('promos.manage'), promoOptions);
router.get('/generate', requirePermission('promos.manage'), generatePromo);
router.get('/:id/history', requireAnyPermission('promos.view', 'promos.manage'), promoHistory);
router.post('/', requirePermission('promos.manage'), savePromo);
router.put('/:id', requirePermission('promos.manage'), savePromo);
export default router;
