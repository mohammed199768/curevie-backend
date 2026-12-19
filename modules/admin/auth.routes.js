const express = require('express');
const Joi = require('joi');
const validate = require('../../middlewares/validate');
const { authenticate, guestOrAuthenticated } = require('../../middlewares/auth');
const {
  loginLimiter,
  loginAccountLimiter,
  registerLimiter,
  refreshLimiter,
  logoutLimiter,
  accountActionLimiter,
  readLimiter,
} = require('../../middlewares/rateLimiter');
const { loginSchema, registerSchema, changePasswordSchema, phone } = require('../../utils/schemas');
const asyncHandler = require('../../utils/asyncHandler');
const authController = require('./auth.controller');

const router = express.Router();

const trackingToken = Joi.string().pattern(/^[A-Za-z0-9_-]{20,64}$/).required();
const code = Joi.string().trim().pattern(/^\d{6}$/);

router.post('/login', loginLimiter, loginAccountLimiter, validate(loginSchema), asyncHandler(authController.login));
router.post('/register', registerLimiter, validate(registerSchema), asyncHandler(authController.register));
// Accounts that are a phone number (made from a guest order, signed in by a code).
router.post(
  '/order-account/code',
  registerLimiter,
  validate(Joi.object({ tracking_token: trackingToken })),
  asyncHandler(authController.orderAccountCode)
);
router.post(
  '/order-account',
  registerLimiter,
  validate(Joi.object({ tracking_token: trackingToken, code: code.optional() })),
  asyncHandler(authController.orderAccount)
);
router.post(
  '/phone-login',
  loginLimiter,
  validate(Joi.object({ phone: phone.required(), code: code.required() })),
  asyncHandler(authController.phoneLogin)
);
router.post('/refresh', refreshLimiter, asyncHandler(authController.refresh));
router.post('/logout', guestOrAuthenticated, logoutLimiter, asyncHandler(authController.logout));
router.post('/logout-all', authenticate, accountActionLimiter, asyncHandler(authController.logoutAll));
router.put(
  '/change-password',
  authenticate,
  accountActionLimiter,
  validate(changePasswordSchema),
  asyncHandler(authController.changePassword)
);
router.get('/me', authenticate, readLimiter, asyncHandler(authController.me));

module.exports = router;
