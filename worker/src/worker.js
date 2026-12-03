/**
 * @file worker/src/worker.js
 * Main entry point for the BullMQ background worker daemon.
 */

import { config } from './config/index.js';
import { QUEUE_NAME, JOB_NAMES } from './queues/claimQueue.js';
import { createClaimStateClient } from './services/claimStateClient.js';
import { createReceiptStorageClient } from './integrations/s3Client.js';
import { createFraudEngine, createMemoryFingerprintStore, createRedisFingerprintStore } from '../../packages/fraud-engine/src/index.js';
import { createReceiptAiAdapter } from './services/stageAdapters.js';
import { createProcessClaimProcessor } from './processors/processClaim.js';
import { createCommitManagerApprovalProcessor } from './processors/commitManagerApproval.js';
import { createReconciliationService } from './services/reconciliationService.js';
import * as policyEngine from '../../packages/policy-engine/src/index.js';
import * as receiptAiPackage from '../../packages/receipt-ai/src/index.js';
import { createAnomalyEngine } from '../../packages/anomaly-engine/src/index.js';

async function bootstrap(deps = {}) {
  const Worker = deps.Worker || (await import('bullmq')).Worker;
  const Redis = deps.Redis || (await import('ioredis')).default;
  if (config.internalApiToken.length < 32) throw new Error('Strong INTERNAL_API_TOKEN required');
  console.log(`[FlowClaim Worker] Initializing on queue '${QUEUE_NAME}' (env: ${config.env})...`);

  const redisConnection = new Redis(config.redisUrl, { maxRetriesPerRequest: null, enableReadyCheck: false });
  redisConnection.on('error', () => console.error('[Worker] Redis connection unavailable'));
  const fingerprintStore = createRedisFingerprintStore(redisConnection);

  const fraudEngine = createFraudEngine({
    store: fingerprintStore,
    config: { hammingThreshold: config.worker.hammingThreshold },
  });

  // 3. Initialize ports and stage services
  const claimState = createClaimStateClient();
  const storage = createReceiptStorageClient();
  const receiptAi = createReceiptAiAdapter({
    receiptAiModule: receiptAiPackage,
  });
  const anomalyEngine = createAnomalyEngine({ config: { k: 5, threshold: 2.5 } });
  const ledger = { commitClaim: input => claimState.commitFinancial(input.claimId) };

  const processClaimProcessor = createProcessClaimProcessor({
    claimState,
    storage,
    fraudEngine,
    receiptAi,
    policyEngine,
    anomalyEngine,
    ledger,
  });

  const commitManagerApprovalProcessor = createCommitManagerApprovalProcessor({
    claimState,
    ledger,
  });

  const reconciliationService = { reconcile: () => claimState.reconcile() };

  // 4. Router function for BullMQ jobs
  async function jobRouter(job) {
    console.log(`[FlowClaim Worker] Executing job '${job.name}' (id: ${job.id})`);
    switch (job.name) {
      case JOB_NAMES.PROCESS_CLAIM:
        return processClaimProcessor(job);
      case JOB_NAMES.COMMIT_MANAGER_APPROVAL:
        // Manager decisions now use the authenticated synchronous API.
        // Do not execute old queue payloads without a fresh authorized request.
        return { claimId: job.data?.claimId, skipped: true, reason: 'LEGACY_MANAGER_JOB' };
      case JOB_NAMES.RECONCILE_LEDGER:
        return reconciliationService.reconcile();
      default:
        throw new Error(`Unknown job type '${job.name}' received by worker`);
    }
  }

  if (!redisConnection) {
    console.log('[FlowClaim Worker] Offline mode initialized successfully.');
    return { close: async () => {} };
  }

  // 5. Initialize BullMQ Worker
  const worker = new Worker(QUEUE_NAME, jobRouter, {
    connection: redisConnection,
    concurrency: config.worker.concurrency,
  });

  worker.on('error', () => console.error('[Worker] Queue unavailable'));
  await worker.waitUntilReady();
  const heartbeat = async () => {
    await redisConnection.set('flowclaim:worker:heartbeat', new Date().toISOString(), 'EX', 90);
    await claimState.reconcile();
  };
  const runHeartbeat = () => heartbeat().catch(() => console.warn('[Worker] Heartbeat or recovery unavailable'));
  await runHeartbeat();
  const timer = setInterval(runHeartbeat, 30000);
  timer.unref();
  worker.on('completed', (job) => {
    console.log(`[FlowClaim Worker] Job '${job.name}' (id: ${job.id}) COMPLETED.`);
  });

  worker.on('failed', async (job, err) => {
    console.error(`[FlowClaim Worker] Job failed (${job?.id})`);
    if (job?.data?.claimId) {
      try {
        await claimState.recordFailure(job.data.claimId, {
          stage: job.name,
          code: 'WORKER_JOB_FAILED',
          message: "Worker processing failed",
          attempt: job.attemptsMade || 1,
          exhausted: job.name === JOB_NAMES.PROCESS_CLAIM && job.attemptsMade >= (job.opts?.attempts || 1),
        });
      } catch {
        // Suppress secondary reporting errors
      }
    }
  });

  // Graceful shutdown handling
  const shutdown = async (signal) => {
    console.log(`[FlowClaim Worker] Received ${signal}. Shutting down gracefully...`);
    clearInterval(timer);
    await worker.close();
    if (redisConnection) redisConnection.disconnect();
    process.exit(0);
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  console.log(`[FlowClaim Worker] Listening with concurrency ${config.worker.concurrency}. Ready.`);
  return worker;
}

// Auto-start when executed directly
if (process.argv[1] && process.argv[1].endsWith('worker.js')) {
  bootstrap().catch((err) => {
    console.error('[FlowClaim Worker] Fatal error on startup:', err);
    process.exit(1);
  });
}

export { bootstrap };
