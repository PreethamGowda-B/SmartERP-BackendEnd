/**
 * services/invoiceService.js
 *
 * Domain Service for Job-Centric Financial & Invoicing System
 * Handles Draft Preparation, Invoice Finalization, Versioning,
 * Dispute Management, View/Download Tracking, and Payment Settlement.
 */

'use strict';

const { pool } = require('../db');
const crypto = require('crypto');
const auditService = require('./auditService');
const pdfInvoiceService = require('./pdfInvoiceService');
const { calculateInvoice, roundMoney } = require('./invoiceMath');
// Translate persisted/API snake_case fields exactly once. Passing the API
// object to the camelCase math helper previously ignored zero GST, extra
// charges, discount and interstate selection.
function calculateApiInvoice(invoiceData, lineItems, labourHours=0, labourRate=0) {
  return calculateInvoice({
    lineItems,labourHours,labourRate,
    equipmentCharges:invoiceData.equipment_charges ?? 0,
    transportCharges:invoiceData.transport_charges ?? 0,
    additionalCharges:invoiceData.additional_charges ?? 0,
    discountAmount:invoiceData.discount_amount ?? 0,
    gstRate:invoiceData.gst_rate ?? 18,
    isInterState:Boolean(invoiceData.is_inter_state)
  });
}


async function allocateInvoiceNumber(client, companyId) {
  // Lock one tenant row so every invoice path serializes number allocation company-wide.
  const company = await client.query('SELECT id FROM companies WHERE id::text = $1::text FOR UPDATE', [String(companyId)]);
  if (!company.rows.length) throw new Error('Company not found');
  const year = new Date().getFullYear();
  const numbers = await client.query(
    `SELECT invoice_number FROM invoices WHERE company_id::text = $1::text`,
    [String(companyId)]
  );
  const prefix = `INV-${year}-`;
  const maxSequence = numbers.rows.reduce((max, row) => {
    const match = String(row.invoice_number || '').match(new RegExp(`^INV-${year}-(\\d+)$`));
    return match ? Math.max(max, Number(match[1])) : max;
  }, 0);
  return `${prefix}${String(maxSequence + 1).padStart(4, '0')}`;
}

function canonicalDirectInvoicePayload(companyId, invoiceData = {}) {
  const canonicalNumber = (value, fallback) => {
    const parsed = Number(value ?? fallback);
    return Number.isFinite(parsed) ? parsed.toFixed(2) : String(value ?? fallback);
  };
  const allowedTypes = new Set(['service', 'labour', 'labor', 'material', 'equipment', 'transport', 'extra']);
  const items = (Array.isArray(invoiceData.lineItems) ? invoiceData.lineItems : []).map((item) => {
    const rawType = String(item.item_type || 'service').trim().toLowerCase();
    const itemType = allowedTypes.has(rawType) ? rawType : 'service';
    return {
      item_type: itemType,
      description: String(item.description || 'Item Description').trim(),
      hsn_code: String(item.hsn_code || (itemType === 'material' ? '847990' : '998311')).trim(),
      quantity: canonicalNumber(item.quantity, 1),
      unit_price: canonicalNumber(item.unit_price, 0),
      inventory_item_id: item.inventory_item_id == null ? null : String(item.inventory_item_id),
    };
  });

  // Preserve item order because it is visible on the invoice. Include every
  // input that changes persisted invoice data, tax/total calculations, payment,
  // customer resolution, due dates, inventory effects, or generated PDF text.
  return {
    company_id: String(companyId),
    customer_id: String(invoiceData.customer_id || ''),
    customer_name: String(invoiceData.customer_name || 'Walk-in Customer').trim(),
    customer_email: String(invoiceData.customer_email || '').trim(),
    customer_phone: String(invoiceData.customer_phone || '').trim(),
    customer_address: String(invoiceData.customer_address || '').trim(),
    customer_gstin: String(invoiceData.customer_gstin || '').trim(),
    auto_create_customer: Boolean(invoiceData.auto_create_customer),
    invoice_type: String(invoiceData.invoice_type || 'walk_in').trim(),
    items,
    labour_hours: canonicalNumber(invoiceData.labour_hours, 0),
    labour_rate: canonicalNumber(invoiceData.labour_rate, 0),
    equipment_charges: canonicalNumber(invoiceData.equipment_charges, 0),
    transport_charges: canonicalNumber(invoiceData.transport_charges, 0),
    additional_charges: canonicalNumber(invoiceData.additional_charges, 0),
    discount_amount: canonicalNumber(invoiceData.discount_amount, 0),
    is_inter_state: Boolean(invoiceData.is_inter_state),
    gst_rate: canonicalNumber(invoiceData.gst_rate, 18),
    payment_status: invoiceData.payment_status === 'paid' ? 'paid' : 'issued',
    payment_method: String(invoiceData.payment_method || (invoiceData.payment_status === 'paid' ? 'cash' : '')).trim().toLowerCase(),
    transaction_reference: String(invoiceData.transaction_reference || 'COUNTER_SALE').trim(),
    payment_notes: String(invoiceData.payment_notes || 'Immediate counter payment').trim(),
    due_days: Number.parseInt(invoiceData.due_days || 0, 10) || 0,
    payment_terms: String(invoiceData.payment_terms || (invoiceData.payment_status === 'paid' ? 'Immediate Payment' : 'Due on receipt')),
    customer_notes: String(invoiceData.customer_notes || 'Thank you for your business!'),
    internal_notes: String(invoiceData.internal_notes || ''),
  };
}

function directInvoiceFingerprint(companyId, invoiceData) {
  return crypto.createHash('sha256')
    .update(JSON.stringify(canonicalDirectInvoicePayload(companyId, invoiceData)))
    .digest('hex');
}

function directInvoiceConflict(message = 'This idempotency key was already used for a direct invoice with different details.') {
  const error = new Error(message);
  error.statusCode = 409;
  return error;
}

async function fetchProductionInvoiceSource(client, productionOrderId, companyId, lock = false) {
  const result = await client.query(
    `SELECT o.*, c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone,
            COALESCE(q.accepted_quantity,0) AS accepted_quantity
       FROM production_orders o
       LEFT JOIN customers c ON c.id::text=o.customer_id::text AND c.company_id::text=o.company_id::text
       LEFT JOIN LATERAL (
         SELECT SUM(i.accepted_quantity) AS accepted_quantity
           FROM production_inspections i
          WHERE i.company_id::text=o.company_id::text AND i.order_id=o.id
       ) q ON TRUE
      WHERE o.id::text=$1::text AND o.company_id::text=$2::text${lock ? ' FOR UPDATE OF o' : ''}`,
    [String(productionOrderId), String(companyId)]
  );
  if (!result.rows.length) {
    const error = new Error('Production order not found for this company.'); error.statusCode = 404; throw error;
  }
  const order = result.rows[0];
  const accepted = Number(order.accepted_quantity || 0);
  const planned = Number(order.planned_quantity || 0);
  // Initial implementation uses whole-order invoicing. Partial invoicing needs a
  // billed-quantity ledger and is deliberately rejected until that policy exists.
  if (order.status !== 'ready_for_dispatch' || accepted + 0.0005 < planned) {
    const error = new Error('A production invoice is available after the full order quantity is accepted and verified as ready for dispatch.');
    error.statusCode = 409; throw error;
  }
  if (!order.customer_id || !order.customer_name) {
    const error = new Error('The production order customer is not verified for invoicing.'); error.statusCode = 409; throw error;
  }
  return order;
}

function assertProductionInvoiceLineQuantities(items, order) {
  if (!order?.is_production_order) return;
  const componentQuantity = items
    .filter((item) => ['product', 'component', 'manufactured_component'].includes(String(item.item_type || '').toLowerCase()))
    .reduce((total, item) => total + Number(item.quantity || 0), 0);
  if (Math.abs(componentQuantity - Number(order.accepted_quantity || 0)) > 0.0005) {
    const error = new Error('The component invoice quantity must match the full Owner-accepted production quantity.');
    error.statusCode = 400; throw error;
  }
}

class InvoiceService {
  static async createJobDraft({ companyId, jobId, userId }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const jobRes = await client.query(
        `SELECT j.*, c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone
         FROM jobs j LEFT JOIN customers c ON j.customer_id::text = c.id::text AND c.company_id::text = j.company_id::text
         WHERE j.id::text = $1::text AND j.company_id::text = $2::text FOR UPDATE OF j`,
        [String(jobId), String(companyId)]
      );
      if (!jobRes.rows.length) throw new Error('Job not found for this company');
      const job = jobRes.rows[0];
      const existing = await client.query(
        `SELECT * FROM invoices WHERE job_id::text = $1::text AND company_id::text = $2::text
         AND status <> 'cancelled' ORDER BY created_at DESC LIMIT 1 FOR UPDATE`,
        [String(jobId), String(companyId)]
      );
      if (existing.rows.length) {
        await client.query('COMMIT');
        return existing.rows[0];
      }
      const invoiceNumber = await allocateInvoiceNumber(client, companyId);
      const inserted = await client.query(
        `INSERT INTO invoices (company_id, job_id, customer_id, customer_name, customer_email,
          customer_phone, invoice_number, status, amount_paid, amount_due, total_amount,
          created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', 0, 0, 0, NOW(), NOW()) RETURNING *`,
        [companyId, job.id, job.customer_id || null, job.customer_name || 'Customer',
          job.customer_email || '', job.customer_phone || '', invoiceNumber]
      );
      await client.query('COMMIT');
      auditService.log({ companyId, actorType: userId ? 'user' : 'system', actorId: userId || null,
        actionType: 'invoice_draft_created', entityType: 'invoice', entityId: inserted.rows[0].id,
        newValue: { job_id: job.id, invoice_number: invoiceNumber } }).catch(() => {});
      return inserted.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  static async createProductionOrderDraft({ companyId, productionOrderId, userId }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const order = await fetchProductionInvoiceSource(client, productionOrderId, companyId, true);
      const existing = await client.query(
        `SELECT i.* FROM production_order_invoice_links l
         JOIN invoices i ON i.id=l.invoice_id AND i.company_id::text=l.company_id
         WHERE l.company_id=$1 AND l.production_order_id=$2::uuid AND i.status <> 'cancelled'
         ORDER BY CASE WHEN i.status='draft' THEN 0 ELSE 1 END, i.created_at DESC
         LIMIT 1 FOR UPDATE OF i`,
        [String(companyId), String(productionOrderId)]
      );
      if (existing.rows.length) {
        await client.query('COMMIT');
        return existing.rows[0];
      }
      const invoiceNumber = await allocateInvoiceNumber(client, companyId);
      const inserted = await client.query(
        `INSERT INTO invoices (company_id, job_id, customer_id, customer_name, customer_email,
          customer_phone, invoice_number, invoice_type, status, amount_paid, amount_due, total_amount,
          created_at, updated_at)
         VALUES ($1, NULL, $2, $3, $4, $5, $6, 'production', 'draft', 0, 0, 0, NOW(), NOW()) RETURNING *`,
        [companyId, order.customer_id, order.customer_name, order.customer_email || '', order.customer_phone || '', invoiceNumber]
      );
      const invoice = inserted.rows[0];
      await client.query(
        `INSERT INTO production_order_invoice_links(company_id,production_order_id,invoice_id,linked_by)
         VALUES ($1,$2::uuid,$3,$4)`,
        [String(companyId), String(productionOrderId), invoice.id, userId || null]
      );
      await client.query('COMMIT');
      auditService.log({ companyId, actorType: 'user', actorId: userId || null,
        actionType: 'production_invoice_draft_created', entityType: 'invoice', entityId: invoice.id,
        newValue: { production_order_id: String(productionOrderId), invoice_number: invoiceNumber } }).catch(() => {});
      return invoice;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  static async prepareInvoiceDataForProductionOrder(productionOrderId, companyId) {
    const client = await pool.connect();
    try {
      const order = await fetchProductionInvoiceSource(client, productionOrderId, companyId, false);
      const existingResult = await client.query(
        `SELECT i.* FROM production_order_invoice_links l
         JOIN invoices i ON i.id=l.invoice_id AND i.company_id::text=l.company_id
         WHERE l.company_id=$1 AND l.production_order_id=$2::uuid AND i.status <> 'cancelled'
         ORDER BY CASE WHEN i.status='draft' THEN 0 ELSE 1 END, i.created_at DESC LIMIT 1`,
        [String(companyId), String(productionOrderId)]
      );
      const existingInvoice = existingResult.rows[0] || null;
      const itemResult = existingInvoice ? await client.query(
        `SELECT item_type,description,hsn_code,quantity,unit_price,total_amount
           FROM invoice_items WHERE invoice_id=$1 ORDER BY id`, [existingInvoice.id]
      ) : { rows: [] };
      const componentLine = {
        item_type: 'product', description: order.component_name, hsn_code: '',
        quantity: Number(order.accepted_quantity), unit_price: 0,
        total_amount: 0,
      };
      return {
        sourceType: 'production_order',
        productionOrder: {
          id: String(order.id), order_number: order.order_number, component_name: order.component_name,
          part_number: order.part_number, customer_order_reference: order.customer_order_reference,
          planned_quantity: Number(order.planned_quantity), accepted_quantity: Number(order.accepted_quantity),
          unit: order.unit, status: order.status,
        },
        job: {
          id: String(order.id), title: `${order.component_name} (${order.order_number})`,
          description: order.instructions || '', status: 'completed', customer_id: order.customer_id,
          customer_name: order.customer_name, customer_email: order.customer_email || '',
          customer_phone: order.customer_phone || '', accepted_quantity: Number(order.accepted_quantity), is_production_order: true,
        },
        existingInvoice,
        prefilled: {
          labour_hours: Number(existingInvoice?.labour_hours || 0),
          labour_rate: Number(existingInvoice?.labour_rate || 0),
          line_items: itemResult.rows.length ? itemResult.rows : [componentLine],
          equipment_charges: Number(existingInvoice?.equipment_charges || 0),
          transport_charges: Number(existingInvoice?.transport_charges || 0),
          additional_charges: Number(existingInvoice?.additional_charges || 0),
          discount_amount: Number(existingInvoice?.discount_amount || 0),
          gst_rate: Number(existingInvoice?.gst_rate || 0),
          is_inter_state: Boolean(existingInvoice?.is_inter_state),
          payment_terms: existingInvoice?.payment_terms || 'Due on receipt',
          customer_notes: existingInvoice?.customer_notes || 'Thank you for your business!',
          internal_notes: existingInvoice?.internal_notes || '',
          due_days: 15,
        },
      };
    } finally { client.release(); }
  }

  /**
   * Fetches pre-populated data for the Dedicated Invoice Editor Page.
   * Pulls job details, labor hours, material requests, customer info, and company rates.
   */
  static async prepareInvoiceDataForJob(identifier, companyId) {
    if (!identifier) {
      const err = new Error('Job or Invoice identifier is required');
      err.statusCode = 400;
      throw err;
    }

    let jobRes = await pool.query(
      `SELECT j.*, 
              c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone
       FROM jobs j
       LEFT JOIN customers c ON j.customer_id::text = c.id::text AND c.company_id::text = j.company_id::text
       WHERE j.id::text = $1::text AND j.company_id::text = $2::text`,
      [String(identifier), String(companyId)]
    );

    // If not found by job ID, check if identifier is actually an invoice ID
    if (jobRes.rows.length === 0) {
      const invCheck = await pool.query(
        `SELECT id, job_id FROM invoices WHERE id::text = $1::text AND company_id::text = $2::text`,
        [String(identifier), String(companyId)]
      );
      if (invCheck.rows.length > 0 && invCheck.rows[0].job_id) {
        jobRes = await pool.query(
          `SELECT j.*, 
                  c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone
           FROM jobs j
           LEFT JOIN customers c ON j.customer_id::text = c.id::text AND c.company_id::text = j.company_id::text
           WHERE j.id::text = $1::text AND j.company_id::text = $2::text`,
          [String(invCheck.rows[0].job_id), String(companyId)]
        );
      } else if (invCheck.rows.length > 0 && !invCheck.rows[0].job_id) {
        // Direct / Walk-in invoice without a linked job
        const invRowRes = await pool.query(
          `SELECT * FROM invoices WHERE id::text = $1::text AND company_id::text = $2::text`,
          [String(identifier), String(companyId)]
        );
        const invRow = invRowRes.rows[0];
        const itemsRes = await pool.query(
          `SELECT item_type, description, hsn_code, quantity, unit_price, total_amount 
           FROM invoice_items WHERE invoice_id::text = $1::text AND company_id::text = $2::text ORDER BY id ASC`,
          [String(invRow.id), String(companyId)]
        );

        return {
          job: {
            id: invRow.id,
            title: `Direct Invoice (${invRow.invoice_number})`,
            description: invRow.customer_notes || 'Walk-in / Direct Sale',
            status: 'completed',
            started_at: invRow.created_at,
            completed_at: invRow.created_at,
            customer_id: invRow.customer_id,
            customer_name: invRow.customer_name || 'Walk-in Customer',
            customer_email: invRow.customer_email || '',
            customer_phone: invRow.customer_phone || '',
            is_billable: true,
          },
          existingInvoice: invRow,
          prefilled: {
            labour_hours: parseFloat(invRow.labour_hours || 0),
            labour_rate: parseFloat(invRow.labour_rate || 0),
            materials_used: [],
            line_items: itemsRes.rows,
            equipment_charges: parseFloat(invRow.equipment_charges || 0),
            transport_charges: parseFloat(invRow.transport_charges || 0),
            additional_charges: parseFloat(invRow.additional_charges || 0),
            discount_amount: parseFloat(invRow.discount_amount || 0),
            gst_rate: parseFloat(invRow.gst_rate ?? 18.0),
            is_inter_state: Boolean(invRow.is_inter_state),
            payment_terms: invRow.payment_terms || 'Due on receipt',
            customer_notes: invRow.customer_notes || 'Thank you for your business!',
            internal_notes: invRow.internal_notes || '',
            due_days: 15,
          },
        };
      }
    }

    if (jobRes.rows.length === 0) {
      const err = new Error(`Job or Invoice ${identifier} not found`);
      err.statusCode = 404;
      throw err;
    }

    const job = jobRes.rows[0];

    // Calculate labor hours
    let laborHours = 0;
    if (job.started_at && job.completed_at) {
      const startMs = new Date(job.started_at).getTime();
      const endMs = new Date(job.completed_at).getTime();
      if (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs > startMs) laborHours = Number(((endMs - startMs) / (1000 * 60 * 60)).toFixed(2));
    }

    // Get hourly rate from company_settings (cached with 60s TTL) or default
    let hourlyRate = Math.max(0, Number(job.hourly_rate) || 0);
    try {
      const { getCompanySetting } = require('./companySettingsService');
      const cachedRate = await getCompanySetting(companyId, 'hourly_rate', null, pool);
      if (cachedRate != null) {
        if (Number.isFinite(Number(cachedRate)) && Number(cachedRate) >= 0) hourlyRate = Number(cachedRate);
      }
    } catch (_) {}

    // Pull materials used from material_requests approved for this company/job
    let materialsUsed = [];
    try {
      const materialsRes = await pool.query(
        `SELECT item_name, quantity, description 
         FROM material_requests 
         WHERE company_id::text = $1::text AND job_id::text = $2::text AND status = 'approved'
         ORDER BY created_at DESC`,
        [String(companyId), String(job.id)]
      );

      materialsUsed = materialsRes.rows.map((m) => ({
        item_name: m.item_name,
        quantity: Number(m.quantity || 0),
        unit_cost: 0,
        total_cost: 0,
      }));
    } catch (mErr) {
      console.warn('[invoiceService] material_requests query non-fatal warning:', mErr.message);
    }

    // A quotation is a commercial baseline, not an issued invoice. Preserve it
    // for owner review without automatically charging its amounts.
    let quotationReference = null;
    try {
      const quote = await pool.query(
        "SELECT id,quotation_number,total_amount,labor_amount,spares_amount,travel_amount,to_jsonb(q)->>'version_number' AS version_number FROM service_quotations q WHERE q.company_id::text=$1 AND q.job_id::text=$2 AND q.status='converted_to_job' ORDER BY q.created_at DESC LIMIT 1",
        [String(companyId), String(job.id)]
      );
      quotationReference = quote.rows[0] || null;
    } catch (_) { /* optional quotation module */ }
    const reviewWarnings = [];
    if (!laborHours) reviewWarnings.push('No valid service start/end interval is recorded. Confirm actual billable hours.');
    else reviewWarnings.push('Prefilled elapsed service time is not necessarily billable labor; verify before issuing.');
    if (!hourlyRate) reviewWarnings.push('No hourly rate is configured. Enter the agreed rate if billing labor.');
    if (materialsUsed.length) reviewWarnings.push('Approved material requests are not confirmed consumption. Verify quantities and actual unit prices.');

    // Check if an existing invoice already exists for this job or was queried via invoice ID
    let existingInvoice = null;
    let existingLineItems = [];
    try {
      const invQuery = await pool.query(
        `SELECT * FROM invoices 
         WHERE (job_id::text = $1::text OR id::text = $2::text) AND company_id::text = $3::text 
         ORDER BY CASE WHEN status = 'draft' THEN 0 ELSE 1 END, created_at DESC LIMIT 1`,
        [String(job.id), String(identifier), String(companyId)]
      );
      if (invQuery.rows.length > 0) {
        existingInvoice = invQuery.rows[0];
        const itemsRes = await pool.query(
          `SELECT item_type, description, hsn_code, quantity, unit_price, total_amount 
           FROM invoice_items WHERE invoice_id::text = $1::text AND company_id::text = $2::text ORDER BY id ASC`,
          [String(existingInvoice.id), String(companyId)]
        );
        existingLineItems = itemsRes.rows;
      }
    } catch (e) {
      console.warn('[invoiceService] existing invoice fetch non-fatal warning:', e.message);
    }

    if (existingInvoice) {
      return {
        job: {
          id: job.id,
          title: job.title,
          description: job.description,
          status: job.status,
          started_at: job.started_at,
          completed_at: job.completed_at,
          customer_id: job.customer_id,
          customer_name: job.customer_name || 'Direct Customer',
          customer_email: job.customer_email || '',
          customer_phone: job.customer_phone || '',
          is_billable: job.is_billable,
        },
        existingInvoice,
        quotationReference,
        reviewWarnings: existingInvoice.status === "draft" ? reviewWarnings : [],
        prefilled: {
          labour_hours: Number(existingInvoice.labour_hours ?? laborHours),
          labour_rate: Number(existingInvoice.labour_rate ?? hourlyRate),
          materials_used: materialsUsed,
          line_items: existingLineItems,
          equipment_charges: parseFloat(existingInvoice.equipment_charges || 0),
          transport_charges: parseFloat(existingInvoice.transport_charges || 0),
          additional_charges: parseFloat(existingInvoice.additional_charges || 0),
          discount_amount: parseFloat(existingInvoice.discount_amount || 0),
          gst_rate: parseFloat(existingInvoice.gst_rate ?? 18.0),
          is_inter_state: Boolean(existingInvoice.is_inter_state),
          payment_terms: existingInvoice.payment_terms || 'Net 15 Days',
          customer_notes: existingInvoice.customer_notes || 'Thank you for your business!',
          internal_notes: existingInvoice.internal_notes || '',
          due_days: 15,
        },
      };
    }

    return {
      job: {
        id: job.id,
        title: job.title,
        description: job.description,
        status: job.status,
        started_at: job.started_at,
        completed_at: job.completed_at,
        customer_id: job.customer_id,
        customer_name: job.customer_name || 'Direct Customer',
        customer_email: job.customer_email || '',
        customer_phone: job.customer_phone || '',
        is_billable: job.is_billable,
      },
      quotationReference,
      reviewWarnings,
      prefilled: {
        labour_hours: laborHours,
        labour_rate: hourlyRate,
        materials_used: materialsUsed,
        equipment_charges: 0,
        transport_charges: 0,
        additional_charges: 0,
        discount_amount: 0,
        gst_rate: 18.0,
        is_inter_state: false,
        due_days: 15,
      },
    };
  }

  /**
   * Finalizes an invoice in an atomic transaction.
   * Generates Invoice #, PDF, inserts DB records, creates AR schedule & GST ledger.
   */
  static async finalizeInvoice({ companyId, jobId, productionOrderId, userId, invoiceData }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const idempotencyKey = invoiceData.idempotency_key;
      const requestFingerprint = crypto.createHash('sha256')
        .update(JSON.stringify({ companyId: String(companyId), jobId: jobId || null, productionOrderId: productionOrderId || null, invoiceData }))
        .digest('hex');
      if (!idempotencyKey) {
        const err = new Error('Invoice finalization requires an idempotency key');
        err.statusCode = 400;
        throw err;
      }
      const replay = await client.query(
        `SELECT * FROM invoices WHERE company_id::text = $1::text AND idempotency_key = $2 FOR UPDATE`,
        [String(companyId), String(idempotencyKey)]
      );
      if (replay.rows.length) {
        if (replay.rows[0].request_fingerprint !== requestFingerprint) {
          const conflict = new Error('This invoice request key was already used for different invoice details; review the existing invoice.');
          conflict.statusCode = 409; throw conflict;
        }
        await client.query('COMMIT');
        return { success: true, invoice: replay.rows[0], reason: 'idempotent_replay' };
      }

      // 1. Fetch job with lock (supporting jobId or invoiceId identifier)
      let jobRes;
      if (productionOrderId) {
        const order = await fetchProductionInvoiceSource(client, productionOrderId, companyId, true);
        jobRes = { rows: [{
          id: null, production_order_id: String(order.id), title: `${order.component_name} (${order.order_number})`,
          description: order.instructions || '', status: 'completed', customer_id: order.customer_id,
          customer_name: order.customer_name, customer_email: order.customer_email || '',
          customer_phone: order.customer_phone || '', accepted_quantity: Number(order.accepted_quantity),
          is_production_order: true,
        }] };
      } else {
        jobRes = await client.query(
        `SELECT j.*, 
                c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone
         FROM jobs j
         LEFT JOIN customers c ON j.customer_id::text = c.id::text AND c.company_id::text = j.company_id::text
         WHERE j.id::text = $1::text AND j.company_id::text = $2::text
         FOR UPDATE OF j`,
        [String(jobId), String(companyId)]
        );
      }

      if (!productionOrderId && jobRes.rows.length === 0) {
        // Check if jobId is actually an invoice ID
        const invCheck = await client.query(
          `SELECT id, job_id FROM invoices WHERE id::text = $1::text AND company_id::text = $2::text`,
          [String(jobId), String(companyId)]
        );
        if (invCheck.rows.length > 0 && invCheck.rows[0].job_id) {
          jobRes = await client.query(
            `SELECT j.*, 
                    c.name AS customer_name, c.email AS customer_email, c.phone AS customer_phone
             FROM jobs j
             LEFT JOIN customers c ON j.customer_id::text = c.id::text AND c.company_id::text = j.company_id::text
             WHERE j.id::text = $1::text AND j.company_id::text = $2::text
             FOR UPDATE OF j`,
            [String(invCheck.rows[0].job_id), String(companyId)]
          );
        } else if (invCheck.rows.length > 0 && !invCheck.rows[0].job_id) {
          const directInvRes = await client.query(
            `SELECT * FROM invoices WHERE id::text = $1::text AND company_id::text = $2::text FOR UPDATE`,
            [String(jobId), String(companyId)]
          );
          if (directInvRes.rows.length > 0) {
            const directInv = directInvRes.rows[0];
            jobRes = {
              rows: [{
                id: null,
                direct_invoice_id: directInv.id,
                title: `Direct Invoice (${directInv.invoice_number})`,
                customer_id: directInv.customer_id,
                customer_name: directInv.customer_name,
                customer_email: directInv.customer_email,
                customer_phone: directInv.customer_phone,
                is_direct_invoice: true,
              }]
            };
          }
        }
      }

      if (jobRes.rows.length === 0) {
        throw new Error(`Job ${jobId} not found`);
      }

      const job = jobRes.rows[0];
      const actualJobId = job.id || null;
      if (actualJobId && Number(job.open_material_reservations || 0) > 0) { const conflict = new Error('Settle or release all job material reservations before issuing an invoice.'); conflict.statusCode = 409; throw conflict; }
      if (!job.is_direct_invoice && !job.is_production_order && job.is_billable === false) { const conflict = new Error('This service job is marked non-billable.'); conflict.statusCode = 409; throw conflict; }
      if (!job.is_direct_invoice && !job.is_production_order && !['completed', 'billed_and_closed'].includes(String(job.status || '').toLowerCase())) {
        const conflict = new Error('Invoices can only be issued for completed jobs');
        conflict.statusCode = 409;
        throw conflict;
      }

      // 2. Check if invoice is already issued/paid/draft for this job — if so, update & increment edited_count
      const existingIssuedInv = productionOrderId
        ? await client.query(
          `SELECT i.id, i.invoice_number, i.edited_count, i.status, i.amount_paid, i.version_number, i.idempotency_key
             FROM production_order_invoice_links l JOIN invoices i ON i.id=l.invoice_id AND i.company_id::text=l.company_id
            WHERE l.company_id=$1 AND l.production_order_id=$2::uuid
            ORDER BY CASE WHEN i.status='draft' THEN 0 ELSE 1 END, i.created_at DESC LIMIT 1 FOR UPDATE OF i`,
          [String(companyId), String(productionOrderId)]
        )
        : await client.query(
          `SELECT id, invoice_number, edited_count, status, amount_paid, version_number, idempotency_key FROM invoices
           WHERE ((job_id IS NOT NULL AND job_id::text = $1::text) OR id::text = $2::text) AND company_id::text = $3::text
           ORDER BY CASE WHEN status = 'draft' THEN 0 ELSE 1 END, created_at DESC LIMIT 1 FOR UPDATE`,
          [actualJobId ? String(actualJobId) : '', String(jobId), String(companyId)]
        );

      if (productionOrderId && !existingIssuedInv.rows.length) {
        const conflict = new Error('Create or resume the production invoice draft before issuing it.');
        conflict.statusCode = 409; throw conflict;
      }

      if (existingIssuedInv.rows.length > 0) {
        const existingId = existingIssuedInv.rows[0].id;
        if (existingIssuedInv.rows[0].idempotency_key === idempotencyKey) {
          const issued = await client.query('SELECT * FROM invoices WHERE id = $1 AND company_id::text = $2::text', [existingId, String(companyId)]);
          if (!issued.rows[0] || issued.rows[0].request_fingerprint !== requestFingerprint) {
            const conflict = new Error('This invoice request key was already used for different invoice details.'); conflict.statusCode = 409; throw conflict;
          }
          await client.query('COMMIT');
          return { success: true, invoice: issued.rows[0], reason: 'idempotent_replay' };
        }
        if (existingIssuedInv.rows[0].status !== 'draft') {
          const conflict = new Error('This invoice has already been issued. Issued or paid invoices are immutable; create a revised version through invoice dispute review.');
          conflict.statusCode = 409;
          throw conflict;
        }

        // Compute Financial Totals for edit
        const labourHours = Number(invoiceData.labour_hours || 0);
        const labourRate = Number(invoiceData.labour_rate || 0);
        const lineItems = invoiceData.lineItems || [];
        const totals = calculateApiInvoice(invoiceData,lineItems,labourHours,labourRate);
        assertProductionInvoiceLineQuantities(totals.lineItems, job);
        const labourCost = totals.labourCost;
        const materialsCost = totals.materialsCost;
        const equipmentCharges = Number(invoiceData.equipment_charges || 0);
        const transportCharges = Number(invoiceData.transport_charges || 0);
        const additionalCharges = Number(invoiceData.additional_charges || 0);
        const discountAmount = Number(invoiceData.discount_amount || 0);
        const gstRateVal = totals.gstRate;
        const gstRate = gstRateVal / 100.0;
        let subtotal = totals.subtotal;
        let totalTax = totals.totalTax;

        let cgst = 0, sgst = 0, igst = 0;
        let totalAmount = totals.totalAmount;

        // Handle Owner Manual Invoice Adjustment
        const isManualAdjustment = Boolean(invoiceData.is_manual_adjustment);
        const manualTotal = parseFloat(invoiceData.manual_grand_total);
        if (isManualAdjustment && !isNaN(manualTotal) && manualTotal >= 0) {
          totalAmount = manualTotal;
          subtotal = gstRate === 0 ? totalAmount : parseFloat((totalAmount / (1 + gstRate)).toFixed(2));
          totalTax = parseFloat((totalAmount - subtotal).toFixed(2));
        }

        if (invoiceData.is_inter_state) {
          igst = totalTax;
        } else {
          cgst = isManualAdjustment ? parseFloat((totalTax / 2).toFixed(2)) : totals.cgst;
          sgst = isManualAdjustment ? parseFloat((totalTax - cgst).toFixed(2)) : totals.sgst;
        }

        // Update Invoice & Increment edited_count, transition draft -> issued
        const updatedInvRes = await client.query(
          `UPDATE invoices SET
            labour_hours = $1, labour_rate = $2, labour_cost = $3, materials_cost = $4,
            equipment_charges = $5, transport_charges = $6, additional_charges = $7,
            discount_amount = $8, subtotal = $9, is_inter_state = $10, gst_rate = $11,
            cgst = $12, sgst = $13, igst = $14, total_tax = $15, total_amount = $16,
            amount_due = GREATEST(0, $16 - amount_paid), customer_notes = $17, internal_notes = $18,
            edited_count = COALESCE(edited_count, 0) + 1, updated_at = NOW(),
            status = 'issued', due_date = CURRENT_DATE + $21::integer,
            customer_name = $22, customer_email = $23, customer_phone = $24,
            payment_terms = $25, pdf_url = $26, idempotency_key = $27, request_fingerprint = $28
           WHERE id::text = $19::text AND company_id::text = $20::text
           RETURNING *`,
          [
            labourHours, labourRate, labourCost, materialsCost,
            equipmentCharges, transportCharges, additionalCharges,
            discountAmount, subtotal, Boolean(invoiceData.is_inter_state),
            gstRateVal, cgst, sgst, igst, totalTax,
            totalAmount, invoiceData.customer_notes || 'Thank you for your business!',
            invoiceData.internal_notes || '', String(existingId), String(companyId),
            Number.parseInt(invoiceData.due_days || 15, 10),
            invoiceData.customer_name || job.customer_name || 'Customer',
            invoiceData.customer_email || job.customer_email || '',
            invoiceData.customer_phone || job.customer_phone || '',
            invoiceData.payment_terms || 'Due on receipt',
            `/api/invoices/${existingId}/pdf`, idempotencyKey, requestFingerprint
          ]
        );

        const updatedInvoice = updatedInvRes.rows[0];

        // Replace Line Items
        await client.query(`DELETE FROM invoice_items WHERE invoice_id = $1`, [existingId]);
        for (const item of totals.lineItems) {
          await client.query(
            `INSERT INTO invoice_items
             (invoice_id, company_id, item_type, description, hsn_code, quantity, unit_price, total_amount)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [existingId, companyId, item.item_type || 'service', item.description || 'Service Item', item.hsn_code || '998311', item.quantity, item.unit_price, item.total_amount]
          );
        }

        const dueDays = Number.parseInt(invoiceData.due_days || 15, 10);
        const dueDate = new Date();
        dueDate.setDate(dueDate.getDate() + dueDays);
        await client.query(
          `INSERT INTO ar_collection_schedules
           (company_id, invoice_id, customer_id, customer_name, customer_phone, customer_email,
            invoice_amount, amount_outstanding, due_date, current_stage, is_paused)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, 'pre_due_3d', FALSE)
           ON CONFLICT (company_id, invoice_id) DO UPDATE SET
             customer_id = EXCLUDED.customer_id, customer_name = EXCLUDED.customer_name,
             customer_phone = EXCLUDED.customer_phone, customer_email = EXCLUDED.customer_email,
             invoice_amount = EXCLUDED.invoice_amount, amount_outstanding = EXCLUDED.amount_outstanding,
             due_date = EXCLUDED.due_date, is_paused = FALSE, updated_at = NOW()`,
          [companyId, existingId, job.customer_id || null, updatedInvoice.customer_name,
            updatedInvoice.customer_phone, updatedInvoice.customer_email, totalAmount, dueDate]
        );

        const pdfBuffer = await pdfInvoiceService.generateInvoicePDF(updatedInvoice, totals.lineItems);
        if (!pdfBuffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Invoice PDF generation failed');

        // Create Activity Log entry for Edit (Issue 3 Requirement)
        await client.query(
          `INSERT INTO invoice_activity_logs
           (invoice_id, company_id, action_type, performed_by_type, performed_by_id, performed_by_name, created_at)
           VALUES ($1, $2, 'edited', 'owner', $3, 'Owner', NOW())`,
          [existingId, companyId, userId]
        );

        // Send Notification to Customer (Issue 4 Requirement)
        if (job.customer_id) {
          await client.query(
            `INSERT INTO notifications (user_id, company_id, type, title, message, priority, created_at)
             VALUES ($1, $2, 'invoice_updated', 'Invoice Updated 📄', $3, 'high', NOW())`,
            [job.customer_id, companyId, `Your invoice for job ${job.title} has been updated (Version 1.${updatedInvoice.edited_count}). Please review the latest version.`]
          ).catch(() => {});
        }

        await client.query('COMMIT');
        return { success: true, invoice: updatedInvoice, reason: 'invoice_updated', edited_count: updatedInvoice.edited_count };
      }

      // 3. Compute Financial Totals
      const lineItems = invoiceData.lineItems || [];
      const labourHours = Number(invoiceData.labour_hours || 0);
      const labourRate = Number(invoiceData.labour_rate || 0);
      const totals = calculateApiInvoice(invoiceData,lineItems,labourHours,labourRate);
      assertProductionInvoiceLineQuantities(totals.lineItems, job);
      const processedLineItems = totals.lineItems;
      const labourCost = totals.labourCost;
      const materialsCost = totals.materialsCost;
      const equipmentCharges = Number(invoiceData.equipment_charges || 0);
      const transportCharges = Number(invoiceData.transport_charges || 0);
      const additionalCharges = Number(invoiceData.additional_charges || 0);
      const discountAmount = Number(invoiceData.discount_amount || 0);

      let subtotal = totals.subtotal;

      const gstRateVal = totals.gstRate;
      const gstRate = gstRateVal / 100.0;
      let totalTax = totals.totalTax;

      let cgst = 0;
      let sgst = 0;
      let igst = 0;

      let totalAmount = totals.totalAmount;

      // 🚀 Handle Owner Manual Invoice Adjustment
      const isManualAdjustment = Boolean(invoiceData.is_manual_adjustment);
      const manualTotal = parseFloat(invoiceData.manual_grand_total);
      if (isManualAdjustment && !isNaN(manualTotal) && manualTotal >= 0) {
        totalAmount = manualTotal;
        subtotal = gstRate === 0 ? totalAmount : parseFloat((totalAmount / (1 + gstRate)).toFixed(2));
        totalTax = parseFloat((totalAmount - subtotal).toFixed(2));
      }

      if (invoiceData.is_inter_state) {
        igst = totalTax;
      } else {
        cgst = isManualAdjustment ? parseFloat((totalTax / 2).toFixed(2)) : totals.cgst;
        sgst = isManualAdjustment ? parseFloat((totalTax - cgst).toFixed(2)) : totals.sgst;
      }

      const dueDays = parseInt(invoiceData.due_days || 15, 10);
      const dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + dueDays);

      // Generate Invoice Number
      const invoiceNumber = await allocateInvoiceNumber(client, companyId);

      // 4. Insert Invoice Row
      const invRes = await client.query(
        `INSERT INTO invoices
         (company_id, job_id, customer_id, customer_name, customer_email, customer_phone,
          invoice_number, version_number, is_latest, status,
          labour_hours, labour_rate, labour_cost, materials_cost, equipment_charges,
          transport_charges, additional_charges, discount_amount, subtotal,
          is_inter_state, gst_rate, cgst, sgst, igst, total_tax,
          total_amount, amount_paid, amount_due, due_date, payment_terms,
          customer_notes, internal_notes, idempotency_key, request_fingerprint, created_at, updated_at)
         VALUES
         ($1, $2, $3, $4, $5, $6, $7, 1, TRUE, 'issued',
          $8, $9, $10, $11, $12, $13, $14, $15, $16,
          $17, $18, $19, $20, $21, $22,
          $23, 0.00, $23, $24, $25, $26, $27, $28, $29, NOW(), NOW())
         RETURNING *`,
        [
          companyId,
          actualJobId,
          job.customer_id || null,
          invoiceData.customer_name || job.customer_name || 'Customer',
          invoiceData.customer_email || job.customer_email || '',
          invoiceData.customer_phone || job.customer_phone || '',
          invoiceNumber,
          labourHours,
          labourRate,
          labourCost,
          materialsCost,
          equipmentCharges,
          transportCharges,
          additionalCharges,
          discountAmount,
          subtotal,
          Boolean(invoiceData.is_inter_state),
          gstRateVal,
          cgst,
          sgst,
          igst,
          totalTax,
          totalAmount,
          dueDate,
          invoiceData.payment_terms || 'Due on receipt',
          invoiceData.customer_notes || 'Thank you for your business!',
          invoiceData.internal_notes || '',
          idempotencyKey,
          requestFingerprint,
        ]
      );

      const invoice = invRes.rows[0];

      // 5. Insert Line Items
      if (processedLineItems.length > 0) {
        for (const item of processedLineItems) {
          await client.query(
            `INSERT INTO invoice_items
             (invoice_id, company_id, item_type, description, hsn_code, quantity, unit_price, total_amount)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [
              invoice.id,
              companyId,
              item.item_type || 'service',
              item.description || 'Service Line Item',
              item.hsn_code || '998311',
              item.quantity,
              item.unit_price,
              item.total_amount,
            ]
          );
        }
      } else {
        // Fallback default labour item
        await client.query(
          `INSERT INTO invoice_items
           (invoice_id, company_id, item_type, description, hsn_code, quantity, unit_price, total_amount)
           VALUES ($1, $2, 'labour', 'Labour Charges', '998311', $3, $4, $5)`,
          [invoice.id, companyId, labourHours, labourRate, labourCost]
        );
      }

      // 6. Generate PDF and save URL
      const pdfBuffer = await pdfInvoiceService.generateInvoicePDF(invoice, processedLineItems);
      if (!pdfBuffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Invoice PDF generation failed');
      // In production, save buffer to Cloudinary or S3. Fallback: Data URL or route URL
      const pdfUrl = `/api/invoices/${invoice.id}/pdf`;
      await client.query(`UPDATE invoices SET pdf_url = $1 WHERE id = $2`, [pdfUrl, invoice.id]);
      invoice.pdf_url = pdfUrl;

      // 7. Create Accounts Receivable Schedule Entry
      await client.query(
        `INSERT INTO ar_collection_schedules
         (company_id, invoice_id, customer_id, customer_name, customer_phone, customer_email,
          invoice_amount, amount_outstanding, due_date, current_stage, is_paused)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, 'pre_due_3d', FALSE)
         ON CONFLICT (company_id, invoice_id) DO UPDATE
         SET invoice_amount = EXCLUDED.invoice_amount, amount_outstanding = EXCLUDED.amount_outstanding`,
        [
          companyId,
          invoice.id,
          job.customer_id || null,
          invoice.customer_name,
          invoice.customer_phone,
          invoice.customer_email,
          totalAmount,
          dueDate,
        ]
      );

      // Record Manual Adjustment Audit Log if enabled
      if (isManualAdjustment) {
        const origVal = parseFloat(invoiceData.original_grand_total || totalAmount);
        const diffVal = parseFloat((totalAmount - origVal).toFixed(2));
        const reasonVal = invoiceData.adjustment_reason || 'Owner Manual Adjustment';
        await client.query(
          `INSERT INTO invoice_activity_logs (invoice_id, actor_id, actor_name, action, notes, created_at)
           VALUES ($1, $2, 'Owner/Admin', 'manual_adjustment', $3, NOW())`,
          [
            invoice.id,
            userId || null,
            `Original Amount: ₹${origVal} | New Amount: ₹${totalAmount} | Difference: ₹${diffVal} | Reason: ${reasonVal}`
          ]
        ).catch(() => {});
      }

      await client.query('COMMIT');

      // Non-blocking audit log
      auditService.log({
        companyId,
        actorType: 'user',
        actorId: userId,
        actionType: isManualAdjustment ? 'invoice_manual_adjustment' : 'invoice_finalized',
        entityType: 'invoice',
        entityId: invoice.id,
        newValue: {
          invoice_number: invoiceNumber,
          total_amount: totalAmount,
          is_manual_adjustment: isManualAdjustment,
          reason: invoiceData.adjustment_reason || null
        },
      }).catch(() => {});

      return { success: true, invoice };

    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`invoiceService.finalizeInvoice error:`, err.message);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Reissues an invoice in response to a customer dispute (publishes Version N+1).
   */
  static async reissueInvoice({ companyId, parentInvoiceId, disputeId, userId, updateData }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const idempotencyKey = updateData?.idempotency_key;
      const requestFingerprint = crypto.createHash('sha256').update(JSON.stringify({ companyId: String(companyId), parentInvoiceId: String(parentInvoiceId), disputeId: disputeId || null, updateData })).digest('hex');
      if (!idempotencyKey) {
        const err = new Error('Invoice reissue requires an idempotency key');
        err.statusCode = 400;
        throw err;
      }
      const replay = await client.query(
        'SELECT * FROM invoices WHERE company_id::text = $1::text AND idempotency_key = $2 FOR UPDATE',
        [String(companyId), String(idempotencyKey)]
      );
      if (replay.rows.length) {
        if (replay.rows[0].request_fingerprint !== requestFingerprint) {
          const conflict = new Error('This reissue request key was already used for different invoice details.'); conflict.statusCode = 409; throw conflict;
        }
        await client.query('COMMIT');
        return { success: true, invoice: replay.rows[0], reason: 'idempotent_replay' };
      }

      // Fetch parent invoice
      const parentRes = await client.query(
        `SELECT * FROM invoices WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [parentInvoiceId, companyId]
      );

      if (parentRes.rows.length === 0) {
        throw new Error(`Parent invoice ${parentInvoiceId} not found`);
      }

      const parent = parentRes.rows[0];
      if (Number(parent.amount_paid || 0) > 0) {
        const conflict = new Error('This invoice has recorded payments and cannot be revised automatically. Reconcile its payment history before reissuing.');
        conflict.statusCode = 409;
        throw conflict;
      }
      if (parent.is_latest === false || ['draft','cancelled','paid'].includes(String(parent.status || '').toLowerCase())) {
        const conflict = new Error('Only the latest issued, unpaid invoice can be reissued.'); conflict.statusCode = 409; throw conflict;
      }
      if (disputeId) {
        const dispute = await client.query("SELECT id FROM invoice_disputes WHERE id::text=$1 AND invoice_id::text=$2 AND company_id::text=$3 AND status IN ('open','under_review') FOR UPDATE", [String(disputeId), String(parent.id), String(companyId)]);
        if (!dispute.rows.length) { const conflict = new Error('Dispute does not belong to this invoice or is no longer open.'); conflict.statusCode = 409; throw conflict; }
      }
      const newVersionNumber = Number(parent.version_number || 1) + 1;

      let lineItems = Array.isArray(updateData.lineItems) ? updateData.lineItems : [];
      if (!lineItems.length) {
        const existingItems = await client.query(
          'SELECT item_type, description, hsn_code, quantity, unit_price, total_amount FROM invoice_items WHERE invoice_id = $1 AND company_id::text = $2::text ORDER BY id',
          [parent.id, String(companyId)]
        );
        lineItems = existingItems.rows;
      }
      const totals = calculateInvoice({
        lineItems,
        labourHours: updateData.labour_hours ?? parent.labour_hours ?? 0,
        labourRate: updateData.labour_rate ?? parent.labour_rate ?? 0,
        equipmentCharges: updateData.equipment_charges ?? parent.equipment_charges ?? 0,
        transportCharges: updateData.transport_charges ?? parent.transport_charges ?? 0,
        additionalCharges: updateData.additional_charges ?? parent.additional_charges ?? 0,
        discountAmount: updateData.discount_amount ?? parent.discount_amount ?? 0,
        gstRate: updateData.gst_rate ?? parent.gst_rate ?? 18,
        isInterState: updateData.is_inter_state ?? parent.is_inter_state,
      });

      // Mark parent as is_latest = FALSE
      await client.query(`UPDATE invoices SET is_latest = FALSE WHERE id = $1 AND company_id::text = $2::text`, [parentInvoiceId, String(companyId)]);

      // Calculate totals for new version
      const labourHours = Number(updateData.labour_hours ?? parent.labour_hours ?? 0);
      const labourRate = Number(updateData.labour_rate ?? parent.labour_rate ?? 0);
      const labourCost = totals.labourCost;
      const materialsCost = totals.materialsCost;
      const equipmentCharges = Number(updateData.equipment_charges ?? parent.equipment_charges ?? 0);
      const transportCharges = Number(updateData.transport_charges ?? parent.transport_charges ?? 0);
      const additionalCharges = Number(updateData.additional_charges ?? parent.additional_charges ?? 0);
      const discountAmount = Number(updateData.discount_amount ?? parent.discount_amount ?? 0);
      const subtotal = totals.subtotal;
      const gstRate = totals.gstRate;
      const totalTax = totals.totalTax;
      const { cgst, sgst, igst } = totals;
      const isInterState = Boolean(updateData.is_inter_state ?? parent.is_inter_state);
      const totalAmount = totals.totalAmount;

      // Insert New Invoice Version
      const newInvRes = await client.query(
        `INSERT INTO invoices
         (company_id, job_id, customer_id, customer_name, customer_email, customer_phone,
          invoice_number, version_number, parent_invoice_id, is_latest, status,
          labour_hours, labour_rate, labour_cost, materials_cost, equipment_charges,
          transport_charges, additional_charges, discount_amount, subtotal,
          is_inter_state, gst_rate, cgst, sgst, igst, total_tax,
          total_amount, amount_paid, amount_due, due_date, payment_terms,
          customer_notes, internal_notes, idempotency_key, request_fingerprint, created_at, updated_at)
         VALUES
         ($1, $2, $3, $4, $5, $6,
          $7, $8, $9, TRUE, 'issued',
          $10, $11, $12, $13, $14,
          $15, $16, $17, $18,
          $19, $20, $21, $22, $23, $24,
          $25, $26, $25, $27, $28,
          $29, $30, $31, $32, NOW(), NOW())
         RETURNING *`,
        [
          companyId,
          parent.job_id,
          parent.customer_id,
          parent.customer_name,
          parent.customer_email,
          parent.customer_phone,
          parent.invoice_number,
          newVersionNumber,
          parent.id,
          labourHours,
          labourRate,
          labourCost,
          materialsCost,
          equipmentCharges,
          transportCharges,
          additionalCharges,
          discountAmount,
          subtotal,
          isInterState,
          gstRate,
          cgst,
          sgst,
          igst,
          totalTax,
          totalAmount,
          parent.amount_paid,
          parent.due_date,
          parent.payment_terms,
          updateData.customer_notes || parent.customer_notes,
          `Reissued v${newVersionNumber} following dispute resolution`,
          idempotencyKey, requestFingerprint,
        ]
      );

      const newInvoice = newInvRes.rows[0];

      // Insert updated line items
      for (const item of totals.lineItems) {
        await client.query(
          `INSERT INTO invoice_items
           (invoice_id, company_id, item_type, description, hsn_code, quantity, unit_price, total_amount)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [
            newInvoice.id,
            companyId,
            item.item_type || 'service',
            item.description || 'Service Line Item',
            item.hsn_code || '998311',
            item.quantity,
            item.unit_price,
            item.total_amount,
          ]
        );
      }

      // Resolve the selected issue, or the latest open issue for this invoice.
      const disputeToResolve = disputeId || (await client.query(
        `SELECT id FROM invoice_disputes WHERE invoice_id = $1 AND company_id::text = $2::text
         AND status IN ('open', 'under_review') ORDER BY created_at DESC LIMIT 1`,
        [parent.id, String(companyId)]
      )).rows[0]?.id;
      if (disputeToResolve) {
        await client.query(
          `UPDATE invoice_disputes 
           SET status = 'resolved', resolved_in_version = $1, updated_at = NOW() 
           WHERE id = $2 AND company_id = $3 AND invoice_id = $4`,
          [newVersionNumber, disputeToResolve, companyId, parent.id]
        );
      }

      // Move or create the AR schedule for the revised outstanding invoice.
      await client.query(
        `UPDATE ar_collection_schedules
         SET invoice_id = $1, invoice_amount = $2, amount_outstanding = $2, is_paused = FALSE, updated_at = NOW()
         WHERE company_id::text = $3::text AND invoice_id::text = $4::text`,
        [newInvoice.id, totalAmount, String(companyId), String(parentInvoiceId)]
      );
      await client.query(
        `INSERT INTO ar_collection_schedules
         (company_id, invoice_id, customer_id, customer_name, customer_phone, customer_email,
          invoice_amount, amount_outstanding, due_date, current_stage, is_paused)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, 'pre_due_3d', FALSE)
         ON CONFLICT (company_id, invoice_id) DO UPDATE SET
           invoice_amount = EXCLUDED.invoice_amount, amount_outstanding = EXCLUDED.amount_outstanding,
           due_date = EXCLUDED.due_date, is_paused = FALSE, updated_at = NOW()`,
        [companyId, newInvoice.id, parent.customer_id || null, parent.customer_name || 'Customer',
          parent.customer_phone || '', parent.customer_email || '', totalAmount, parent.due_date]
      );
      const pdfUrl = `/api/invoices/${newInvoice.id}/pdf`;
      await client.query('UPDATE invoices SET pdf_url = $1 WHERE id = $2 AND company_id::text = $3::text', [pdfUrl, newInvoice.id, String(companyId)]);
      newInvoice.pdf_url = pdfUrl;
      const pdf = await pdfInvoiceService.generateInvoicePDF(newInvoice, totals.lineItems);
      if (!pdf.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Invoice PDF generation failed');

      await client.query('COMMIT');

      return { success: true, invoice: newInvoice };

    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error(`invoiceService.reissueInvoice error:`, err.message);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Tracks customer view and download activity with timestamps.
   */
  static async logActivity({ invoiceId, companyId, actionType, performedByType, performedById, performedByName, ipAddress, userAgent }) {
    try {
      // Safety net: resolve company_id from invoice if caller didn't provide it (e.g. customer portal)
      let resolvedCompanyId = companyId;
      if (!resolvedCompanyId) {
        const invRow = await pool.query(`SELECT company_id FROM invoices WHERE id = $1`, [invoiceId]);
        if (invRow.rows.length > 0) resolvedCompanyId = invRow.rows[0].company_id;
      }
      if (!resolvedCompanyId) {
        console.warn(`invoiceService.logActivity: skipping — could not resolve company_id for invoice ${invoiceId}`);
        return;
      }

      await pool.query(
        `INSERT INTO invoice_activity_logs
         (invoice_id, company_id, action_type, performed_by_type, performed_by_id, performed_by_name, ip_address, user_agent, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())`,
        [invoiceId, resolvedCompanyId, actionType, performedByType, performedById || null, performedByName || 'Customer', ipAddress || '', userAgent || '']
      );

      if (actionType === 'viewed') {
        await pool.query(
          `UPDATE invoices SET viewed_at = NOW(), status = CASE WHEN status = 'issued' THEN 'viewed' ELSE status END WHERE id = $1`,
          [invoiceId]
        );
      } else if (actionType === 'downloaded') {
        await pool.query(
          `UPDATE invoices SET downloaded_at = NOW() WHERE id = $1`,
          [invoiceId]
        );
      }
    } catch (err) {
      console.error('invoiceService.logActivity error:', err.message);
    }
  }

  /**
   * Records a payment against an invoice and updates AR/Job status.
   */
  static async recordPayment({ invoiceId, companyId, paymentMethod, transactionReference, amount, notes, recordedBy, idempotencyKey }) {
    const methods = new Set(['cash', 'upi', 'card', 'bank_transfer', 'cheque']);
    const paymentAmount = Number(amount);
    if (!Number.isFinite(paymentAmount) || paymentAmount <= 0) {
      const error = new Error('Payment amount must be a finite amount greater than zero.');
      error.statusCode = 400;
      throw error;
    }
    if (!methods.has(String(paymentMethod || '').toLowerCase())) {
      const error = new Error('Select a supported payment method.');
      error.statusCode = 400;
      throw error;
    }
    let roundedPayment;
    try {
      roundedPayment = roundMoney(paymentAmount);
    } catch {
      const error = new Error('Payment amount must be a valid decimal amount.');
      error.statusCode = 400;
      throw error;
    }
    if (roundedPayment <= 0) {
      const error = new Error('Payment amount must be at least ₹0.01.');
      error.statusCode = 400;
      throw error;
    }

    const normalizedMethod = String(paymentMethod).trim().toLowerCase();
    const normalizedReference = String(transactionReference || '').trim();
    const normalizedNotes = String(notes || '').trim();
    let requestFingerprint = null;
    if (idempotencyKey !== undefined && idempotencyKey !== null) {
      if (typeof idempotencyKey !== 'string' || idempotencyKey.trim() !== idempotencyKey ||
          idempotencyKey.length < 8 || idempotencyKey.length > 128 || /[\u0000-\u001f\u007f]/.test(idempotencyKey)) {
        const error = new Error('A valid payment idempotency key is required.');
        error.statusCode = 400;
        throw error;
      }
      requestFingerprint = crypto.createHash('sha256').update(JSON.stringify({
        companyId: String(companyId),
        invoiceId: String(invoiceId),
        amount: roundedPayment.toFixed(2),
        paymentMethod: normalizedMethod,
        transactionReference: normalizedReference,
        notes: normalizedNotes,
      })).digest('hex');
    }

    const schemaRequiredError = () => {
      const error = new Error('Payment retry protection is not available yet. Please contact support before retrying this payment.');
      error.statusCode = 503;
      error.code = 'PAYMENT_IDEMPOTENCY_SCHEMA_REQUIRED';
      return error;
    };
    const idempotencySchemaError = (err) => Boolean(idempotencyKey) && ['42703', '42P01'].includes(err?.code);
    const replayResult = (row) => ({
      success: true,
      status: row.result_status,
      amountPaid: Number(row.result_amount_paid),
      amountDue: Number(row.result_amount_due),
    });
    const conflictError = () => {
      const error = new Error('This payment retry key was already used for different payment details.');
      error.statusCode = 409;
      return error;
    };

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (idempotencyKey) {
        let prior;
        try {
          prior = await client.query(
            `SELECT invoice_id, request_fingerprint, result_status, result_amount_paid, result_amount_due
             FROM invoice_payments WHERE company_id = $1 AND idempotency_key = $2 LIMIT 1`,
            [companyId, idempotencyKey]
          );
        } catch (err) {
          if (idempotencySchemaError(err)) throw schemaRequiredError();
          throw err;
        }
        if (prior.rows.length) {
          if (prior.rows[0].request_fingerprint !== requestFingerprint) throw conflictError();
          const original = replayResult(prior.rows[0]);
          if (!original.status || !Number.isFinite(original.amountPaid) || !Number.isFinite(original.amountDue)) {
            throw schemaRequiredError();
          }
          await client.query('COMMIT');
          return original;
        }
      }

      const invRes = await client.query(
        `SELECT * FROM invoices WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [invoiceId, companyId]
      );

      if (invRes.rows.length === 0) {
        const error = new Error('Invoice not found for this company.');
        error.statusCode = 404;
        throw error;
      }

      if (idempotencyKey) {
        let afterLock;
        try {
          // A same-invoice duplicate may have waited on FOR UPDATE while the
          // first request committed. Recheck before balance validation so a
          // full-payment winner is replayed instead of appearing overpaid.
          afterLock = await client.query(
            'SELECT invoice_id, request_fingerprint, result_status, result_amount_paid, result_amount_due ' +
              'FROM invoice_payments WHERE company_id = $1 AND idempotency_key = $2 LIMIT 1',
            [companyId, idempotencyKey]
          );
        } catch (err) {
          if (idempotencySchemaError(err)) throw schemaRequiredError();
          throw err;
        }
        if (afterLock.rows.length) {
          if (afterLock.rows[0].request_fingerprint !== requestFingerprint) throw conflictError();
          const original = replayResult(afterLock.rows[0]);
          if (!original.status || !Number.isFinite(original.amountPaid) || !Number.isFinite(original.amountDue)) {
            throw schemaRequiredError();
          }
          await client.query('COMMIT');
          return original;
        }
      }

      const invoice = invRes.rows[0];
      if (!['issued','sent','viewed','partially_paid','overdue'].includes(String(invoice.status||'').toLowerCase())) {
        const error=new Error('Only issued, collectible invoices can accept a new payment.');
        error.statusCode=409;throw error;
      }
      const currentAmountPaid = roundMoney(invoice.amount_paid || 0);
      const totalAmount = roundMoney(invoice.total_amount);
      const currentAmountDue = roundMoney(Math.max(0, totalAmount - currentAmountPaid));
      if (currentAmountDue <= 0) {
        const error = new Error('This invoice has no outstanding balance.');
        error.statusCode = 409;
        throw error;
      }
      if (roundedPayment > currentAmountDue) {
        const error = new Error('Payment amount cannot exceed the outstanding balance.');
        error.statusCode = 409;
        throw error;
      }
      const newAmountPaid = roundMoney(currentAmountPaid + roundedPayment);
      const newAmountDue = roundMoney(Math.max(0, totalAmount - newAmountPaid));
      const newStatus = newAmountDue === 0 ? 'paid' : 'partially_paid';

      // Insert payment record
      if (idempotencyKey) await client.query('SAVEPOINT payment_idempotency_insert');
      try {
        if (idempotencyKey) {
          await client.query(
            `INSERT INTO invoice_payments
             (invoice_id, company_id, payment_method, transaction_reference, amount, notes, recorded_by, payment_date,
              idempotency_key, request_fingerprint, result_status, result_amount_paid, result_amount_due)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW(), $8, $9, $10, $11, $12)`,
            [invoiceId, companyId, normalizedMethod, normalizedReference, roundedPayment, normalizedNotes,
              recordedBy || null, idempotencyKey, requestFingerprint, newStatus, newAmountPaid, newAmountDue]
          );
        } else {
          // Preserve keyless compatibility for old clients during the rollout.
          await client.query(
            `INSERT INTO invoice_payments
             (invoice_id, company_id, payment_method, transaction_reference, amount, notes, recorded_by, payment_date)
             VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())`,
            [invoiceId, companyId, normalizedMethod, normalizedReference, roundedPayment, normalizedNotes, recordedBy || null]
          );
        }
      } catch (insertError) {
        if (idempotencySchemaError(insertError)) throw schemaRequiredError();
        if (!idempotencyKey || insertError?.code !== '23505') throw insertError;

        // The partial unique index is the concurrency arbiter. A duplicate
        // insert waits for the winning transaction, then replays its result.
        await client.query('ROLLBACK TO SAVEPOINT payment_idempotency_insert');
        const concurrent = await client.query(
          `SELECT invoice_id, request_fingerprint, result_status, result_amount_paid, result_amount_due
           FROM invoice_payments WHERE company_id = $1 AND idempotency_key = $2 LIMIT 1`,
          [companyId, idempotencyKey]
        );
        if (!concurrent.rows.length) throw insertError;
        if (concurrent.rows[0].request_fingerprint !== requestFingerprint) throw conflictError();
        const original = replayResult(concurrent.rows[0]);
        if (!original.status || !Number.isFinite(original.amountPaid) || !Number.isFinite(original.amountDue)) {
          throw schemaRequiredError();
        }
        await client.query('COMMIT');
        return original;
      }

      // Update invoice status
      const updatedInvoice = await client.query(
        `UPDATE invoices
         SET amount_paid = $1, amount_due = $2, status = $3, updated_at = NOW()
         WHERE id = $4 AND company_id = $5 RETURNING id`,
        [newAmountPaid, newAmountDue, newStatus, invoiceId, companyId]
      );
      if (!updatedInvoice.rows.length) throw new Error('Invoice payment totals were not updated.');

      // Settle or update AR collection schedule in the same transaction
      if (newStatus === 'paid') {
        await client.query(
          `UPDATE ar_collection_schedules
           SET amount_outstanding = 0, current_stage = 'settled', is_paused = TRUE, updated_at = NOW()
           WHERE invoice_id = $1 AND company_id = $2`,
          [invoiceId, companyId]
        );

        // Update Job to billed_and_closed if tied to a job
        if (invoice.job_id) {
          await client.query(
            `UPDATE jobs SET status = 'billed_and_closed' WHERE id = $1 AND company_id::text = $2::text`,
            [invoice.job_id, companyId]
          );
        }
      } else {
        await client.query(
          `UPDATE ar_collection_schedules
           SET amount_outstanding = $1, updated_at = NOW()
           WHERE invoice_id = $2 AND company_id = $3`,
          [newAmountDue, invoiceId, companyId]
        );
      }

      await client.query('COMMIT');

      return { success: true, status: newStatus, amountPaid: newAmountPaid, amountDue: newAmountDue };

    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('invoiceService.recordPayment failed:', err?.code || 'PAYMENT_RECORDING_ERROR');
      if (err.statusCode) throw err;
      if (idempotencySchemaError(err)) throw schemaRequiredError();
      const safeError = new Error('Could not record payment.');
      safeError.statusCode = 500;
      throw safeError;
    } finally {
      client.release();
    }
  }

  /**
   * Submits a customer dispute/issue report.
   */
  static async submitDispute({ invoiceId, companyId, customerId, issueCategory, description }) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // Always look up company_id and customer_id from the invoice itself.
      // The customer portal doesn't pass them, so we resolve them server-side.
      const invRow = await client.query(
        `SELECT company_id, customer_id FROM invoices WHERE id = $1`,
        [invoiceId]
      );
      if (invRow.rows.length === 0) throw new Error('Invoice not found');
      const resolvedCompanyId   = companyId   || invRow.rows[0].company_id;
      const resolvedCustomerId  = customerId  || invRow.rows[0].customer_id;

      const disputeRes = await client.query(
        `INSERT INTO invoice_disputes
         (invoice_id, company_id, customer_id, issue_category, description, status, created_at)
         VALUES ($1, $2, $3, $4, $5, 'open', NOW())
         RETURNING *`,
        [invoiceId, resolvedCompanyId, resolvedCustomerId, issueCategory, description]
      );

      // Update invoice status to disputed
      await client.query(
        `UPDATE invoices SET status = 'disputed', updated_at = NOW() WHERE id = $1`,
        [invoiceId]
      );

      // Pause AR reminder schedule (best-effort)
      await client.query(
        `UPDATE ar_collection_schedules SET is_paused = TRUE, updated_at = NOW() WHERE invoice_id = $1`,
        [invoiceId]
      ).catch(() => {});

      await client.query('COMMIT');

      return { success: true, dispute: disputeRes.rows[0] };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      console.error('invoiceService.submitDispute error:', err.message);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Issues a Direct / Walk-in Invoice for over-the-counter or ad-hoc sales.
   * Completely decoupled from jobs.
   * Handles customer creation/lookup, line items, inventory deduction, GST + discount,
   * atomic invoice number generation, immediate counter payment or AR scheduling,
   * and PDF generation.
   */
  static async createDirectInvoice({ companyId, userId, invoiceData }) {
    const client = await pool.connect();
    let idempotencyKey = null;
    try {
      await client.query('BEGIN');
      idempotencyKey = invoiceData.idempotency_key || null;
      if (!idempotencyKey) {
        const err = new Error('Direct invoice creation requires an idempotency key');
        err.statusCode = 400;
        throw err;
      }
      idempotencyKey = String(idempotencyKey);
      if (idempotencyKey.length < 8 || idempotencyKey.length > 128) {
        const err = new Error('Idempotency key must contain between 8 and 128 characters');
        err.statusCode = 400;
        throw err;
      }
      const requestFingerprint = directInvoiceFingerprint(companyId, invoiceData);

      if (idempotencyKey) {
        const previous = await client.query(
          `SELECT * FROM invoices WHERE company_id::text = $1::text AND idempotency_key = $2 FOR UPDATE`,
          [String(companyId), String(idempotencyKey)]
        );
        if (previous.rows.length) {
          const prev = previous.rows[0];
          if (!prev.request_fingerprint) {
            throw directInvoiceConflict('This legacy idempotency key has no stored request fingerprint and requires manual reconciliation before it can be replayed.');
          }
          if (prev.request_fingerprint !== requestFingerprint) throw directInvoiceConflict();
          const items = await client.query('SELECT * FROM invoice_items WHERE invoice_id = $1 AND company_id = $2 ORDER BY id', [prev.id, companyId]);

          await client.query('COMMIT');
          return { success: true, invoice: prev, lineItems: items.rows, payment: null, pdfUrl: prev.pdf_url, idempotentReplay: true };
        }
      }

      // 1. Customer resolution (existing or walk-in inline)
      let customerId = invoiceData.customer_id || null;
      let customerName = (invoiceData.customer_name || 'Walk-in Customer').trim();
      let customerPhone = (invoiceData.customer_phone || '').trim();
      let customerEmail = (invoiceData.customer_email || '').trim();
      let customerAddress = (invoiceData.customer_address || '').trim();
      let customerGstin = (invoiceData.customer_gstin || '').trim();

      if (customerId) {
        const customerResult = await client.query(
          `SELECT id, name, email, phone FROM customers WHERE id = $1 AND company_id = $2`,
          [customerId, companyId]
        );
        if (!customerResult.rows.length) throw new Error('Customer not found for this company');
        customerName = customerResult.rows[0].name || customerName;
        customerEmail = customerResult.rows[0].email || customerEmail;
        customerPhone = customerResult.rows[0].phone || customerPhone;
      } else if (customerName && customerEmail) {
        // Try to match or auto-link customer by email for this company
        const existingCustomer = await client.query(
          `SELECT id FROM customers WHERE LOWER(email) = LOWER($1) AND company_id = $2 AND is_deleted = FALSE LIMIT 1`,
          [customerEmail, companyId]
        );
        if (existingCustomer.rows.length > 0) {
          customerId = existingCustomer.rows[0].id;
        } else if (invoiceData.auto_create_customer) {
          const newCustomer = await client.query(
            `INSERT INTO customers (name, email, phone, company_id) VALUES ($1, $2, $3, $4) RETURNING id`,
            [customerName, customerEmail, customerPhone, companyId]
          );
          customerId = newCustomer.rows[0].id;
        }
      }

      // 2. Line Items Breakdown & Cost Calculation
      const rawLineItems = Array.isArray(invoiceData.lineItems) ? invoiceData.lineItems : [];
      if (rawLineItems.length === 0) {
        throw new Error('At least one line item is required to generate an invoice');
      }

      const totals = calculateApiInvoice(invoiceData,rawLineItems);
      const materialsCost = totals.materialsCost;
      const labourCost = totals.labourCost;
      const processedLineItems = totals.lineItems.map((item) => {
        const itemType = ['service', 'labour', 'labor', 'material', 'equipment', 'transport', 'extra'].includes(String(item.item_type).toLowerCase())
          ? String(item.item_type).toLowerCase() : 'service';
        return {
          item_type: itemType,
          description: String(item.description || 'Item Description').trim(),
          hsn_code: (item.hsn_code || (itemType === 'material' ? '847990' : '998311')).trim(),
          quantity: item.quantity,
          unit_price: item.unit_price,
          total_amount: item.total_amount,
          inventory_item_id: item.inventory_item_id || null,
        };
      });

      // Validate physical stock precision before creating invoice or ledger records.
      const stockLines=processedLineItems.filter(item=>item.inventory_item_id);
      if(stockLines.length){
        const {quantityScale,requireQuantityScale,decimal}=require('./jobMaterialService');
        const scale=Math.min(2,await quantityScale(client));
        for(const item of stockLines)requireQuantityScale(decimal(item.quantity,3),scale);
      }
      // Additional charges & discounts
      const equipmentCharges = parseFloat(invoiceData.equipment_charges || 0);
      const transportCharges = parseFloat(invoiceData.transport_charges || 0);
      const additionalCharges = parseFloat(invoiceData.additional_charges || 0);
      const discountAmount = Math.max(0, parseFloat(invoiceData.discount_amount || 0));

      const subtotal = totals.subtotal;

      // 3. GST Calculation
      const isInterState = Boolean(invoiceData.is_inter_state);
      const gstRateVal = totals.gstRate;
      const totalTax = totals.totalTax;

      let cgst = 0;
      let sgst = 0;
      let igst = 0;

      if (isInterState) {
        igst = totalTax;
      } else {
        cgst = totals.cgst;
        sgst = totals.sgst;
      }

      const totalAmount = totals.totalAmount;

      // 4. Due Date
      const dueDays = parseInt(invoiceData.due_days || 0, 10);
      const dueDate = new Date();
      dueDate.setDate(dueDate.getDate() + dueDays);

      // 5. Atomic Sequential Invoice Number Generation
      const invoiceNumber = await allocateInvoiceNumber(client, companyId);

      // 6. Payment Status Handling
      const isPaidNow = invoiceData.payment_status === 'paid';
      const paymentMethod = invoiceData.payment_method || (isPaidNow ? 'cash' : null);
      const amountPaid = isPaidNow ? totalAmount : 0;
      const amountDue = isPaidNow ? 0 : totalAmount;
      const status = isPaidNow ? 'paid' : 'issued';

      // 7. Insert Invoice Row
      const insertInvRes = await client.query(
        `INSERT INTO invoices
         (company_id, job_id, customer_id, customer_name, customer_email, customer_phone,
          customer_address, customer_gstin, invoice_type, invoice_number, version_number,
          is_latest, status, payment_method, labour_hours, labour_rate, labour_cost,
          materials_cost, equipment_charges, transport_charges, additional_charges,
         discount_amount, subtotal, is_inter_state, gst_rate, cgst, sgst, igst,
          total_tax, total_amount, amount_paid, amount_due, due_date, payment_terms,
          customer_notes, internal_notes, idempotency_key, request_fingerprint, created_at, updated_at)
         VALUES
         ($1, NULL, $2, $3, $4, $5,
          $6, $7, $8, $9, 1,
          TRUE, $10, $11, 0, 0, $12,
          $13, $14, $15, $16,
          $17, $18, $19, $20, $21, $22, $23,
          $24, $25, $26, $27, $28, $29,
          $30, $31, $32, $33, NOW(), NOW())
         RETURNING *`,
        [
          companyId, customerId, customerName, customerEmail, customerPhone,
          customerAddress, customerGstin, invoiceData.invoice_type || 'walk_in', invoiceNumber,
          status, paymentMethod, labourCost,
          materialsCost, equipmentCharges, transportCharges, additionalCharges,
          discountAmount, subtotal, isInterState, gstRateVal, cgst, sgst, igst,
          totalTax, totalAmount, amountPaid, amountDue, dueDate, invoiceData.payment_terms || (isPaidNow ? 'Immediate Payment' : 'Due on receipt'),
          invoiceData.customer_notes || 'Thank you for your business!', invoiceData.internal_notes || '', idempotencyKey, requestFingerprint
        ]
      );

      const invoice = insertInvRes.rows[0];

      // 8. Insert Line Items & Auto-Deduct Inventory
      for (const item of processedLineItems) {
        await client.query(
          `INSERT INTO invoice_items
           (invoice_id, company_id, item_type, description, hsn_code, quantity, unit_price, total_amount)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [invoice.id, companyId, item.item_type, item.description, item.hsn_code, item.quantity, item.unit_price, item.total_amount]
        );

        // Deduct from inventory if linked
        if (item.inventory_item_id) {
          const stockUpdate = await client.query(
            `UPDATE inventory_items 
             SET quantity = quantity - $1::numeric, updated_at = NOW()
             WHERE id = $2 AND company_id::text = $3::text AND quantity >= $1 AND quantity - reserved_quantity >= $1 AND NOT COALESCE(is_deleted,FALSE) RETURNING id,unit`,
            [item.quantity, item.inventory_item_id, String(companyId)]
          );
          if (!stockUpdate.rows.length) { const conflict=new Error(`Insufficient available inventory for ${item.description}`); conflict.statusCode=409; throw conflict; }
          await client.query("INSERT INTO inventory_stock_transactions(company_id,inventory_item_id,transaction_type,source_type,source_reference,quantity,unit,performed_by) VALUES($1,$2,'issue','material_issue',$3,$4::numeric,$5,$6)",[String(companyId),item.inventory_item_id,'COUNTER-INVOICE:'+invoice.id,item.quantity,stockUpdate.rows[0].unit,userId||null]);
        }
      }

      // 9. Payment Record (if paid at counter) or AR Schedule (if unpaid)
      let paymentRecord = null;
      if (isPaidNow) {
        const payRes = await client.query(
          `INSERT INTO invoice_payments
           (invoice_id, company_id, payment_method, transaction_reference, amount, notes, recorded_by, payment_date)
           VALUES ($1, $2, $3, $4, $5, $6, $7, NOW())
           RETURNING *`,
          [
            invoice.id, companyId, paymentMethod,
            invoiceData.transaction_reference || 'COUNTER_SALE',
            totalAmount, invoiceData.payment_notes || 'Immediate counter payment',
            userId || null
          ]
        );
        paymentRecord = payRes.rows[0];
      } else {
        // Insert into AR schedule for unpaid walk-in
        await client.query(
          `INSERT INTO ar_collection_schedules
           (company_id, invoice_id, customer_id, customer_name, customer_phone, customer_email,
            invoice_amount, amount_outstanding, due_date, current_stage, is_paused)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $7, $8, 'pre_due_3d', FALSE)
           ON CONFLICT (company_id, invoice_id) DO UPDATE
           SET invoice_amount = EXCLUDED.invoice_amount, amount_outstanding = EXCLUDED.amount_outstanding`,
          [
            companyId, invoice.id, customerId, customerName,
            customerPhone, customerEmail, totalAmount, dueDate
          ]
        );
      }

      // 10. Generate PDF link
      const pdfUrl = `/api/invoices/${invoice.id}/pdf`;
      await client.query(`UPDATE invoices SET pdf_url = $1 WHERE id = $2`, [pdfUrl, invoice.id]);
      invoice.pdf_url = pdfUrl;
      const pdfBuffer = await pdfInvoiceService.generateInvoicePDF(invoice, processedLineItems);
      if (!pdfBuffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Invoice PDF generation failed');

      // 11. Log Activity
      await client.query(
        `INSERT INTO invoice_activity_logs
         (invoice_id, company_id, action_type, performed_by_type, performed_by_id, performed_by_name, created_at)
         VALUES ($1, $2, 'created', 'owner', $3, 'Owner', NOW())`,
        [invoice.id, companyId, userId || null]
      ).catch(() => {});

      await client.query('COMMIT');

      return {
        success: true,
        invoice,
        lineItems: processedLineItems,
        payment: paymentRecord,
        pdfUrl
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      if (err.code === '42703' && /request_fingerprint/i.test(err.message || '')) {
        err.statusCode = 503;
        err.message = 'Direct invoice idempotency schema is not active. Apply the reviewed invoice fingerprint migration before retrying.';
      }
      if (err.code === '23505' && idempotencyKey) {
        const previous = await client.query(
          `SELECT * FROM invoices WHERE company_id::text = $1::text AND idempotency_key = $2`,
          [String(companyId), String(idempotencyKey)]
        ).catch(() => ({ rows: [] }));
        if (previous.rows.length) {
          const prior = previous.rows[0];
          if (!prior.request_fingerprint) {
            throw directInvoiceConflict('This legacy idempotency key has no stored request fingerprint and requires manual reconciliation before it can be replayed.');
          }
          if (prior.request_fingerprint !== directInvoiceFingerprint(companyId, invoiceData)) throw directInvoiceConflict();
          const items = await client.query('SELECT * FROM invoice_items WHERE invoice_id = $1 AND company_id = $2 ORDER BY id', [prior.id, companyId]).catch(() => ({ rows: [] }));
          return { success: true, invoice: prior, lineItems: items.rows, payment: null, pdfUrl: prior.pdf_url, idempotentReplay: true };
        }
      }
      console.error('invoiceService.createDirectInvoice error:', err.message);
      throw err;
    } finally {
      client.release();
    }
  }
}

InvoiceService.allocateInvoiceNumber = allocateInvoiceNumber;
InvoiceService.canonicalDirectInvoicePayload = canonicalDirectInvoicePayload;
InvoiceService.directInvoiceFingerprint = directInvoiceFingerprint;

module.exports = InvoiceService;
