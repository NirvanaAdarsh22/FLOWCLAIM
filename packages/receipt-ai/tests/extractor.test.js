/**
 * @fileoverview Unit tests for Receipt Extractor and validation error taxonomy.
 */

import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { createReceiptExtractor } from '../src/extraction/extractor.js';
import { GoogleGeminiClient, MockGeminiClient } from '../src/gemini/client.js';

describe('Receipt AI: Extractor & Validation Taxonomy', () => {
  const dummyBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]); // PDF magic number

  test('rejects unsupported content type with UNSUPPORTED_FILE', async () => {
    const client = new MockGeminiClient();
    const extractor = createReceiptExtractor({ client });

    const res = await extractor.extract({
      claimId: 'claim-123',
      bytes: dummyBytes,
      contentType: 'text/csv',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'UNSUPPORTED_FILE');
    assert.equal(res.retryable, false);
  });

  test('rejects empty byte buffer with MALFORMED_OUTPUT', async () => {
    const client = new MockGeminiClient();
    const extractor = createReceiptExtractor({ client });

    const res = await extractor.extract({
      claimId: 'claim-123',
      bytes: new Uint8Array([]),
      contentType: 'application/pdf',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'MALFORMED_OUTPUT');
    assert.equal(res.retryable, false);
  });

  test('successfully extracts and validates compliant receipt', async () => {
    const client = new MockGeminiClient({
      defaultFileResponse: JSON.stringify({
        merchant: 'Uber India Systems',
        transactionDate: '2026-11-10',
        currency: 'INR',
        subtotalMinor: 45000,
        taxMinor: 5000,
        totalMinor: 50000,
        lineItems: [{ description: 'Airport Ride', quantity: 1, amountMinor: 50000 }],
        fieldConfidence: { merchant: 0.99, totalMinor: 0.99 },
      }),
    });
    const extractor = createReceiptExtractor({ client, config: { totalToleranceMinor: 0 } });

    const res = await extractor.extract({
      claimId: 'claim-uber-1',
      bytes: dummyBytes,
      contentType: 'application/pdf',
    });

    assert.equal(res.ok, true);
    assert.equal(res.data.merchant, 'Uber India Systems');
    assert.equal(res.data.totalMinor, 50000);
    assert.equal(res.data.currency, 'INR');
    assert.equal(res.data.lineItems.length, 1);
  });

  test('maps Gemini transport/timeout error to retryable MODEL_UNAVAILABLE', async () => {
    const client = new MockGeminiClient({ simulateUnavailable: true });
    const extractor = createReceiptExtractor({ client });

    const res = await extractor.extract({
      claimId: 'claim-retry-1',
      bytes: dummyBytes,
      contentType: 'image/jpeg',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'MODEL_UNAVAILABLE');
    assert.equal(res.retryable, true);
  });

  test('rejects malformed non-JSON output with non-retryable MALFORMED_OUTPUT', async () => {
    const client = new MockGeminiClient({
      defaultFileResponse: 'Sorry, I cannot read this receipt image clearly.',
    });
    const extractor = createReceiptExtractor({ client });

    const res = await extractor.extract({
      claimId: 'claim-bad-json',
      bytes: dummyBytes,
      contentType: 'image/png',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'MALFORMED_OUTPUT');
    assert.equal(res.retryable, false);
  });

  test('rejects inconsistent totals with INCONSISTENT_TOTALS', async () => {
    const client = new MockGeminiClient({
      defaultFileResponse: JSON.stringify({
        merchant: 'Hotel Taj',
        transactionDate: '2026-11-10',
        currency: 'INR',
        subtotalMinor: 100000,
        taxMinor: 10000,
        totalMinor: 150000, // Expected 110000, discrepancy is 40000
        lineItems: [],
      }),
    });
    const extractor = createReceiptExtractor({ client, config: { totalToleranceMinor: 100 } });

    const res = await extractor.extract({
      claimId: 'claim-math-fail',
      bytes: dummyBytes,
      contentType: 'image/png',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'INCONSISTENT_TOTALS');
    assert.equal(res.retryable, false);
  });

  test('rejects missing mandatory merchant field with MISSING_FIELD', async () => {
    const client = new MockGeminiClient({
      defaultFileResponse: JSON.stringify({
        merchant: '',
        transactionDate: '2026-11-10',
        currency: 'INR',
        taxMinor: 0,
        totalMinor: 25000,
      }),
    });
    const extractor = createReceiptExtractor({ client });

    const res = await extractor.extract({
      claimId: 'claim-no-merchant',
      bytes: dummyBytes,
      contentType: 'image/jpeg',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'MISSING_FIELD');
    assert.equal(res.retryable, false);
  });

  test('rejects future transaction date with IMPOSSIBLE_VALUE', async () => {
    const client = new MockGeminiClient({
      defaultFileResponse: JSON.stringify({
        merchant: 'Future Store',
        transactionDate: '2030-01-01',
        currency: 'INR',
        taxMinor: 0,
        totalMinor: 1000,
      }),
    });
    const extractor = createReceiptExtractor({ client });

    const res = await extractor.extract({
      claimId: 'claim-future-date',
      bytes: dummyBytes,
      contentType: 'image/jpeg',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'IMPOSSIBLE_VALUE');
    assert.equal(res.retryable, false);
  });

  test('rejects non-financial document with NOT_A_FINANCIAL_DOCUMENT', async () => {
    const client = new MockGeminiClient({
      defaultFileResponse: JSON.stringify({
        isFinancialDocument: false,
        documentType: 'NOT_A_FINANCIAL_DOCUMENT',
        reason: 'Image is a photo of a dog, not a financial document.',
      }),
    });
    const extractor = createReceiptExtractor({ client });

    const res = await extractor.extract({
      claimId: 'claim-random-dog-photo',
      bytes: dummyBytes,
      contentType: 'image/jpeg',
    });

    assert.equal(res.ok, false);
    assert.equal(res.code, 'NOT_A_FINANCIAL_DOCUMENT');
    assert.equal(res.retryable, false);
  });

  test('supports image/webp receipts and preserves isFinancialDocument and documentType', async () => {
    const client = new MockGeminiClient({
      defaultFileResponse: JSON.stringify({
        isFinancialDocument: true,
        documentType: 'INVOICE',
        merchant: 'IndiGo Airlines',
        transactionDate: '2026-11-18',
        currency: 'INR',
        subtotalMinor: 450000,
        taxMinor: 22500,
        totalMinor: 472500,
        lineItems: [{ description: 'BOM-BLR Ticket', quantity: 1, amountMinor: 472500 }],
      }),
    });
    const extractor = createReceiptExtractor({ client });
    const res = await extractor.extract({
      claimId: 'claim-webp-1',
      bytes: new Uint8Array([0x52, 0x49, 0x46, 0x46]),
      contentType: 'image/webp',
    });

    assert.equal(res.ok, true);
    assert.equal(res.data.isFinancialDocument, true);
    assert.equal(res.data.documentType, 'INVOICE');
    assert.equal(res.data.modelId, 'gemini-3.5-flash-lite');
  });

  test('GoogleGeminiClient sends API key via x-goog-api-key header instead of URL query string', async () => {
    const originalFetch = globalThis.fetch;
    let capturedUrl = '';
    let capturedHeaders = {};
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedHeaders = init?.headers || {};
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    };

    try {
      const client = new GoogleGeminiClient({ apiKey: 'dummy-test-key' });
      await client.generateText({ prompt: 'ping' });
      assert.equal(capturedUrl.includes('?key='), false);
      assert.equal(capturedUrl.includes('/models/gemini-3.5-flash-lite:generateContent'), true);
      assert.equal(capturedHeaders['x-goog-api-key'], 'dummy-test-key');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('maps non-transient Gemini 400 error to non-retryable MODEL_UNAVAILABLE', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(
      JSON.stringify({ error: { code: 400, message: 'User location is not supported', status: 'FAILED_PRECONDITION' } }),
      { status: 400, headers: { 'Content-Type': 'application/json' } }
    );

    try {
      const client = new GoogleGeminiClient({ apiKey: 'dummy-test-key' });
      const extractor = createReceiptExtractor({ client });
      const res = await extractor.extract({
        claimId: 'claim-400-geo',
        bytes: dummyBytes,
        contentType: 'image/png',
      });
      assert.equal(res.ok, false);
      assert.equal(res.code, 'MODEL_UNAVAILABLE');
      assert.equal(res.retryable, false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});
