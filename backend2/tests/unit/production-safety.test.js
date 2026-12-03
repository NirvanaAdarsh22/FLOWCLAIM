import { test } from 'node:test';
import assert from 'node:assert/strict';
import { detectReceiptType, receiptKey, MAX_RECEIPT_BYTES } from '../../src/modules/receipts/receipt.validation.js';
import { registerSchema } from '../../src/modules/auth/auth.validator.js';
import { createClaimSchema } from '../../src/modules/claims/claim.validator.js';
test('rejects privileged public registration', () => {
  const input = {name:'Example Employee',email:'employee@example.com',password:'test-password',employeeId:'EMP-1'};
  assert.equal(registerSchema.safeParse(input).success,true);
  for (const role of ['manager','finance_manager','admin']) assert.equal(registerSchema.safeParse({...input,role}).success,false);
});
test('rejects unsafe receipt keys and non-receipt signatures', () => {
  assert.equal(receiptKey('/uploads/receipts/'+'a'.repeat(32)+'.pdf'),'a'.repeat(32)+'.pdf');
  for (const key of ['../receipt.pdf','/uploads/receipts/../x.pdf','https://example.com/a.pdf']) assert.equal(receiptKey(key),null);
  assert.equal(detectReceiptType(Buffer.from('%PDF-1.7')),'application/pdf');
  assert.equal(detectReceiptType(Buffer.from('not a receipt')),null);
  assert.equal(detectReceiptType(Buffer.alloc(MAX_RECEIPT_BYTES+1)),null);
});
test('rejects excessive currency precision and ignores client fingerprints', () => {
  const claim = {category:'Food',expenseDate:'2026-12-01',amount:12.34};
  assert.equal(createClaimSchema.safeParse({...claim,amount:12.345}).success,false);
  const result=createClaimSchema.safeParse({...claim,receiptFingerprint:'untrusted'});
  assert.equal(result.success,true);
  assert.equal(result.data.receiptFingerprint,undefined);
});
