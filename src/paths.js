const path = require('node:path');
// Product image uploads. On Vercel only /tmp is writable (ephemeral — preview use only).
const UPLOAD_DIR = process.env.UPLOAD_DIR || (process.env.VERCEL ? '/tmp/uploads' : path.join(__dirname, '..', 'uploads'));
module.exports = { UPLOAD_DIR };
