const express = require('express');
const Joi = require('joi');
const { authenticate } = require('../../middlewares/auth');
const { apiLimiter, readLimiter } = require('../../middlewares/rateLimiter');
const validate = require('../../middlewares/validate');
const asyncHandler = require('../../utils/asyncHandler');
const push = require('../../utils/push');
const notificationService = require('./notification.service');

const router = express.Router();

const listQuerySchema = Joi.object({
  page: Joi.number().integer().min(1).default(1),
  limit: Joi.number().integer().min(1).max(100).default(20),
  unread_only: Joi.boolean().default(false),
});
const idParamSchema = Joi.object({ id: Joi.string().uuid().required() });

router.use(authenticate);

router.get('/', readLimiter, validate(listQuerySchema, 'query'), asyncHandler(async (req, res) => {
  const result = await notificationService.getNotifications(req.user.id, req.user.role, {
    page: req.query.page,
    limit: req.query.limit,
    unreadOnly: req.query.unread_only,
  });
  return res.json(result);
}));

router.put('/read-all', apiLimiter, asyncHandler(async (req, res) => {
  const count = await notificationService.markAllAsRead(req.user.id, req.user.role);
  return res.json({ message: `${count} notifications marked as read`, count });
}));

router.put('/:id/read', apiLimiter, validate(idParamSchema, 'params'), asyncHandler(async (req, res) => {
  const notification = await notificationService.markAsRead(req.params.id, req.user.id, req.user.role);
  if (!notification) {
    return res.status(404).json({ message: 'Notification not found', code: 'NOTIFICATION_NOT_FOUND' });
  }
  return res.json(notification);
}));

// --- Push on this device (works while the site is closed) ---
const subscriptionSchema = Joi.object({
  endpoint: Joi.string().uri({ scheme: ['https'] }).max(1000).required(),
  keys: Joi.object({
    p256dh: Joi.string().max(200).required(),
    auth: Joi.string().max(100).required(),
  }).required(),
  expirationTime: Joi.any().strip(),
});
const pushConfigured = (req, res, next) => (push.configured()
  ? next()
  : res.status(503).json({ message: 'Push notifications are not set up on the server', code: 'PUSH_NOT_CONFIGURED' }));

// { public_key }: null when push is not set up on the server.
router.get('/push/key', readLimiter, (req, res) => res.json({ data: { public_key: push.publicKey() } }));

router.post('/push/subscriptions', apiLimiter, pushConfigured, validate(subscriptionSchema), asyncHandler(async (req, res) => {
  await push.subscribe(req.user, req.body, req.get('user-agent'));
  return res.status(201).json({ data: { subscribed: true } });
}));

router.delete('/push/subscriptions', apiLimiter, validate(Joi.object({ endpoint: Joi.string().max(1000).required() })),
  asyncHandler(async (req, res) => {
    await push.unsubscribe(req.user, req.body.endpoint);
    return res.json({ data: { subscribed: false } });
  }));

// Sends a test notification to every device of the caller.
router.post('/push/test', apiLimiter, pushConfigured, asyncHandler(async (req, res) => {
  const { sent } = await push.sendToRecipients([{
    userId: req.user.id,
    userRole: req.user.role,
    type: 'PUSH_TEST',
    title: 'إشعار تجربة من كيورفي',
    body: 'الإشعارات تعمل على هذا الجهاز.',
    data: {},
  }]);
  if (!sent) return res.status(409).json({ message: 'No device has notifications turned on', code: 'PUSH_NO_DEVICE' });
  return res.json({ data: { sent } });
}));

router.delete('/:id', apiLimiter, validate(idParamSchema, 'params'), asyncHandler(async (req, res) => {
  const deleted = await notificationService.deleteNotification(req.params.id, req.user.id, req.user.role);
  if (!deleted) {
    return res.status(404).json({ message: 'Notification not found', code: 'NOTIFICATION_NOT_FOUND' });
  }
  return res.json({ message: 'Notification deleted successfully' });
}));

module.exports = router;
