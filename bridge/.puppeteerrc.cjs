// Keep the browser that WhatsApp runs in inside this folder, so the bridge also works
// when Windows starts it in the background (as the SYSTEM account) after a restart.
const { join } = require('path');
module.exports = { cacheDirectory: join(__dirname, '.cache', 'puppeteer') };
