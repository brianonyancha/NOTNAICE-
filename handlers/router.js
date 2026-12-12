const oldHandler = require('./message');
const handleSticker = require('./stickers');
const { handleUpgrade } = require('../lib/upgrade');

module.exports = async function routeMessage(sock, message) {
  try {
    const stickerHandled = await handleSticker(sock, message);
    if (stickerHandled) return;
  } catch (error) {
    console.error('Sticker handler error:', error);
  }

  try {
    const upgradeHandled = await handleUpgrade(sock, message);
    if (upgradeHandled) return;
  } catch (error) {
    console.error('Upgrade handler error:', error);
    return;
  }

  return oldHandler(sock, message);
};
