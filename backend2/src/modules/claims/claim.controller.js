import { randomBytes } from "node:crypto";
import Receipt from "../receipts/receipt.model.js";
import { receiptKey } from "../receipts/receipt.validation.js";
import Claim from "./claim.model.js";
import { createClaimSchema } from "./claim.validator.js";
import { validateClaimPolicy } from "../policies/policy.service.js";
import { CLAIM_STATUS } from "../../constants/claimStatus.js";
import pool from "../../config/postgresql.js";
import { createLedger } from "../../../../packages/ledger/src/index.js";
const ledger = createLedger({ pool });
import { enqueueClaim } from "../../integrations/bullmq/queue.js";
import { computeDHash } from "../../../../packages/fraud-engine/src/index.js";

const tryComputeFileFingerprint = async (receiptUrl, employeeId) => {
  const key = receiptKey(receiptUrl);
  if (!key) return null;
  const receipt = await Receipt.findOne({key, employeeId}).select("+bytes");
  return receipt ? computeDHash(receipt.bytes) : null;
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
    if (validation.data.receiptUrl && (!receiptKey(validation.data.receiptUrl) || !await Receipt.exists({key:receiptKey(validation.data.receiptUrl),employeeId:req.user.employeeId}))) return res.status(400).json({success:false,message:"Receipt not owned by employee"});
    const receiptFingerprint = await tryComputeFileFingerprint(validation.data.receiptUrl, req.user.employeeId);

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

    const from = claim.status;
    const now = Date.now();
    const date = claim.expenseDate.getTime();
    const policy = validateClaimPolicy(claim);
    const hardReject = date > now || date < now - 180 * 86400000 || claim.amountMinor > 10000000;
    const hasReceipt = Boolean(claim.receiptUrl && await Receipt.exists({key:receiptKey(claim.receiptUrl),employeeId:claim.employeeId}));
    const status = hardReject ? "REJECTED" : !hasReceipt || !policy.isCompliant || claim.amount > 15000 ? "NEEDS_REVIEW" : "QUEUED";
    const updated = await Claim.findOneAndUpdate({ _id: claim._id, status: from }, {
      $set: { status, policyViolations: policy.violations, verificationVersion: 2, stageResults: {} },
      $push: { transitions: { from, to: status, transitionKey: `claim:${claim.claimId}:submit:${randomBytes(8).toString("hex")}`, actor: req.user.employeeId, timestamp: new Date() } }
    }, { new:true, runValidators:true });
    if (!updated) return res.status(409).json({success:false,message:"Claim already submitted"});
    if (status === "QUEUED") {
      const job = await enqueueClaim(claim.claimId);
      if (!job) return res.status(202).json({success:true,message:"Claim saved; queue dispatch pending recovery",claim:updated});
    }
    return res.json({success:true,message:status === "QUEUED" ? "Claim queued for verification" : status === "NEEDS_REVIEW" ? "Claim requires manual review" : "Claim rejected by policy",claim:updated});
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

    if (typeof action !== "string" || !["APPROVE", "REJECT"].includes(action.toUpperCase()) || (notes != null && typeof notes !== "string")) {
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

    if (typeof notes !== "string" || notes.trim().length < 5 || notes.trim().length > 1000) return res.status(400).json({success:false,message:"Enter a review reason of 5–1000 characters."});
    const normalizedAction = action.toUpperCase();
    const fromStatus = claim.status;
    const toStatus = normalizedAction === "APPROVE" ? CLAIM_STATUS.NEEDS_REVIEW : CLAIM_STATUS.REJECTED;
    if (normalizedAction === "APPROVE") {
      if (claim.stageResults?.fraud?.verification?.verdict === "CONFIRMED_DUPLICATE" || claim.stageResults?.fraud?.screen?.exactDuplicateOf) return res.status(409).json({success:false,message:"Confirmed duplicate cannot be approved"});
      const now = Date.now();
      const date = claim.expenseDate.getTime();
      if (date > now || date < now - 180 * 86400000 || claim.amountMinor > 10000000 || claim.stageResults?.policy?.outcome === "BLOCKED") return res.status(409).json({success:false,message:"A blocking policy violation cannot be overridden."});
      if (claim.amount > 500 && !claim.receiptUrl) return res.status(409).json({success:false,message:"Receipt required"});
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
        $push: { transitions: { from: "FINANCIAL_CHECK", to: status, transitionKey: `claim:${claim.claimId}:financial:${financial.status}`, actor: req.user.employeeId, reason: committed ? notes.trim() : financial.status, timestamp: new Date() } }
      }, { new: true, runValidators: true });
      return res.status(committed ? 200 : 409).json({ success: committed, message: committed ? "Claim approved" : financial.status === "NO_BUDGET" ? "Finance must allocate a budget for this employee and expense month." : financial.status === "INSUFFICIENT_BUDGET" ? "Insufficient remaining budget; finance must review the allocation." : "Financial verification pending", claim: updated });
    }

    claim.status = toStatus;
    claim.managerDecision = {
      decision: normalizedAction,
      notes: notes || `Manager ${normalizedAction === "APPROVE" ? "approved" : "rejected"} claim`,
      decidedBy: req.user.employeeId,
      decidedAt: new Date()
    };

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

    await ledger.appendAudit({claimId:claim.claimId,actor:req.user.employeeId,action:"MANAGER_REJECTED",detail:{notes:notes || ""}});
    return res.status(200).json({
      success: true,
      message: `Claim successfully ${normalizedAction === "APPROVE" ? "approved" : "rejected"}.`,
      claim: rejected
    });
  } catch (error) {
    console.error("Manager decision error:", error.message);
    return res.status(500).json({
      success: false,
      message: "Unable to record manager decision"
    });
  }
};
