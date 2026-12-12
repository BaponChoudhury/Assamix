// Product image storage: Vercel Blob when BLOB_READ_WRITE_TOKEN is set, otherwise the local uploads/ folder.
const path = require('node:path');
const fs = require('node:fs/promises');
const crypto = require('node:crypto');
const { UPLOAD_DIR } = require('./paths');

const IMAGE_TYPES = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp' };
const useBlob = () => Boolean(process.env.BLOB_READ_WRITE_TOKEN);

async function saveImage(file) {
  const name = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}${IMAGE_TYPES[file.mimetype]}`;
  if (useBlob()) {
    const { put } = require('@vercel/blob');
    const blob = await put(`products/${name}`, file.buffer, { access: 'public', contentType: file.mimetype, addRandomSuffix: false });
    return blob.url;
  }
  await fs.mkdir(UPLOAD_DIR, { recursive: true });
  await fs.writeFile(path.join(UPLOAD_DIR, name), file.buffer);
  return `/uploads/${name}`;
}

async function removeImage(image) {
  try {
    if (image?.startsWith('/uploads/')) {
      await fs.rm(path.join(UPLOAD_DIR, path.basename(image)), { force: true });
    } else if (useBlob() && /^https:\/\/[^/]+\.blob\.vercel-storage\.com\//.test(image || '')) {
      await require('@vercel/blob').del(image);
    }
  } catch (err) {
    console.warn('Could not delete image', image, err.message);
  }
}

module.exports = { IMAGE_TYPES, saveImage, removeImage };
