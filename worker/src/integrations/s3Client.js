/**
 * @file worker/src/integrations/s3Client.js
 * ReceiptStoragePort implementation for retrieving receipt files from S3 or MinIO.
 */

import { config } from '../config/index.js';

/**
 * Creates an S3 storage client implementing ReceiptStoragePort.
 *
 * @param {object} [customConfig]
 * @returns {import('@flowclaim/shared-types').ReceiptStoragePort}
 */
export function createReceiptStorageClient(customConfig = {}) {
  const s3Config = customConfig.s3 || config.s3;

  return {
    /**
     * Retrieves receipt file bytes and content type by objectKey.
     *
     * @param {string} objectKey
     * @returns {Promise<{ bytes: Uint8Array, contentType: string }>}
     */
    async getObject(objectKey) {
      if (!objectKey) {
        throw new Error('objectKey is required to retrieve receipt object');
      }

      // Check for in-memory or fixture test overrides
      if (customConfig.mockObjects && customConfig.mockObjects[objectKey]) {
        const mock = customConfig.mockObjects[objectKey];
        return {
          bytes: mock.bytes instanceof Uint8Array ? mock.bytes : new Uint8Array(Buffer.from(mock.bytes)),
          contentType: mock.contentType || 'image/jpeg',
        };
      }

      // Only the configured backend may receive the internal token.
      const backend = new URL(customConfig.internalApiUrl || config.internalApiUrl);
      const receipt = new URL(objectKey, backend.origin);
      if (receipt.origin !== backend.origin || !receipt.pathname.startsWith('/uploads/receipts/')) {
        throw new Error('Receipt is not on the trusted backend; configure authenticated object storage');
      }
      const res = await fetch(receipt, {
        headers: { Authorization: `Bearer ${customConfig.internalApiToken || config.internalApiToken}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15000),
      });
      if (!res.ok) throw new Error(`Receipt retrieval failed: HTTP ${res.status}`);
      return {
        bytes: new Uint8Array(await res.arrayBuffer()),
        contentType: res.headers.get('content-type') || 'application/octet-stream',
      };
    },
  };
}
