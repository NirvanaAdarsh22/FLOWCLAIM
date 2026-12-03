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

  const client = options.client || (
    process.env.GEMINI_API_KEY && realReceiptAi?.GoogleGeminiClient
      ? new realReceiptAi.GoogleGeminiClient({ apiKey: process.env.GEMINI_API_KEY })
      : (realReceiptAi?.OfflineReceiptAnalyzerClient ? new realReceiptAi.OfflineReceiptAnalyzerClient() : null)
  );

  return {
    async extract({ claimId, bytes, contentType, fileName }) {
      if (options.extractMock) {
        return options.extractMock({ claimId, bytes, contentType, fileName });
      }

      if (realReceiptAi?.createReceiptExtractor && client) {
        const extractor = realReceiptAi.createReceiptExtractor({ client, config: options.config || {} });
        return extractor.extract({ claimId, bytes, contentType, fileName });
      }

      // If no AI client available, classify document offline
      if (realReceiptAi?.classifyDocumentOffline) {
        const classification = realReceiptAi.classifyDocumentOffline({ bytes, contentType, fileName });
        if (!classification.isFinancialDocument) {
          return {
            ok: false,
            code: 'NOT_A_FINANCIAL_DOCUMENT',
            message: classification.reason || 'Uploaded file is not a valid receipt or financial invoice',
            retryable: false,
          };
        }
      }

      return { ok: false, code: 'EXTRACTION_UNAVAILABLE', message: 'Receipt extraction could not be verified; manual review required', retryable: false };
    },

    async summarize({ claimId, decision, violations = [], anomaly = null }) {
      if (options.summarizeMock) {
        return options.summarizeMock({ claimId, decision, violations, anomaly });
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
        modelId: 'gemini-1.5-flash',
        generatedAt: new Date().toISOString(),
      };
    },
  };
}
