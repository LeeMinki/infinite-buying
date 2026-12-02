import { Router } from 'express';
import { requireAuth } from '../auth/authMiddleware.js';
import { compareEtfs, configure, overview } from '../services/krEtfService.js';

const router = Router();
router.use(requireAuth);
router.get('/', (req, res) => res.json(overview(req.userId)));
router.put('/', async (req, res, next) => {
  try {
    res.json(await configure(req.userId, req.body));
  } catch (err) {
    next(err);
  }
});
router.post('/compare', async (req, res, next) => {
  try {
    res.json(await compareEtfs(req.userId, req.body || {}));
  } catch (err) {
    next(err);
  }
});
export default router;
