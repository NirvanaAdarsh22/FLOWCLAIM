/**
 * @file worker/src/services/stageAdapters.js
 * Stage coordination adapters for Stages 4 (AI extraction), 5 (Policy DAG),
 * 6 (Anomaly detection), and 7 (Ledger commit).
 */

/**
 * Creates an extraction adapter that attempts to use @flowclaim/receipt-ai if available,
 * or fallback test extraction generator.
 *
 * @param {object} [options]
 * @returns {{ extract: Function, summarize: Function }}
 */
export function createReceiptAiAdapter(options = {}) {
  let realReceiptAi = options.receiptAiModule || null;
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  const defaultTolerance = Number.isFinite(Number(process.env.RECEIPT_TOTAL_TOLERANCE_MINOR))
    ? Number(process.env.RECEIPT_TOTAL_TOLERANCE_MINOR)
    : 100;

  const client = options.client || (
    apiKey && realReceiptAi?.GoogleGeminiClient
      ? new realReceiptAi.GoogleGeminiClient({ apiKey })
      : null
  );

  return {
    async extract({ claimId, bytes, contentType, fileName }) {
      if (options.extractMock) {
        return options.extractMock({ claimId, bytes, contentType, fileName });
      }

      if (realReceiptAi?.createReceiptExtractor && client) {
        const extractor = realReceiptAi.createReceiptExtractor({
          client,
          config: { totalToleranceMinor: defaultTolerance, ...(options.config || {}) },
        });
        return extractor.extract({ claimId, bytes, contentType, fileName });
      }

      return { ok: false, code: 'EXTRACTION_UNAVAILABLE', message: 'Receipt extraction could not be verified; manual review required', retryable: false };
    },

    async summarize({ claimId, decision, violations = [], anomaly = null }) {
      if (options.summarizeMock) {
        return options.summarizeMock({ claimId, decision, violations, anomaly });
      }

      if (realReceiptAi?.createBreachSummarizer && client) {
        const summarizer = realReceiptAi.createBreachSummarizer({
          client,
          config: options.config || {},
        });
        return summarizer.summarize({ claimId, decision, violations, anomaly });
      }

      // Default deterministic breach summary generator (post-decision)
      const reasons = [];
      if (violations.length > 0) {
        reasons.push(`Policy violations detected: ${violations.map((v) => v.code || v.description).join(', ')}.`);
      }
      if (anomaly?.flagged) {
        reasons.push(`Spending anomaly flagged (score: ${anomaly.score}).`);
      }
      if (decision.outcome === 'APPROVED') {
        reasons.push('Claim verified and approved in accordance with policy guidelines.');
      } else if (reasons.length === 0) {
        reasons.push(`Claim transitioned to ${decision.outcome} by automated verification.`);
      }

      return {
        text: reasons.join(' '),
        modelId: 'system-deterministic',
        generatedAt: new Date().toISOString(),
      };
    },
  };
}
