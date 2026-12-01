'use strict';

const { Queue, Worker } = require('bullmq');
const { pool } = require('../db');
const { storage } = require('../middleware/als');
const GeminiProvider = require('../ai/providers/gemini.provider');

const AI_DOCUMENT_QUEUE_NAME = 'ai-document-indexing';
let queueInstance = null;
let workerInstance = null;

function getBullConnection() {
  const rawUrl = (process.env.REDIS_URL || '').trim();
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    return {
      host: parsed.hostname,
      port: Number(parsed.port || 6379),
      username: parsed.username || undefined,
      password: parsed.password || undefined,
      tls: parsed.protocol === 'rediss:' ? {} : undefined,
      maxRetriesPerRequest: null,
    };
  } catch {
    return null;
  }
}

async function indexDocumentEmbeddings({ companyId, documentId }) {
  if (!process.env.GEMINI_API_KEY || !process.env.GEMINI_API_KEY.trim()) {
    return { indexed: 0, skipped: true, reason: 'gemini_not_configured' };
  }
  const gemini = new GeminiProvider();
  return storage.run({ companyId: String(companyId), role: 'owner' }, async () => {
    const chunksRes = await pool.query(
      `SELECT id, content FROM public.ai_document_chunks
        WHERE company_id = $1 AND document_id = $2::uuid AND embedding IS NULL
        ORDER BY chunk_index ASC LIMIT 100`,
      [String(companyId), String(documentId)]
    );
    let indexed = 0;
    for (const row of chunksRes.rows) {
      const emb = await gemini.generateEmbedding({ text: row.content });
      await pool.query(
        `UPDATE public.ai_document_chunks
            SET embedding = $3::jsonb,
                embedding_model = $4,
                embedding_dimensions = $5
          WHERE company_id = $1 AND id = $2::uuid`,
        [String(companyId), row.id, JSON.stringify(emb.embedding), emb.model, emb.dimensions]
      );
      indexed += 1;
    }
    return { indexed, skipped: false };
  });
}

async function enqueueDocumentEmbeddingJob({ companyId, documentId }) {
  const connection = getBullConnection();
  if (!connection) return { queued: false, reason: 'redis_unavailable' };
  try {
    if (!queueInstance) {
      queueInstance = new Queue(AI_DOCUMENT_QUEUE_NAME, { connection });
    }
    await queueInstance.add(
      'embed-document',
      { companyId: String(companyId), documentId: String(documentId) },
      { attempts: 3, backoff: { type: 'exponential', delay: 2000 }, removeOnComplete: 50, removeOnFail: 100 }
    );
    return { queued: true };
  } catch (err) {
    return { queued: false, reason: err?.message || 'queue_error' };
  }
}

function startAiDocumentWorker() {
  if (workerInstance) return workerInstance;
  const connection = getBullConnection();
  if (!connection) return null;
  workerInstance = new Worker(
    AI_DOCUMENT_QUEUE_NAME,
    async (job) => indexDocumentEmbeddings(job.data),
    { connection, concurrency: 2 }
  );
  workerInstance.on('failed', (job, err) => {
    console.warn(`[AI Document Worker] Job ${job?.id} failed:`, err?.message);
  });
  return workerInstance;
}

module.exports = {
  AI_DOCUMENT_QUEUE_NAME,
  indexDocumentEmbeddings,
  enqueueDocumentEmbeddingJob,
  startAiDocumentWorker,
};
