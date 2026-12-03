import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import Claim from "./claim.model.js";
import { createClaimSchema } from "./claim.validator.js";
import { validateClaimPolicy } from "../policies/policy.service.js";
import { CLAIM_STATUS } from "../../constants/claimStatus.js";
import pool from "../../config/postgresql.js";
import { createLedger } from "../../../../packages/ledger/src/index.js";
const ledger = createLedger({ pool });
import { enqueueClaim, enqueueManagerApproval } from "../../integrations/bullmq/queue.js";
import { computeDHash, hammingDistance } from "../../../../packages/fraud-engine/src/index.js";
import { classifyDocumentOffline, extractReceiptOffline } from "../../../../packages/receipt-ai/src/index.js";

/**
 * Best-effort PostgreSQL ledger & audit trail writer when a claim is approved.
 */
const recordLedgerAndAudit = async (claim, actor, action = "LEDGER_COMMITTED", commitLedger = true) => {
  try {
    if (!pool || !claim) return;
    const entryId = claim.ledgerTxId || `TX-${Date.now()}-${claim.claimId}`;
    const amountMinor = Math.max(1, claim.amountMinor || Math.round((claim.amount || 1) * 100));

    if (commitLedger) {
      await pool.query(
        `INSERT INTO ledger_entries
          (entry_id, claim_id, employee_id, amount_minor, currency, category, balance_before_minor, balance_after_minor, idempotency_key, occurred_at)
         VALUES ($1, $2, $3, $4, $5, $6, 0, 0, $7, NOW())
         ON CONFLICT (idempotency_key) DO NOTHING`,
        [entryId, claim.claimId, claim.employeeId, amountMinor, claim.currency || "INR", claim.category || "Other", `ledger:${claim.claimId}`]
      ).catch(() => {});
    }

    await pool.query(
      `INSERT INTO audit_events (id, claim_id, actor, action, detail)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT DO NOTHING`,
      [
        `AUD-${Date.now()}-${claim.claimId}`,
        claim.claimId,
        actor || "SYSTEM",
        action,
        JSON.stringify({ amountMinor, category: claim.category })
      ]
    ).catch(() => {});
  } catch {
    // Non-blocking fallback
  }
};

/**
 * Helper to compute dHash for a local receipt file if available.
 */
const tryComputeFileFingerprint = async (receiptUrl) => {
  if (!receiptUrl) return null;
  try {
    let filePath = null;
    if (receiptUrl.startsWith("/uploads/")) {
      filePath = path.join(process.cwd(), receiptUrl);
    } else if (receiptUrl.includes("/uploads/")) {
      const idx = receiptUrl.indexOf("/uploads/");
      filePath = path.join(process.cwd(), receiptUrl.slice(idx));
    }
    if (filePath && fs.existsSync(filePath)) {
      const bytes = fs.readFileSync(filePath);
      return computeDHash(bytes);
    }
  } catch (err) {
    console.warn("Could not compute dHash for receipt:", err.message);
  }
  return null;
};

export const createClaim = async (req, res) => {
  try {
    const validation = createClaimSchema.safeParse(req.body);
    if (!validation.success) {
      return res.status(400).json({
        success: false,
        message: "Validation failed",
        errors: validation.error.issues.map((i) => i.message)
      });
    }

    const claimId = `CLM-${Date.now().toString(36).toUpperCase()}-${randomBytes(2).toString("hex").toUpperCase()}`;
    const amountMinor = Math.round(validation.data.amount * 100);

    // Try computing dHash if receipt file was uploaded
    const receiptFingerprint = await tryComputeFileFingerprint(validation.data.receiptUrl);

    const newClaim = new Claim({
      claimId,
      employeeId: req.user.employeeId,
      ...validation.data,
      amountMinor,
      receiptFingerprint,
      status: CLAIM_STATUS.DRAFT
    });

    await newClaim.save();

    return res.status(201).json({
      success: true,
      message: "Expense claim created successfully as draft",
      claim: newClaim
    });
  } catch (error) {
    console.error("Create claim error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to create claim"
    });
  }
};

export const getMyClaims = async (req, res) => {
  try {
    const claims = await Claim.find({ employeeId: req.user.employeeId })
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      claims
    });
  } catch (error) {
    console.error("Get claims error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch claims"
    });
  }
};

export const getClaimById = async (req, res) => {
  try {
    const { id } = req.params;
    const claim = await Claim.findOne({
      $or: [{ claimId: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
    }).lean();

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: "Claim not found"
      });
    }

    // Enforce ownership: employees can only view their own claims (managers & admins can view all)
    const userRole = (req.user.role || "").toLowerCase();
    if (
      userRole === "employee" &&
      claim.employeeId !== req.user.employeeId
    ) {
      return res.status(403).json({
        success: false,
        message: "Access denied. You can only view your own claims."
      });
    }

    return res.status(200).json({
      success: true,
      claim
    });
  } catch (error) {
    console.error("Get claim by ID error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch claim details"
    });
  }
};

export const submitClaim = async (req, res) => {
  try {
    const { id } = req.params;
    const claim = await Claim.findOne({
      $or: [{ claimId: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
    });

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: "Claim not found"
      });
    }

    if (claim.employeeId !== req.user.employeeId) {
      return res.status(403).json({
        success: false,
        message: "You can only submit your own claims."
      });
    }

    if (
      claim.status !== CLAIM_STATUS.DRAFT &&
      claim.status !== CLAIM_STATUS.NEEDS_CORRECTION &&
      claim.status !== "Draft" &&
      claim.status !== "Needs Correction"
    ) {
      return res.status(400).json({
        success: false,
        message: `Claim cannot be submitted from status '${claim.status}'`
      });
    }

    // 1. Ensure receipt fingerprint is generated
    if (!claim.receiptFingerprint && claim.receiptUrl) {
      claim.receiptFingerprint = await tryComputeFileFingerprint(claim.receiptUrl);
    }

    // 1.5 Document classification, extraction & 3-way reconciliation
    let isFinancialDoc = true;
    let docReason = "";
    let extractedReceipt = null;

    if (claim.receiptUrl) {
      try {
        let filePath = null;
        if (claim.receiptUrl.startsWith("/uploads/")) {
          filePath = path.join(process.cwd(), claim.receiptUrl);
        } else if (claim.receiptUrl.includes("/uploads/")) {
          const idx = claim.receiptUrl.indexOf("/uploads/");
          filePath = path.join(process.cwd(), claim.receiptUrl.slice(idx));
        }
        if (filePath && fs.existsSync(filePath)) {
          const bytes = fs.readFileSync(filePath);
          const fileName = path.basename(filePath);
          const contentType = fileName.endsWith(".pdf")
            ? "application/pdf"
            : fileName.endsWith(".png")
            ? "image/png"
            : "image/jpeg";

          const extractionRes = extractReceiptOffline({ bytes, contentType, fileName });
          if (!extractionRes.ok) {
            isFinancialDoc = false;
            docReason = extractionRes.message || "No financial transaction details, line items, or totals found in document.";
          } else {
            extractedReceipt = extractionRes.data;
            claim.verifiedReceipt = extractedReceipt;
            claim.stageResults = {
              ...(claim.stageResults || {}),
              extraction: extractedReceipt,
            };
          }
        }
      } catch (docErr) {
        console.warn("Document classification warning:", docErr.message);
      }
    }

    // 2. Deterministic policy check
    const policyResult = validateClaimPolicy({
      amount: claim.amount,
      category: claim.category,
      expenseDate: claim.expenseDate,
      receiptUrl: claim.receiptUrl
    });
    claim.policyViolations = [...policyResult.violations];

    if (!isFinancialDoc && docReason) {
      claim.policyViolations.push(docReason);
    }

    // 2.5 Three-Way Entity Matching & Discrepancy Checks
    let isSevereInflation = false;
    let severeInflationReason = "";

    if (isFinancialDoc && extractedReceipt) {
      const claimedPaise = claim.amountMinor || Math.round(claim.amount * 100);
      const receiptPaise = extractedReceipt.totalMinor;

      // 1. Money Match
      if (typeof receiptPaise === "number" && receiptPaise > 0) {
        if (claimedPaise > 2 * receiptPaise) {
          isSevereInflation = true;
          severeInflationReason = `REJECTED: Severe amount inflation detected. Claimed ₹${(claimedPaise / 100).toFixed(2)} exceeds verified receipt total ${(receiptPaise / 100).toFixed(2)} by more than 200%.`;
        } else if (Math.abs(claimedPaise - receiptPaise) > 100) {
          claim.policyViolations.push(
            `Amount mismatch: Claimed ₹${(claimedPaise / 100).toFixed(2)} does not match verified receipt total ${(receiptPaise / 100).toFixed(2)}`
          );
        }
      }

      // 2. Vendor / Merchant Match
      const claimMerchant = (claim.merchant || "").trim().toLowerCase();
      const receiptMerchant = (extractedReceipt.merchant || "").trim().toLowerCase();
      if (
        claimMerchant &&
        receiptMerchant &&
        !claimMerchant.includes(receiptMerchant) &&
        !receiptMerchant.includes(claimMerchant)
      ) {
        claim.policyViolations.push(
          `Vendor mismatch: Claimed merchant '${claim.merchant}' does not match receipt vendor '${extractedReceipt.merchant}'`
        );
      }

      // 3. Category / Reason Match
      const claimCategory = (claim.category || "").trim().toLowerCase();
      const detectedCat = (extractedReceipt.detectedCategory || "").trim().toLowerCase();
      const lineItemDesc = Array.isArray(extractedReceipt.lineItems)
        ? extractedReceipt.lineItems.map((li) => li.description).join(", ")
        : "";
      const fullReceiptContext = `${receiptMerchant} ${lineItemDesc} ${detectedCat}`.toLowerCase();

      if (claimCategory === "food") {
        const nonFoodTokens = ["repair", "cable", "pedal", "labor", "hardware", "flight", "petrol", "hotel stay"];
        if (nonFoodTokens.some((t) => fullReceiptContext.includes(t))) {
          claim.policyViolations.push(
            `Category mismatch: Claimed category 'Food' conflicts with receipt items ('${lineItemDesc || receiptMerchant}')`
          );
        }
      } else if (claimCategory === "travel") {
        const nonTravelTokens = ["pizza", "burger", "groceries", "printer paper", "cable"];
        if (nonTravelTokens.some((t) => fullReceiptContext.includes(t))) {
          claim.policyViolations.push(
            `Category mismatch: Claimed category 'Travel' conflicts with receipt items ('${lineItemDesc || receiptMerchant}')`
          );
        }
      }
    }

    // 3. Fraud / Duplicate Check against prior claims in DB
    const priorClaims = await Claim.find({
      claimId: { $ne: claim.claimId },
      status: { $in: [CLAIM_STATUS.APPROVED, CLAIM_STATUS.QUEUED, CLAIM_STATUS.SUBMITTED, CLAIM_STATUS.POSSIBLE_DUPLICATE, CLAIM_STATUS.NEEDS_REVIEW, "Approved", "Submitted"] }
    }).lean();

    let duplicateDetected = false;
    let duplicateReason = "";

    for (const prior of priorClaims) {
      // Check 1: Image Perceptual Hash match (Hamming distance <= 5)
      if (claim.receiptFingerprint && prior.receiptFingerprint) {
        try {
          const dist = hammingDistance(claim.receiptFingerprint, prior.receiptFingerprint);
          if (dist <= 5) {
            duplicateDetected = true;
            duplicateReason = `Duplicate receipt image detected (Hamming distance ${dist} matches claim ${prior.claimId})`;
            break;
          }
        } catch {}
      }

      // Check 2: Same employee, same category, same amount, and same expense date
      const isSameAmount = Math.abs((claim.amountMinor || claim.amount * 100) - (prior.amountMinor || prior.amount * 100)) < 1;
      const isSameDate = new Date(claim.expenseDate).toDateString() === new Date(prior.expenseDate).toDateString();
      if (prior.employeeId === claim.employeeId && prior.category === claim.category && isSameAmount && isSameDate) {
        duplicateDetected = true;
        duplicateReason = `Duplicate expense details detected (Same date, amount, category matches claim ${prior.claimId})`;
        break;
      }
    }

    // 4. Status determination
    const fromStatus = claim.status;
    let nextStatus = CLAIM_STATUS.QUEUED;

    // Hard Auto-Rejections (Manager does NOT need to review these)
    const now = new Date();
    const expenseDateObj = new Date(claim.expenseDate);
    const isFutureDate = expenseDateObj > now;
    const isHardExpired = expenseDateObj < new Date(now.getTime() - 180 * 24 * 60 * 60 * 1000);

    let isAutoRejected = false;
    let rejectionReason = "";

    if (!isFinancialDoc) {
      isAutoRejected = true;
      rejectionReason = `REJECTED: Uploaded file is not recognized as a financial receipt or invoice. ${docReason}`;
    } else if (isFutureDate) {
      isAutoRejected = true;
      rejectionReason = "REJECTED: Expense date cannot be in the future.";
    } else if (isHardExpired) {
      isAutoRejected = true;
      rejectionReason = "REJECTED: Expense is older than 180 days and has expired.";
    } else if (isSevereInflation) {
      isAutoRejected = true;
      rejectionReason = severeInflationReason;
    }

    if (isAutoRejected) {
      nextStatus = CLAIM_STATUS.REJECTED;
    } else if (duplicateDetected) {
      nextStatus = CLAIM_STATUS.POSSIBLE_DUPLICATE;
    } else if (claim.policyViolations.length > 0 || !policyResult.isCompliant || claim.amount > 15000) {
      nextStatus = CLAIM_STATUS.NEEDS_REVIEW;
    } else {
      nextStatus = CLAIM_STATUS.NEEDS_REVIEW;
    }

    const transitionReason = isAutoRejected
      ? rejectionReason
      : duplicateDetected
      ? duplicateReason
      : nextStatus === CLAIM_STATUS.APPROVED
      ? "Claim verified and auto-approved under policy threshold"
      : "Claim submitted and placed in verification queue";

    claim.status = nextStatus;
    claim.transitions.push({
      from: fromStatus,
      to: nextStatus,
      transitionKey: `claim:${claim.claimId}:transition:${fromStatus}-${nextStatus}`,
      reason: transitionReason,
      actor: req.user.employeeId,
      timestamp: new Date()
    });

    await claim.save();

    if (nextStatus === CLAIM_STATUS.APPROVED) {
      await recordLedgerAndAudit(claim, "SYSTEM", "AUTO_APPROVED_LEDGER_COMMIT");
    }

    // 5. Enqueue claim to BullMQ background worker for multi-stage verification
    try {
      await enqueueClaim(claim.claimId);
    } catch (queueErr) {
      console.warn("Could not enqueue to BullMQ:", queueErr.message);
    }

    return res.status(200).json({
      success: true,
      message: isAutoRejected
        ? rejectionReason
        : duplicateDetected
        ? "Warning: Possible duplicate claim detected. Flagged for manager review."
        : nextStatus === CLAIM_STATUS.APPROVED
        ? "Claim verified and approved."
        : "Claim submitted and placed in manager review queue.",
      claim
    });
  } catch (error) {
    console.error("Submit claim error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to submit claim"
    });
  }
};

/**
 * Manager Claims - List claims requiring manager review
 */
export const getManagerClaims = async (req, res) => {
  try {
    const claims = await Claim.find()
      .sort({ createdAt: -1 })
      .lean();

    return res.status(200).json({
      success: true,
      claims
    });
  } catch (error) {
    console.error("Get manager claims error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch manager claims"
    });
  }
};

/**
 * Manager Decision - Approve or Reject claim
 */
export const managerDecision = async (req, res) => {
  try {
    const { id } = req.params;
    const { action, notes } = req.body;

    if (!action || !["APPROVE", "REJECT"].includes(action.toUpperCase())) {
      return res.status(400).json({
        success: false,
        message: "Action must be 'APPROVE' or 'REJECT'"
      });
    }

    const claim = await Claim.findOne({
      $or: [{ claimId: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
    });

    if (!claim) {
      return res.status(404).json({
        success: false,
        message: "Claim not found"
      });
    }

    // Conflict of interest protection: prevent self-approval or self-rejection
    if (claim.employeeId && req.user.employeeId && claim.employeeId === req.user.employeeId) {
      return res.status(403).json({
        success: false,
        message: "Access denied. You cannot approve or reject your own claim."
      });
    }

    const reviewableStatuses = [
      CLAIM_STATUS.NEEDS_REVIEW,
      CLAIM_STATUS.POSSIBLE_DUPLICATE,
      CLAIM_STATUS.QUEUED,
      CLAIM_STATUS.SUBMITTED,
      "Pending Manager Approval",
      "PENDING_MANAGER",
      "Submitted"
    ];
    if (!reviewableStatuses.includes(claim.status)) {
      return res.status(400).json({
        success: false,
        message: `Claim cannot be decided from status '${claim.status}'`
      });
    }

    const normalizedAction = action.toUpperCase();
    const fromStatus = claim.status;
    const toStatus = normalizedAction === "APPROVE" ? CLAIM_STATUS.NEEDS_REVIEW : CLAIM_STATUS.REJECTED;
    if (normalizedAction === "APPROVE") {
      const reserved = await Claim.findOneAndUpdate({ _id: claim._id, status: fromStatus }, {
        $set: { status: "FINANCIAL_CHECK", managerDecision: { decision: "APPROVE", notes: notes || "", decidedBy: req.user.employeeId, decidedAt: new Date() } },
        $push: { transitions: { from: fromStatus, to: "FINANCIAL_CHECK", transitionKey: `claim:${claim.claimId}:manager-financial`, actor: req.user.employeeId, timestamp: new Date() } }
      }, { new: true, runValidators: true });
      if (!reserved) return res.status(409).json({ success: false, message: "Claim already being decided" });
      const financial = await ledger.commitClaim({
        claimId: claim.claimId, employeeId: claim.employeeId, amountMinor: claim.amountMinor,
        currency: claim.currency, category: claim.category, period: claim.expenseDate.toISOString().slice(0,7),
        idempotencyKey: `claim:${claim.claimId}:commit`, occurredAt: new Date().toISOString()
      });
      const committed = ["COMMITTED", "ALREADY_COMMITTED"].includes(financial.status);
      const status = committed ? "APPROVED" : "NEEDS_REVIEW";
      const updated = await Claim.findOneAndUpdate({ _id: claim._id, status: "FINANCIAL_CHECK" }, {
        $set: { status, ...(committed ? { ledgerTxId: financial.ledgerEntryId } : {}), "stageResults.financial": financial },
        $push: { transitions: { from: "FINANCIAL_CHECK", to: status, transitionKey: `claim:${claim.claimId}:financial:${financial.status}`, actor: req.user.employeeId, timestamp: new Date() } }
      }, { new: true, runValidators: true });
      return res.status(committed ? 200 : 409).json({ success: committed, message: committed ? "Claim approved" : financial.status, claim: updated });
    }

    claim.status = toStatus;
    claim.managerDecision = {
      decision: normalizedAction,
      notes: notes || `Manager ${normalizedAction === "APPROVE" ? "approved" : "rejected"} claim`,
      decidedBy: req.user.employeeId,
      decidedAt: new Date()
    };

    if (normalizedAction === "APPROVE" && !claim.ledgerTxId) {
      claim.ledgerTxId = `TX-${Date.now()}-${claim.claimId}`;
    }

    claim.transitions.push({
      from: fromStatus,
      to: toStatus,
      transitionKey: `claim:${claim.claimId}:transition:${fromStatus}-${toStatus}:manager`,
      reason: notes || `Manager decision: ${normalizedAction}`,
      actor: req.user.employeeId,
      timestamp: new Date()
    });

    const rejected = await Claim.findOneAndUpdate({ _id: claim._id, status: fromStatus }, { $set: { status: toStatus, managerDecision: claim.managerDecision }, $push: { transitions: claim.transitions[claim.transitions.length - 1] } }, { new: true, runValidators: true });
    if (!rejected) return res.status(409).json({ success: false, message: "Claim already being decided" });

    if (normalizedAction === "APPROVE") {
      await recordLedgerAndAudit(claim, req.user.employeeId, "MANAGER_APPROVED_LEDGER_COMMIT", true);
    } else {
      await recordLedgerAndAudit(claim, req.user.employeeId, "MANAGER_REJECTED", false);
    }

    // Enqueue manager approval job to BullMQ for asynchronous reconciliation
    try {
      await enqueueManagerApproval({
        claimId: claim.claimId,
        managerId: req.user.employeeId,
        action: normalizedAction,
        reason: notes
      });
    } catch {}

    return res.status(200).json({
      success: true,
      message: `Claim successfully ${normalizedAction === "APPROVE" ? "approved" : "rejected"}.`,
      claim
    });
  } catch (error) {
    console.error("Manager decision error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to record manager decision"
    });
  }
};
