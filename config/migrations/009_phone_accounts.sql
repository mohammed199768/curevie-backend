-- Patient accounts made from an order: the account is the phone number and sign-in is a one-time code
-- (WhatsApp, then SMS). Such accounts have no email and no password; older accounts keep both.

ALTER TABLE patients ALTER COLUMN email DROP NOT NULL;
ALTER TABLE patients ALTER COLUMN password DROP NOT NULL;

-- Every account must still have a way in: an email (with its password) or a verified phone.
ALTER TABLE patients DROP CONSTRAINT IF EXISTS patients_sign_in_check;
ALTER TABLE patients ADD CONSTRAINT patients_sign_in_check
  CHECK (email IS NOT NULL OR phone_verified_number IS NOT NULL);

-- Phone sign-in looks accounts up by the verified number.
CREATE INDEX IF NOT EXISTS idx_patients_phone_verified_number
  ON patients (phone_verified_number) WHERE phone_verified_number IS NOT NULL;
