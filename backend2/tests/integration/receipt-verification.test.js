/**
 * @file backend2/tests/integration/receipt-verification.test.js
 * Integration test verifying document classification:
 * 1. Non-receipt random image -> flagged as NEEDS_REVIEW with NOT_A_FINANCIAL_DOCUMENT.
 * 2. Legitimate receipt document -> compliant and auto-approved under threshold.
 */

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import app from '../../src/app.js';
import connectMongoDB from '../../src/config/mongodb.js';
import Claim from '../../src/modules/claims/claim.model.js';
import redis from '../../src/config/redis.js';
import mongoose from 'mongoose';

describe('Document Classification & Receipt Verification Integration Tests', () => {
  let server;
  let baseUrl;
  const employeeToken = 'jwt-employee-token';
  const uploadDir = path.join(process.cwd(), 'uploads/receipts');

  const randomImageName = `test_random_landscape_${Date.now()}.png`;
  const receiptImageName = `test_genuine_receipt_${Date.now()}.png`;
  const screenshotFileName = `Screenshot_2026-11-22_${Date.now()}.png`;
  const mismatchReceiptName = `test_mismatch_receipt_${Date.now()}.png`;

  before(async () => {
    try {
      await connectMongoDB();
      await Claim.deleteMany({ description: /DOC-VERIFY-TEST/ });
    } catch {}

    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }

    // 1. Create a 400x200 landscape dummy PNG (Non-receipt image)
    const randomPngHeader = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x01, 0x90, // width = 400
      0x00, 0x00, 0x00, 0xc8, // height = 200 (landscape: width > height * 1.15)
      0x08, 0x02, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00,
    ]);
    fs.writeFileSync(path.join(uploadDir, randomImageName), randomPngHeader);

    // 2. Create a genuine receipt file containing financial text signatures
    const receiptContent = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      Buffer.from('OFFICIAL TAX INVOICE & RECEIPT\nMerchant: Starbucks Coffee\nGSTIN: 29AABCU9603R1ZM\nTotal: INR 500.00\nSubtotal: 450.00\nCGST: 25.00\nSGST: 25.00\nPayment: CASH COMPLETED\n'),
    ]);
    fs.writeFileSync(path.join(uploadDir, receiptImageName), receiptContent);
    // Write screenshot-named copy to test filename independence
    fs.writeFileSync(path.join(uploadDir, screenshotFileName), receiptContent);

    // 3. Create a unique mismatch receipt file (different hash and content)
    const mismatchContent = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03]),
      Buffer.from('OFFICIAL TAX INVOICE\nMerchant: Blue Tokai Roasters\nTotal: INR 2500.00\nDate: 2026-11-20\nPayment: UPI\n'),
    ]);
    fs.writeFileSync(path.join(uploadDir, mismatchReceiptName), mismatchContent);

    await new Promise((resolve) => {
      server = app.listen(0, '127.0.0.1', () => {
        const port = server.address().port;
        baseUrl = `http://127.0.0.1:${port}/api`;
        resolve();
      });
    });
  });

  after(async () => {
    // Cleanup generated test files
    try {
      fs.unlinkSync(path.join(uploadDir, randomImageName));
      fs.unlinkSync(path.join(uploadDir, receiptImageName));
      fs.unlinkSync(path.join(uploadDir, screenshotFileName));
      fs.unlinkSync(path.join(uploadDir, mismatchReceiptName));
    } catch {}

    try {
      await Claim.deleteMany({ description: /DOC-VERIFY-TEST/ });
    } catch {}

    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
    try {
      redis.disconnect();
      await mongoose.disconnect();
    } catch {}
  });

  it('Auto-rejects random non-receipt image -> transitions directly to REJECTED (does NOT clutter manager queue)', async () => {
    // 1. Create claim with the random non-receipt image
    const createRes = await fetch(`${baseUrl}/claims`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${employeeToken}`,
      },
      body: JSON.stringify({
        category: 'Food',
        expenseDate: '2026-11-20',
        amount: 800,
        currency: 'INR',
        receiptUrl: `/uploads/receipts/${randomImageName}`,
        description: 'DOC-VERIFY-TEST Random landscape photo upload',
      }),
    });

    const createData = await createRes.json();
    assert.equal(createRes.status, 201);
    const claimId = createData.claim.claimId;

    // 2. Submit claim
    const submitRes = await fetch(`${baseUrl}/claims/${claimId}/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
    });

    const submitData = await submitRes.json();
    assert.equal(submitRes.status, 200);
    // MUST be auto-rejected
    assert.equal(submitData.claim.status, 'REJECTED');
    assert.ok(
      submitData.claim.transitions[submitData.claim.transitions.length - 1].reason.includes('REJECTED'),
      'Transition reason must state REJECTED'
    );
  });

  it('Auto-rejects future-dated claim -> transitions directly to REJECTED', async () => {
    const createRes = await fetch(`${baseUrl}/claims`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${employeeToken}`,
      },
      body: JSON.stringify({
        category: 'Food',
        expenseDate: '2099-01-01',
        amount: 500,
        currency: 'INR',
        receiptUrl: `/uploads/receipts/${receiptImageName}`,
        description: 'DOC-VERIFY-TEST Future dated receipt',
      }),
    });

    const createData = await createRes.json();
    assert.equal(createRes.status, 201);
    const claimId = createData.claim.claimId;

    const submitRes = await fetch(`${baseUrl}/claims/${claimId}/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
    });

    const submitData = await submitRes.json();
    assert.equal(submitRes.status, 200);
    assert.equal(submitData.claim.status, 'REJECTED');
    assert.ok(submitData.message.includes('future'));
  });

  it('Accepts genuine financial receipt -> auto-approves under threshold and commits ledger', async () => {
    // 1. Create claim with genuine receipt image
    const createRes = await fetch(`${baseUrl}/claims`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${employeeToken}`,
      },
      body: JSON.stringify({
        category: 'Food',
        expenseDate: '2026-11-20',
        amount: 500,
        currency: 'INR',
        receiptUrl: `/uploads/receipts/${receiptImageName}`,
        description: 'DOC-VERIFY-TEST Genuine Starbucks receipt',
      }),
    });

    const createData = await createRes.json();
    assert.equal(createRes.status, 201);
    const claimId = createData.claim.claimId;

    // 2. Submit claim
    const submitRes = await fetch(`${baseUrl}/claims/${claimId}/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
    });

    const submitData = await submitRes.json();
    assert.equal(submitRes.status, 200);
    assert.equal(submitData.claim.status, 'APPROVED');
    assert.ok(submitData.claim.ledgerTxId, 'Verified claim must have ledgerTxId assigned');
  });

  it('Accepts receipt image regardless of "Screenshot" in filename (content-first verification)', async () => {
    // 1. Create claim with receipt file whose filename contains "Screenshot"
    const createRes = await fetch(`${baseUrl}/claims`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${employeeToken}`,
      },
      body: JSON.stringify({
        category: 'Food',
        expenseDate: '2026-11-20',
        amount: 500,
        currency: 'INR',
        receiptUrl: `/uploads/receipts/${screenshotFileName}`,
        description: 'DOC-VERIFY-TEST Screenshot named receipt upload',
      }),
    });

    const createData = await createRes.json();
    assert.equal(createRes.status, 201);
    const claimId = createData.claim.claimId;

    // 2. Submit claim
    const submitRes = await fetch(`${baseUrl}/claims/${claimId}/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
    });

    const submitData = await submitRes.json();
    assert.equal(submitRes.status, 200);
    // Filename MUST NOT cause rejection
    assert.notEqual(submitData.claim.status, 'REJECTED');
    assert.ok(!JSON.stringify(submitData).toLowerCase().includes('filename or metadata matches non-financial'));
  });

  it('Auto-rejects claim with severe amount inflation (> 200% of receipt total) -> transitions directly to REJECTED', async () => {
    // 1. Create claim with 10x amount inflation (claimed 50,000 on a 2,500 receipt)
    const createRes = await fetch(`${baseUrl}/claims`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${employeeToken}`,
      },
      body: JSON.stringify({
        category: 'Food',
        expenseDate: '2026-11-20',
        amount: 50000,
        currency: 'INR',
        receiptUrl: `/uploads/receipts/${receiptImageName}`,
        description: 'DOC-VERIFY-TEST Severe inflation claim',
      }),
    });

    const createData = await createRes.json();
    assert.equal(createRes.status, 201);
    const claimId = createData.claim.claimId;

    // 2. Submit claim
    const submitRes = await fetch(`${baseUrl}/claims/${claimId}/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
    });

    const submitData = await submitRes.json();
    assert.equal(submitRes.status, 200);
    assert.equal(submitData.claim.status, 'REJECTED');
    assert.ok(submitData.message.toLowerCase().includes('inflation') || submitData.message.toLowerCase().includes('exceeds'));
  });

  it('Flags vendor mismatch when claimed merchant contradicts receipt vendor -> routes to NEEDS_REVIEW', async () => {
    // 1. Create claim with a conflicting vendor name (e.g. Taj Hotel on a different vendor bill)
    const createRes = await fetch(`${baseUrl}/claims`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${employeeToken}`,
      },
      body: JSON.stringify({
        category: 'Food',
        merchant: 'Taj Luxury Dining',
        expenseDate: '2026-11-20',
        amount: 2500,
        currency: 'INR',
        receiptUrl: `/uploads/receipts/${mismatchReceiptName}`,
        description: 'DOC-VERIFY-TEST Vendor mismatch test',
      }),
    });

    const createData = await createRes.json();
    assert.equal(createRes.status, 201);
    const claimId = createData.claim.claimId;

    // 2. Submit claim
    const submitRes = await fetch(`${baseUrl}/claims/${claimId}/submit`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${employeeToken}` },
    });

    const submitData = await submitRes.json();
    assert.equal(submitRes.status, 200);
    assert.equal(submitData.claim.status, 'NEEDS_REVIEW');
    assert.ok(
      submitData.claim.policyViolations.some((v) => v.toLowerCase().includes('vendor mismatch')),
      'Must contain vendor mismatch policy violation'
    );
  });

  it('Flags category mismatch when claimed category conflicts with receipt line items -> routes to NEEDS_REVIEW', async () => {
    // Write an auto/equipment repair receipt
    const repairReceiptName = `test_repair_receipt_${Date.now()}.png`;
    const repairContent = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x07, 0x08, 0x09]),
      Buffer.from('OFFICIAL TAX INVOICE\nMerchant: East Repair Inc.\nTotal: INR 154.06\nDate: 2026-11-20\nDescription: Front and rear brake cables, pedal arms, labor\n'),
    ]);
    fs.writeFileSync(path.join(uploadDir, repairReceiptName), repairContent);

    try {
      // Employee claims "Food" for auto/bike repair cables
      const createRes = await fetch(`${baseUrl}/claims`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${employeeToken}`,
        },
        body: JSON.stringify({
          category: 'Food',
          merchant: 'East Repair Inc.',
          expenseDate: '2026-11-20',
          amount: 154.06,
          currency: 'INR',
          receiptUrl: `/uploads/receipts/${repairReceiptName}`,
          description: 'DOC-VERIFY-TEST Food claimed on repair items',
        }),
      });

      const createData = await createRes.json();
      assert.equal(createRes.status, 201);
      const claimId = createData.claim.claimId;

      const submitRes = await fetch(`${baseUrl}/claims/${claimId}/submit`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${employeeToken}` },
      });

      const submitData = await submitRes.json();
      assert.equal(submitRes.status, 200);
      assert.equal(submitData.claim.status, 'NEEDS_REVIEW');
      assert.ok(
        submitData.claim.policyViolations.some((v) => v.toLowerCase().includes('category mismatch')),
        'Must contain category mismatch policy violation'
      );
    } finally {
      try {
        fs.unlinkSync(path.join(uploadDir, repairReceiptName));
      } catch {}
    }
  });
});
