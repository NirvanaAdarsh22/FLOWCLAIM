import React from 'react';
import {
  X,
  CheckCircle,
  Clock,
  AlertTriangle,
  BrainCircuit,
  Receipt,
  XCircle,
} from 'lucide-react';
import './ClaimDetailsModal.css';

export default function ClaimDetailsModal({ claim, isOpen, onClose }) {
  if (!isOpen || !claim) return null;

  const vr = claim.verifiedReceipt;
  const hasVerifiedReceipt = Boolean(
    vr &&
      vr.isFinancialDocument !== false &&
      (typeof vr.totalMinor === 'number' || Boolean(vr.merchant))
  );
  const isRejected = claim.status === 'REJECTED';
  const isNonFinancialRejection =
    isRejected &&
    (!hasVerifiedReceipt ||
      claim.policyViolations?.some((v) => {
        const lower = v.toLowerCase();
        return (
          lower.includes('no financial transaction details') ||
          lower.includes('not a valid receipt') ||
          lower.includes('not recognized as a financial')
        );
      }));

  const stages = [
    {
      num: 1,
      name: 'Ingestion & Token Verify',
      status: 'COMPLETED',
      desc: 'Uploaded receipt payload authenticated and stored with SHA-256',
    },
    {
      num: 2,
      name: '64-bit dHash & Bloom Filter',
      status: claim.status === 'POSSIBLE_DUPLICATE' ? 'WARNING' : 'COMPLETED',
      desc: `Perceptual fingerprint: ${claim.dHash || 'N/A'}`,
    },
    {
      num: 3,
      name: 'Document & AI Receipt Extraction',
      status: hasVerifiedReceipt ? 'COMPLETED' : isRejected ? 'FAILED' : 'PENDING',
      desc: hasVerifiedReceipt
        ? `Verified ${vr.documentType || 'RECEIPT'} from ${vr.merchant || 'Vendor'} (${vr.lineItems?.length || 0} line item(s))`
        : 'No financial transaction details, line items, or totals found in uploaded document.',
    },
    {
      num: 4,
      name: 'Post-Extraction Duplicate Cross-Check',
      status: !hasVerifiedReceipt
        ? 'PENDING'
        : claim.status === 'POSSIBLE_DUPLICATE'
        ? 'WARNING'
        : 'COMPLETED',
      desc: !hasVerifiedReceipt
        ? 'Skipped — document failed financial verification.'
        : claim.status === 'POSSIBLE_DUPLICATE'
        ? 'Matched against previously submitted claim fingerprint or expense details.'
        : 'No duplicate submissions detected.',
    },
    {
      num: 5,
      name: 'Corporate Policy & 3-Way Check',
      status: isRejected
        ? 'FAILED'
        : claim.pipeline?.policyDAG
        ? 'COMPLETED'
        : 'WARNING',
      desc:
        claim.policyViolations && claim.policyViolations.length > 0
          ? claim.policyViolations.join(' • ')
          : claim.pipeline?.policyDAG
          ? 'Passed all per-diem, amount, vendor, and category checks.'
          : 'Flagged for policy or discrepancy review.',
    },
    {
      num: 6,
      name: '8D KD-Tree Anomaly Scoring',
      status: isNonFinancialRejection
        ? 'PENDING'
        : claim.anomalyScore > 0.6
        ? 'WARNING'
        : 'COMPLETED',
      desc: isNonFinancialRejection
        ? 'Skipped — claim rejected at document verification.'
        : `Statistical anomaly score: ${claim.anomalyScore || 0.08}`,
    },
    {
      num: 7,
      name: 'Atomic PostgreSQL Ledger Commit',
      status: claim.pipeline?.ledgerCommitted
        ? 'COMPLETED'
        : isRejected
        ? 'FAILED'
        : 'PENDING',
      desc: claim.pipeline?.ledgerCommitted
        ? 'Balance locked and committed to financial ledger.'
        : isRejected
        ? 'Blocked — rejected claims are not committed to the ledger.'
        : 'Awaiting manager review sign-off before ledger commit.',
    },
    {
      num: 8,
      name: 'Autonomous Resolution Engine',
      status:
        claim.status === 'AUTO_APPROVED' || claim.status === 'APPROVED'
          ? 'COMPLETED'
          : isRejected
          ? 'FAILED'
          : 'PENDING',
      desc: `Final status: ${claim.status}`,
    },
  ];

  const formatINR = (paise) => {
    return new Intl.NumberFormat('en-IN', {
      style: 'currency',
      currency: 'INR',
      maximumFractionDigits: 2,
    }).format((paise || 0) / 100);
  };

  // Three-Way Check Evaluations (strictly only when a financial receipt was actually extracted)
  const moneyStatus = !hasVerifiedReceipt
    ? 'UNVERIFIED'
    : typeof vr.totalMinor === 'number' && Math.abs(claim.amountPaise - vr.totalMinor) > 100
    ? 'DISCREPANCY'
    : 'MATCHED';

  const claimMerchantLower = (claim.merchant || '').trim().toLowerCase();
  const receiptMerchantLower = (vr?.merchant || '').trim().toLowerCase();
  const vendorStatus =
    !hasVerifiedReceipt || !receiptMerchantLower
      ? 'UNVERIFIED'
      : claimMerchantLower &&
        !claimMerchantLower.includes(receiptMerchantLower) &&
        !receiptMerchantLower.includes(claimMerchantLower)
      ? 'VENDOR_MISMATCH'
      : 'VERIFIED';

  const hasCategoryMismatch = claim.policyViolations?.some((v) =>
    v.toLowerCase().includes('category mismatch')
  );
  const categoryStatus = !hasVerifiedReceipt
    ? 'UNVERIFIED'
    : hasCategoryMismatch
    ? 'CATEGORY_CONFLICT'
    : 'ALIGNED';

  const unverifiedBadgeStyle = isRejected
    ? { background: '#FEE2E2', color: '#991B1B' }
    : { background: '#E5E7EB', color: '#374151' };

  return (
    <div className="fc-modal-overlay" onClick={onClose}>
      <div className="fc-modal-card fc-details-card" onClick={(e) => e.stopPropagation()}>
        {/* Header */}
        <div className="fc-modal-header">
          <div className="fc-details-header-meta">
            <div className="fc-details-title-row">
              <h2>{claim.title}</h2>
              <span
                className={`fc-badge ${
                  claim.status === 'AUTO_APPROVED' || claim.status === 'APPROVED'
                    ? 'fc-badge-success'
                    : claim.status === 'NEEDS_REVIEW' || claim.status === 'POSSIBLE_DUPLICATE'
                    ? 'fc-badge-warning'
                    : 'fc-badge-danger'
                }`}
              >
                {claim.status}
              </span>
            </div>
            <p className="fc-details-sub">
              Claim Ref: <span className="fc-mono">{claim.id}</span> &bull; Merchant:{' '}
              <strong>{claim.merchant}</strong> &bull; Date: {claim.date}
            </p>
          </div>
          <button className="fc-modal-close-btn" onClick={onClose}>
            <X size={18} />
          </button>
        </div>

        {/* Content Body */}
        <div className="fc-details-body">
          {/* Top Quick Stats Row */}
          <div className="fc-details-kpi-grid">
            <div className="fc-kpi-box">
              <span className="fc-kpi-label">Claim Amount</span>
              <span className="fc-kpi-value">{formatINR(claim.amountPaise)}</span>
            </div>
            <div className="fc-kpi-box">
              <span className="fc-kpi-label">Perceptual dHash</span>
              <span className="fc-kpi-value fc-mono" style={{ fontSize: '12px' }}>
                {claim.dHash || 'N/A'}
              </span>
            </div>
            <div className="fc-kpi-box">
              <span className="fc-kpi-label">Anomaly Score</span>
              <span
                className="fc-kpi-value"
                style={{ color: claim.anomalyScore > 0.6 ? '#B45309' : '#15803D' }}
              >
                {claim.anomalyScore || '0.08'}
              </span>
            </div>
            <div className="fc-kpi-box">
              <span className="fc-kpi-label">Verification Pipeline</span>
              <span
                className="fc-kpi-value"
                style={{
                  fontSize: '13px',
                  color: isRejected
                    ? '#B91C1C'
                    : claim.status === 'APPROVED' || claim.status === 'AUTO_APPROVED'
                    ? '#15803D'
                    : '#B45309',
                }}
              >
                {isRejected
                  ? 'Rejected'
                  : claim.status === 'APPROVED' || claim.status === 'AUTO_APPROVED'
                  ? '8-Stage Verified'
                  : 'Pending Review'}
              </span>
            </div>
          </div>

          {/* Three-Way Entity Matching & Business Reconciliation */}
          <div
            className="fc-reconciliation-section"
            style={{
              background: '#FFFFFF',
              border: '1px solid #E5E7EB',
              borderRadius: '8px',
              padding: '16px',
              marginBottom: '16px',
            }}
          >
            <h3
              style={{
                margin: '0 0 12px 0',
                fontSize: '14px',
                fontWeight: 600,
                display: 'flex',
                alignItems: 'center',
                gap: '8px',
                color: '#111827',
              }}
            >
              <Receipt size={16} color="#4F46E5" />
              <span>Three-Way Entity Matching & Document Reconciliation</span>
            </h3>

            {!hasVerifiedReceipt && (
              <div
                style={{
                  background: '#FEF2F2',
                  border: '1px solid #FECACA',
                  borderRadius: '6px',
                  padding: '8px 12px',
                  marginBottom: '12px',
                  fontSize: '12px',
                  color: '#991B1B',
                }}
              >
                No financial receipt fields could be verified from the uploaded image. Three-way matching cannot confirm claimed details.
              </div>
            )}

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(3, 1fr)',
                gap: '12px',
                marginBottom: '12px',
              }}
            >
              {/* 1. Money Match */}
              <div
                style={{
                  background: '#F9FAFB',
                  border: '1px solid #E5E7EB',
                  borderRadius: '6px',
                  padding: '10px 12px',
                }}
              >
                <div
                  style={{
                    fontSize: '11px',
                    textTransform: 'uppercase',
                    color: '#6B7280',
                    fontWeight: 600,
                    marginBottom: '4px',
                  }}
                >
                  1. Money Match
                </div>
                <div style={{ fontSize: '12px', color: '#374151', marginBottom: '2px' }}>
                  Claimed: <strong>{formatINR(claim.amountPaise)}</strong>
                </div>
                <div style={{ fontSize: '12px', color: '#374151', marginBottom: '6px' }}>
                  Receipt Total:{' '}
                  <strong>
                    {hasVerifiedReceipt && typeof vr.totalMinor === 'number'
                      ? formatINR(vr.totalMinor)
                      : 'Not detected'}
                  </strong>
                </div>
                {moneyStatus === 'UNVERIFIED' ? (
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      fontWeight: 600,
                      ...unverifiedBadgeStyle,
                    }}
                  >
                    UNVERIFIED
                  </span>
                ) : moneyStatus === 'DISCREPANCY' ? (
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      background: '#FEE2E2',
                      color: '#991B1B',
                      fontWeight: 600,
                    }}
                  >
                    DISCREPANCY
                  </span>
                ) : (
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      background: '#DCFCE7',
                      color: '#166534',
                      fontWeight: 600,
                    }}
                  >
                    MATCHED
                  </span>
                )}
              </div>

              {/* 2. Vendor Match */}
              <div
                style={{
                  background: '#F9FAFB',
                  border: '1px solid #E5E7EB',
                  borderRadius: '6px',
                  padding: '10px 12px',
                }}
              >
                <div
                  style={{
                    fontSize: '11px',
                    textTransform: 'uppercase',
                    color: '#6B7280',
                    fontWeight: 600,
                    marginBottom: '4px',
                  }}
                >
                  2. Vendor Match
                </div>
                <div style={{ fontSize: '12px', color: '#374151', marginBottom: '2px' }}>
                  Claimed: <strong>{claim.merchant || 'N/A'}</strong>
                </div>
                <div style={{ fontSize: '12px', color: '#374151', marginBottom: '6px' }}>
                  Receipt:{' '}
                  <strong>
                    {hasVerifiedReceipt && vr.merchant ? vr.merchant : 'Not detected'}
                  </strong>
                </div>
                {vendorStatus === 'UNVERIFIED' ? (
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      fontWeight: 600,
                      ...unverifiedBadgeStyle,
                    }}
                  >
                    UNVERIFIED
                  </span>
                ) : vendorStatus === 'VENDOR_MISMATCH' ? (
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      background: '#FEF3C7',
                      color: '#92400E',
                      fontWeight: 600,
                    }}
                  >
                    VENDOR MISMATCH
                  </span>
                ) : (
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      background: '#DCFCE7',
                      color: '#166534',
                      fontWeight: 600,
                    }}
                  >
                    VERIFIED
                  </span>
                )}
              </div>

              {/* 3. Category / Reason Match */}
              <div
                style={{
                  background: '#F9FAFB',
                  border: '1px solid #E5E7EB',
                  borderRadius: '6px',
                  padding: '10px 12px',
                }}
              >
                <div
                  style={{
                    fontSize: '11px',
                    textTransform: 'uppercase',
                    color: '#6B7280',
                    fontWeight: 600,
                    marginBottom: '4px',
                  }}
                >
                  3. Category / Reason
                </div>
                <div style={{ fontSize: '12px', color: '#374151', marginBottom: '2px' }}>
                  Claimed: <strong>{claim.category || 'N/A'}</strong>
                </div>
                <div style={{ fontSize: '12px', color: '#374151', marginBottom: '6px' }}>
                  Items:{' '}
                  <strong>
                    {!hasVerifiedReceipt
                      ? 'None detected'
                      : vr.lineItems && vr.lineItems.length > 0
                      ? `${vr.lineItems.length} item(s)`
                      : vr.detectedCategory || 'None detected'}
                  </strong>
                </div>
                {categoryStatus === 'UNVERIFIED' ? (
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      fontWeight: 600,
                      ...unverifiedBadgeStyle,
                    }}
                  >
                    UNVERIFIED
                  </span>
                ) : categoryStatus === 'CATEGORY_CONFLICT' ? (
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      background: '#FEF3C7',
                      color: '#92400E',
                      fontWeight: 600,
                    }}
                  >
                    CATEGORY CONFLICT
                  </span>
                ) : (
                  <span
                    style={{
                      fontSize: '11px',
                      padding: '2px 6px',
                      borderRadius: '4px',
                      background: '#DCFCE7',
                      color: '#166534',
                      fontWeight: 600,
                    }}
                  >
                    ALIGNED
                  </span>
                )}
              </div>
            </div>

            {/* Extracted Line Items List if available */}
            {hasVerifiedReceipt && vr.lineItems && vr.lineItems.length > 0 && (
              <div style={{ marginTop: '8px', borderTop: '1px dashed #E5E7EB', paddingTop: '8px' }}>
                <div
                  style={{
                    fontSize: '11px',
                    color: '#6B7280',
                    fontWeight: 600,
                    marginBottom: '4px',
                  }}
                >
                  VERIFIED RECEIPT LINE ITEMS
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: '4px' }}>
                  {vr.lineItems.map((li, idx) => (
                    <div
                      key={idx}
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        fontSize: '12px',
                        color: '#4B5563',
                      }}
                    >
                      <span>
                        &bull; {li.description} {li.quantity ? `(x${li.quantity})` : ''}
                      </span>
                      <span className="fc-mono">{formatINR(li.amountMinor)}</span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>

          {/* Audit & Discrepancy Warnings */}
          {(claim.status === 'NEEDS_REVIEW' ||
            claim.status === 'POSSIBLE_DUPLICATE' ||
            claim.status === 'REJECTED' ||
            (claim.policyViolations && claim.policyViolations.length > 0)) && (
            <div
              className="fc-discrepancy-card"
              style={{
                background: isRejected ? '#FEF2F2' : '#FEF3C7',
                border: `1px solid ${isRejected ? '#EF4444' : '#F59E0B'}`,
                borderRadius: '8px',
                padding: '12px 16px',
                marginBottom: '16px',
                color: isRejected ? '#991B1B' : '#92400E',
              }}
            >
              <div
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                  fontWeight: 600,
                  marginBottom: '4px',
                }}
              >
                {isRejected ? (
                  <XCircle size={16} color="#DC2626" />
                ) : (
                  <AlertTriangle size={16} color="#D97706" />
                )}
                <span>
                  {isRejected
                    ? 'Claim Auto-Rejected'
                    : 'Verification Alert: Action Required'}
                </span>
              </div>
              <p style={{ margin: 0, fontSize: '13px' }}>
                {claim.status === 'POSSIBLE_DUPLICATE'
                  ? 'Perceptual dHash similarity matched a previously submitted receipt.'
                  : claim.policyViolations && claim.policyViolations.length > 0
                  ? claim.policyViolations.join(' • ')
                  : 'Automated extraction or policy cross-verification flagged a discrepancy. Pending manager review.'}
              </p>
            </div>
          )}

          {/* 8-Stage Pipeline Visualization */}
          <div className="fc-pipeline-section">
            <h3 className="fc-pipeline-title">
              <BrainCircuit size={16} />
              <span>Autonomous Verification Pipeline Audit Trail</span>
            </h3>

            <div className="fc-pipeline-timeline">
              {stages.map((st) => (
                <div key={st.num} className={`fc-timeline-step ${st.status.toLowerCase()}`}>
                  <div className="fc-step-indicator">
                    {st.status === 'COMPLETED' ? (
                      <CheckCircle size={16} className="fc-step-icon done" />
                    ) : st.status === 'FAILED' ? (
                      <XCircle size={16} color="#DC2626" />
                    ) : st.status === 'WARNING' ? (
                      <AlertTriangle size={16} className="fc-step-icon warn" />
                    ) : (
                      <Clock size={16} className="fc-step-icon pending" />
                    )}
                    <span className="fc-step-line" />
                  </div>
                  <div className="fc-step-content">
                    <div className="fc-step-header">
                      <span className="fc-step-name">
                        Stage {st.num}: {st.name}
                      </span>
                      <span className={`fc-step-pill ${st.status.toLowerCase()}`}>
                        {st.status}
                      </span>
                    </div>
                    <p className="fc-step-desc">{st.desc}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </div>

        {/* Footer */}
        <div className="fc-modal-footer">
          <button className="fc-btn fc-btn-secondary" onClick={onClose}>
            Close Inspector
          </button>
        </div>
      </div>
    </div>
  );
}
