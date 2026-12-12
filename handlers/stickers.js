const fs = require('fs');
const os = require('os');
const path = require('path');
const { promisify } = require('util');
const { execFile } = require('child_process');
const { downloadMediaMessage } = require('@whiskeysockets/baileys');

const run = promisify(execFile);

function unwrap(message) {
  let content = message?.message;
  if (!content) return null;

  while (content.ephemeralMessage) {
    content = content.ephemeralMessage.message;
  }

  if (
    content.viewOnceMessage ||
    content.viewOnceMessageV2 ||
    content.viewOnceMessageV2Extension
  ) return null;

  return content;
}

function findMedia(message) {
  const content = unwrap(message);
  if (!content) return null;

  if (content.imageMessage) return 'image';
  if (content.stickerMessage) return 'sticker';

  return null;
}

async function getBuffer(sock, message) {
  return downloadMediaMessage(
    message,
    'buffer',
    {},
    {
      logger: sock.logger || console,
      reuploadRequest: sock.updateMediaMessage
    }
  );
}

async function handleSticker(sock, message) {
  const jid = message.key.remoteJid;
  const text =
    message.message?.conversation ||
    message.message?.extendedTextMessage?.text ||
    message.message?.imageMessage?.caption ||
    '';

  const parts = text.trim().split(/\s+/);
  const command = (parts.shift() || '').slice(1).toLowerCase();

  if (!['sticker', 's', 'take', 'toimg'].includes(command)) {
    return false;
  }

  const quoted = message.message?.extendedTextMessage?.contextInfo?.quotedMessage;
  const target = quoted
    ? {
        key: {
          remoteJid: jid,
          id: message.message.extendedTextMessage.contextInfo.stanzaId,
          participant: message.message.extendedTextMessage.contextInfo.participant
        },
        message: quoted
      }
    : message;

  const mediaType = findMedia(target);

  if (!mediaType) {
    await sock.sendMessage(jid, {
      text: '📸 Reply to an image or sticker with this command.'
    }, { quoted: message });
    return true;
  }

  if (command === 'toimg' && mediaType !== 'sticker') {
    await sock.sendMessage(jid, {
      text: 'Reply to a static WebP sticker using .toimg.'
    }, { quoted: message });
    return true;
  }

  if (command !== 'toimg' && mediaType !== 'image') {
    if (command === 'take' && mediaType === 'sticker') {
      // Custom metadata is handled below.
    } else {
      await sock.sendMessage(jid, {
        text: 'Reply to an image to create a sticker.'
      }, { quoted: message });
      return true;
    }
  }

  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'notnaice-sticker-'));
  const input = path.join(temp, 'input');
  const output = path.join(temp, 'output.webp');

  try {
    await sock.sendMessage(jid, {
      text: '🎨 Creating your sticker...'
    }, { quoted: message });

    const buffer = await getBuffer(sock, target);
    fs.writeFileSync(input, buffer);

    if (command === 'toimg') {
      const png = path.join(temp, 'output.png');

      await run('ffmpeg', [
        '-y', '-i', input,
        '-frames:v', '1',
        '-vf', 'scale=512:512:force_original_aspect_ratio=decrease',
        png
      ]);

      await sock.sendMessage(jid, {
        image: fs.readFileSync(png),
        mimetype: 'image/png',
        caption: '✅ Converted from sticker to image.'
      }, { quoted: message });

      return true;
    }

    await run('ffmpeg', [
      '-y', '-i', input,
      '-vf',
      'scale=512:512:force_original_aspect_ratio=decrease,pad=512:512:(ow-iw)/2:(oh-ih)/2:color=0x00000000,format=yuva420p',
      '-frames:v', '1',
      '-c:v', 'libwebp',
      '-quality', '85',
      '-compression_level', '6',
      output
    ]);

    if (command === 'take') {
      const metadata = parts.join(' ').split('|');
      const pack = (metadata[0] || 'NOTNAICE Stickers').trim();
      const author = (metadata[1] || 'NOTNAICE').trim();

      const escapeXml = value => String(value)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');

      const xmp = path.join(temp, 'metadata.xmp');
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
<rdf:Description rdf:about=""
xmlns:sticker="http://ns.whatsapp.net/sticker/1.0/">
<sticker:pack-id>notnaice-${Date.now()}</sticker:pack-id>
<sticker:pack-name>${escapeXml(pack)}</sticker:pack-name>
<sticker:pack-publisher>${escapeXml(author)}</sticker:pack-publisher>
<sticker:emojis>✨</sticker:emojis>
</rdf:Description>
</rdf:RDF>
</x:xmpmeta>`;

      fs.writeFileSync(xmp, xml);

      const tagged = path.join(temp, 'tagged.webp');

      await run('webpmux', [
        '-set', 'xmp', xmp,
        output,
        '-o', tagged
      ]);

      await sock.sendMessage(jid, {
        sticker: fs.readFileSync(tagged)
      }, { quoted: message });
    } else {
      await sock.sendMessage(jid, {
        sticker: fs.readFileSync(output)
      }, { quoted: message });
    }

    return true;
  } catch (error) {
    console.error('Sticker error:', error);
    await sock.sendMessage(jid, {
      text: `❌ Sticker operation failed: ${error.message}`
    }, { quoted: message });
    return true;
  } finally {
    fs.rmSync(temp, { recursive: true, force: true });
  }
}

module.exports = handleSticker;
