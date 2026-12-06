/**
 * @file backend2/src/routes/internal.routes.js
 * Internal routes implementing ClaimStatePort endpoints for the background worker.
 */

import { Router } from "express";
import Claim from "../modules/claims/claim.model.js";
import pool from "../config/postgresql.js";
import { CLAIM_STATUS } from "../constants/claimStatus.js";
import { enqueueClaim } from "../integrations/bullmq/queue.js";

import { createLedger } from "../../../packages/ledger/src/index.js";
const ledger = createLedger({ pool });
const router = Router();

// Internal auth middleware: strictly requires matching INTERNAL_API_TOKEN
const internalAuth = (req, res, next) => {
  const token = req.headers.authorization?.replace(/^Bearer\s+/i, "");
  const expectedToken = process.env.INTERNAL_API_TOKEN;

  if (!expectedToken || expectedToken.length < 32 || !token || token !== expectedToken) {
    return res.status(401).json({
      error: { code: "UNAUTHORIZED", message: "Valid internal API token required" }
    });
  }
  next();
};

router.use(internalAuth);

// Recover missed queue dispatches and completed ledger writes; never invent an approval.
router.post("/reconcile", async (req,res) => {
  try {
    const queued = await Claim.find({status:"QUEUED",verificationVersion:2}).select("claimId").limit(100).lean();
    for (const claim of queued) await enqueueClaim(claim.claimId);
    const pending = await Claim.find({status:"FINANCIAL_CHECK",updatedAt:{$lt:new Date(Date.now()-60000)}}).limit(100).lean();
    let repaired = 0;
    for (const claim of pending) {
      const result = await pool.query("SELECT entry_id FROM ledger_entries WHERE claim_id=$1 AND employee_id=$2 AND amount_minor=$3 AND idempotency_key=$4", [claim.claimId,claim.employeeId,claim.amountMinor,`claim:${claim.claimId}:commit`]);
      if (!result.rows[0]) continue;
      const updated = await Claim.updateOne({_id:claim._id,status:"FINANCIAL_CHECK"},{$set:{status:"APPROVED",ledgerTxId:result.rows[0].entry_id},$push:{transitions:{from:"FINANCIAL_CHECK",to:"APPROVED",transitionKey:`claim:${claim.claimId}:reconcile`,actor:"SYSTEM",timestamp:new Date()}}});
      repaired += updated.modifiedCount;
    }
    return res.json({queued:queued.length,repaired});
  } catch { return res.status(503).json({error:{code:"RECOVERY_UNAVAILABLE",message:"Recovery unavailable"}}); }
});


router.post("/claims/:id/financial-commit", async (req, res) => {
  try {
    const claim = await Claim.findOne({ claimId: req.params.id, status: "FINANCIAL_CHECK" });
    if (!claim) return res.status(409).json({ error: { code: "ILLEGAL_TRANSITION", message: "Financial check required" } });
    if (claim.verificationVersion !== 2 || claim.stageResults?.extraction?.ok !== true || claim.stageResults?.fraud?.verification?.verdict !== "NOT_DUPLICATE" || claim.stageResults?.policy?.outcome !== "PASS" || !claim.stageResults?.anomaly || claim.stageResults.anomaly.flagged) return res.status(409).json({error:{code:"VERIFICATION_REQUIRED",message:"Verified claim stages required"}});
    const result = await ledger.commitClaim({
      claimId: claim.claimId, employeeId: claim.employeeId, amountMinor: claim.amountMinor,
      currency: claim.currency, category: claim.category, period: claim.expenseDate.toISOString().slice(0,7),
      idempotencyKey: `claim:${claim.claimId}:commit`, occurredAt: new Date().toISOString()
    });
    return res.json(result);
  } catch {
    return res.status(503).json({ error: { code: "LEDGER_UNAVAILABLE", message: "Financial commit unavailable" } });
  }
});


/**
 * GET /internal/claims/:id/context
 * Returns claim processing context for the worker.
 */
router.get("/claims/:id/context", async (req, res) => {
  try {
    const { id } = req.params;
    const claim = await Claim.findOne({
      $or: [{ claimId: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
    });

    if (!claim) {
      return res.status(404).json({ error: { code: "CLAIM_NOT_FOUND", message: `Claim ${id} not found` } });
    }

    const claimedAmountMinor = claim.amountMinor || Math.round((claim.amount || 0) * 100);

    let employeeRole = "employee";
    try {
      if (pool && claim.employeeId) {
        const roleRes = await pool.query(
          `SELECT role FROM users WHERE employee_id = $1 LIMIT 1`,
          [claim.employeeId]
        );
        if (roleRes.rows[0]?.role) {
          employeeRole = roleRes.rows[0].role;
        }
      }
    } catch {
      // Fallback to employee if Postgres lookup fails
    }

    return res.status(200).json({
      claimId: claim.claimId,
      status: claim.status,
      stageResults: claim.stageResults,
      verificationVersion: claim.verificationVersion,
      managerDecision: claim.managerDecision,
      employeeId: claim.employeeId,
      employeeRole,
      category: claim.category,
      amount: claim.amount,
      claimedAmountMinor,
      merchant: claim.merchant || "",
      currency: claim.currency || "INR",
      businessPurpose: claim.description || "",
      expenseDate: claim.expenseDate,
      receipt: {
        objectKey: claim.receiptUrl || `receipts/${claim.claimId}.jpg`,
        contentType: (claim.receiptUrl || "").endsWith(".pdf")
          ? "application/pdf"
          : (claim.receiptUrl || "").endsWith(".png")
          ? "image/png"
          : (claim.receiptUrl || "").endsWith(".webp")
          ? "image/webp"
          : "image/jpeg"
      }
    });
  } catch (error) {
    console.error("Internal get context error:", error);
    return res.status(500).json({ error: { code: "INTERNAL_ERROR", message: error.message } });
  }
});

/**
 * POST /internal/claims/:id/transitions
 * Records state machine transition for a claim.
 */
router.post("/claims/:id/transitions", async (req, res) => {
  try {
    const { id } = req.params;
    const { from, to, transitionKey, reason, actor = "SYSTEM" } = req.body;

    const claim = await Claim.findOne({
      $or: [{ claimId: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
    });

    if (!claim) {
      return res.status(404).json({ error: { code: "CLAIM_NOT_FOUND", message: `Claim ${id} not found` } });
    }

    if (!transitionKey || !from || !to) {
      return res.status(400).json({ error: { code: "INVALID_TRANSITION", message: "from, to and transitionKey are required" } });
    }
    if (claim.transitions.some(t => t.transitionKey === transitionKey)) {
      return res.status(200).json({ success: true, claimId: claim.claimId, status: claim.status, applied: false });
    }
    if (claim.status !== from) {
      return res.status(409).json({ error: { code: "ILLEGAL_TRANSITION", message: "Claim status does not match transition source" } });
    }

    const allowed = {
      QUEUED: ["SCREENING"], SCREENING: ["PARSING", "REJECTED"],
      PARSING: ["POLICY_CHECK", "REJECTED", "NEEDS_REVIEW", "POSSIBLE_DUPLICATE"],
      POLICY_CHECK: ["ANOMALY_CHECK", "REJECTED", "NEEDS_REVIEW"],
      ANOMALY_CHECK: ["FINANCIAL_CHECK", "REJECTED", "NEEDS_REVIEW"],
      NEEDS_REVIEW: ["FINANCIAL_CHECK", "REJECTED"],
      POSSIBLE_DUPLICATE: ["FINANCIAL_CHECK", "REJECTED"],
      FINANCIAL_CHECK: ["APPROVED", "REJECTED", "NEEDS_REVIEW"]
    };
    if (!allowed[from]?.includes(to)) return res.status(409).json({ error: { code: "ILLEGAL_TRANSITION", message: "Transition not allowed" } });
    const fields = { status: to };
    if (to === CLAIM_STATUS.APPROVED) {
      const result = await pool.query("SELECT entry_id FROM ledger_entries WHERE claim_id = $1 AND employee_id = $2 AND amount_minor = $3 AND idempotency_key = $4", [claim.claimId, claim.employeeId, claim.amountMinor, `claim:${claim.claimId}:commit`]);
      if (!result.rows[0]) return res.status(409).json({ error: { code: "LEDGER_NOT_COMMITTED", message: "Financial commit required" } });
      fields.ledgerTxId = result.rows[0].entry_id;
    }
    const updated = await Claim.findOneAndUpdate(
      { _id: claim._id, status: from, "transitions.transitionKey": { $ne: transitionKey } },
      { $set: fields, $push: { transitions: { from, to, transitionKey, reason, actor, timestamp: new Date() } } },
      { new: true, runValidators: true }
    );
    if (!updated) {
      const current = await Claim.findById(claim._id);
      if (current?.transitions.some(t => t.transitionKey === transitionKey)) return res.json({ success: true, status: current.status, applied: false });
      return res.status(409).json({ error: { code: "ILLEGAL_TRANSITION", message: "Concurrent transition" } });
    }
    return res.json({ success: true, claimId: updated.claimId, status: updated.status, applied: true });
  } catch (error) {
    console.error("Internal transition error:", error);
    return res.status(500).json({ error: { code: "INTERNAL_ERROR", message: error.message } });
  }
});

/**
 * PUT /internal/claims/:id/stages/:stage
 * Saves stage execution results.
 */
router.put("/claims/:id/stages/:stage", async (req, res) => {
  try {
    const { id, stage } = req.params;
    if (!["fraud","extraction","policy","anomaly","financial","decision","summary"].includes(stage)) return res.status(400).json({error:{code:"INVALID_STAGE",message:"Unsupported stage"}});
    const stageResult = req.body;

    const claim = await Claim.findOne({
      $or: [{ claimId: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
    });

    if (!claim) {
      return res.status(404).json({ error: { code: "CLAIM_NOT_FOUND", message: `Claim ${id} not found` } });
    }

    if (!claim.stageResults) {
      claim.stageResults = {};
    }

    claim.stageResults[stage] = stageResult;
    claim.markModified("stageResults");

    // Also populate top-level convenience fields if applicable
    if (stage === "fraud" && stageResult.screen?.dhash) {
      claim.receiptFingerprint = stageResult.screen.dhash;
    }
    if (stage === "extraction" && stageResult?.ok && stageResult?.data) {
      claim.verifiedReceipt = stageResult.data;
    }

    await claim.save();

    return res.status(200).json({ success: true });
  } catch (error) {
    console.error("Internal save stage error:", error);
    return res.status(500).json({ error: { code: "INTERNAL_ERROR", message: error.message } });
  }
});

/**
 * POST /internal/claims/:id/failures
 * Records worker failure details.
 */
router.post("/claims/:id/failures", async (req, res) => {
  try {
    const { id } = req.params;
    const { stage, code, message, attempt, exhausted } = req.body;

    const claim = await Claim.findOne({
      $or: [{ claimId: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
    });

    if (!claim) {
      return res.status(404).json({ error: { code: "CLAIM_NOT_FOUND", message: `Claim ${id} not found` } });
    }

    await Claim.updateOne({_id:claim._id}, {$push:{failures:{stage,code,message,attempt,timestamp:new Date()}}});
    // No financial transaction has started in these states; an exhausted
    // verification failure can be safely handed to an independent reviewer.
    if (exhausted === true && stage === "process-claim") {
      await Claim.findOneAndUpdate({_id:claim._id,verificationVersion:2,status:{$in:["QUEUED","SCREENING","PARSING","POLICY_CHECK","ANOMALY_CHECK"]}},[
        {$set:{transitions:{$concatArrays:[{$ifNull:["$transitions",[]]},[{from:"$status",to:"NEEDS_REVIEW",transitionKey:`claim:${claim.claimId}:verification-exhausted`,reason:"Automatic verification unavailable after retries",actor:"SYSTEM",timestamp:new Date()}]]},status:"NEEDS_REVIEW","stageResults.decision":{outcome:"NEEDS_REVIEW",reasonCodes:["VERIFICATION_RETRIES_EXHAUSTED"],decidedBy:"SYSTEM"}}}
      ]);
    }
    return res.status(200).json({ success: true });
  } catch (error) {
    return res.status(500).json({ error: { code: "INTERNAL_ERROR", message: error.message } });
  }
});

/**
 * GET /internal/claims/:id/extraction
 */
router.get("/claims/:id/extraction", async (req, res) => {
  try {
    const { id } = req.params;
    const claim = await Claim.findOne({
      $or: [{ claimId: id }, { _id: id.match(/^[0-9a-fA-F]{24}$/) ? id : null }]
    }).lean();

    if (!claim || !claim.stageResults?.extraction?.data) {
      return res.status(404).json({ error: { code: "EXTRACTION_NOT_FOUND", message: "No extraction result found" } });
    }

    return res.status(200).json(claim.stageResults.extraction.data);
  } catch (error) {
    return res.status(500).json({ error: { code: "INTERNAL_ERROR", message: error.message } });
  }
});

/**
 * GET /internal/policies/active
 */
router.get("/policies/active", (req, res) => {
  const rule = (ruleId, code, description, severity, condition) => ({ ruleId, code, description, severity, dependsOn: [], condition });
  return res.json({
    policyId: "default-active-policy", version: 1, status: "ACTIVE",
    rules: [
      rule("max-amount", "MAX_AMOUNT", "Maximum single claim limit", "BLOCKING", { field: "claim.claimedAmountMinor", op: "lte", value: 10000000 }),
      rule("food-limit", "FOOD_LIMIT", "Food limit", "REVIEW", { any: [{ field: "claim.category", op: "neq", value: "Food" }, { field: "claim.claimedAmountMinor", op: "lte", value: 250000 }] }),
      rule("amount-match", "AMOUNT_MISMATCH", "Claim must match receipt", "REVIEW", { field: "derived.claimedMatchesReceipt", op: "eq", value: true }),
      rule("merchant-match", "MERCHANT_MISMATCH", "Merchant must match receipt", "REVIEW", { field: "derived.merchantMatchesReceipt", op: "eq", value: true }),
      rule("category-match", "CATEGORY_MISMATCH", "Category must match receipt", "REVIEW", { field: "derived.categoryMatchesReceipt", op: "eq", value: true }),
      rule("stale-date", "STALE_RECEIPT", "Receipt age limit", "REVIEW", { field: "derived.receiptAgeDays", op: "lte", value: 90 }),
      rule("future-date", "FUTURE_RECEIPT", "Receipt date cannot be in future", "BLOCKING", { field: "derived.receiptAgeDays", op: "gte", value: 0 }),
      rule("expired-date", "EXPIRED_RECEIPT", "Receipt hard expiry", "BLOCKING", { field: "derived.receiptAgeDays", op: "lte", value: 180 }),
      rule("inflation", "SEVERE_INFLATION", "Severe amount inflation", "BLOCKING", { field: "derived.severeAmountInflation", op: "eq", value: false })
    ]
  });
});

/**
 * GET /internal/history/approved
 */
router.get("/history/approved", async (req, res) => {
  try {
    const { category, limit = 100 } = req.query;
    const filter = {
      status: { $in: [CLAIM_STATUS.APPROVED, "APPROVED", "Approved", CLAIM_STATUS.PAID, "PAID"] }
    };
    if (category) filter.category = category;

    const claims = await Claim.find(filter)
      .limit(parseInt(limit, 10))
      .sort({ createdAt: -1 })
      .lean();

    const formatted = claims.map((c) => ({
      claimId: c.claimId,
      employeeId: c.employeeId,
      category: c.category,
      amountMinor: c.amountMinor || Math.round(c.amount * 100),
      expenseDate: c.expenseDate,
      receiptFingerprint: c.receiptFingerprint || c.stageResults?.fraud?.screen?.fingerprint,
      merchant: c.stageResults?.extraction?.data?.merchant || c.description || "Vendor",
      approvedAt: c.updatedAt
    }));

    return res.status(200).json(formatted);
  } catch (error) {
    return res.status(500).json([]);
  }
});

/**
 * GET /internal/claims
 */
router.get("/claims", async (req, res) => {
  try {
    const { updatedBefore } = req.query;
    const filter = {};
    if (updatedBefore) {
      filter.updatedAt = { $lt: new Date(updatedBefore) };
    }
    const claims = await Claim.find(filter).select("claimId").lean();
    return res.status(200).json({ claimIds: claims.map((c) => c.claimId) });
  } catch (error) {
    return res.status(500).json({ claimIds: [] });
  }
});

export default router;
