// Prints a password hash to paste into ADMIN_PASSWORD_HASH (e.g. in Render's Environment settings).
// Usage: npm run hash-password -- 'your password'
const auth = require('../lib/auth');
const crypto = require('crypto');

const password = process.argv[2];
if (!password) {
  console.error("Usage: npm run hash-password -- 'your password'");
  process.exit(1);
}
const bad = auth.checkNewPassword(password);
if (bad) {
  console.error(bad);
  process.exit(1);
}
console.log(`ADMIN_PASSWORD_HASH=${auth.hashPassword(password)}`);
console.log(`SESSION_SECRET=${crypto.randomBytes(32).toString('hex')}`);
