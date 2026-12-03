const express = require("express");
const crypto = require("crypto");

const BATCHES_PER_MONTH = 4;

function currentPeriod() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Kuala_Lumpur", year: "numeric", month: "2-digit",
  }).format(new Date()).slice(0, 7);
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function cents(value) {
  const [whole, fraction = ""] = String(value ?? 0).split(".");
  return BigInt(whole || "0") * 100n + BigInt((fraction + "00").slice(0, 2));
}

function money(value) {
  return Number(value) / 100;
}

function allocate(amountCents, weightCents, totalWeightCents) {
  if (totalWeightCents <= 0n) return 0n;
  return (amountCents * weightCents * 2n + totalWeightCents) / (2n * totalWeightCents);
}

function distribute(amountCents, items, weightFor) {
  const weighted = items.map((item) => ({ item, weight: weightFor(item) })).filter((entry) => entry.weight > 0n);
  const totalWeight = weighted.reduce((sum, entry) => sum + entry.weight, 0n);
  const result = new Map(items.map((item) => [item, 0n]));
  if (totalWeight <= 0n) return result;
  let remaining = amountCents;
  weighted.forEach((entry, index) => {
    const share = index === weighted.length - 1
      ? remaining
      : allocate(amountCents, entry.weight, totalWeight);
    result.set(entry.item, share);
    remaining -= share;
  });
  return result;
}

async function initializeSharedCosts(pool) {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS shared_cost_groups (
      group_id UUID PRIMARY KEY,
      business_id TEXT NOT NULL,
      name TEXT NOT NULL,
      monthly_amount NUMERIC(14,2) NOT NULL CHECK (monthly_amount >= 0),
      allocation_method TEXT NOT NULL DEFAULT 'sales_revenue_share' CHECK (allocation_method = 'sales_revenue_share'),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE INDEX IF NOT EXISTS shared_cost_groups_business_idx ON shared_cost_groups(business_id);
    CREATE TABLE IF NOT EXISTS shared_cost_group_products (
      group_id UUID NOT NULL REFERENCES shared_cost_groups(group_id) ON DELETE CASCADE,
      business_id TEXT NOT NULL,
      product_id TEXT NOT NULL,
      PRIMARY KEY (group_id, product_id)
    );
    CREATE INDEX IF NOT EXISTS shared_cost_group_products_business_idx ON shared_cost_group_products(business_id, product_id);
    CREATE TABLE IF NOT EXISTS business_calculation_versions (
      version_id BIGSERIAL PRIMARY KEY,
      business_id TEXT NOT NULL,
      period TEXT NOT NULL,
      content_hash TEXT NOT NULL,
      snapshot JSONB NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );
    CREATE TABLE IF NOT EXISTS business_current_calculations (
      business_id TEXT NOT NULL,
      period TEXT NOT NULL,
      version_id BIGINT NOT NULL REFERENCES business_calculation_versions(version_id),
      PRIMARY KEY (business_id, period)
    );
    CREATE TABLE IF NOT EXISTS ai_answer_checks (
      request_id UUID PRIMARY KEY,
      business_id TEXT NOT NULL,
      period TEXT NOT NULL,
      question TEXT NOT NULL,
      scope JSONB NOT NULL,
      context_snapshot JSONB NOT NULL,
      original_version_id BIGINT NOT NULL REFERENCES business_calculation_versions(version_id),
      checked_version_id BIGINT REFERENCES business_calculation_versions(version_id),
      approved_version_id BIGINT REFERENCES business_calculation_versions(version_id),
      answer TEXT,
      status TEXT NOT NULL CHECK (status IN ('pending','approved','held','stale')),
      hold_reason TEXT,
      model_calls INTEGER NOT NULL DEFAULT 0,
      dashboard_version_id BIGINT REFERENCES business_calculation_versions(version_id),
      displayed_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      checked_at TIMESTAMPTZ
    );
    -- Upgrade databases created by the earlier AI cache implementation.
    -- Existing audit rows remain valid; new requests capture their full facts.
    ALTER TABLE ai_answer_checks
      ADD COLUMN IF NOT EXISTS context_snapshot JSONB;
    CREATE INDEX IF NOT EXISTS ai_answer_checks_business_idx ON ai_answer_checks(business_id, created_at DESC);
    CREATE OR REPLACE FUNCTION costsmart_lock_business_calculation() RETURNS trigger AS $$
    DECLARE business_key TEXT;
    BEGIN
      IF TG_OP = 'DELETE' THEN business_key := OLD.business_id;
      ELSE business_key := NEW.business_id; END IF;
      IF business_key IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(
          hashtext(business_key),
          hashtext(to_char(timezone('Asia/Kuala_Lumpur', NOW()), 'YYYY-MM'))
        );
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    CREATE OR REPLACE FUNCTION costsmart_lock_production_calculation() RETURNS trigger AS $$
    DECLARE business_key TEXT;
    DECLARE product_key TEXT;
    BEGIN
      IF TG_OP = 'DELETE' THEN product_key := OLD.product_id;
      ELSE product_key := NEW.product_id; END IF;
      SELECT business_id INTO business_key FROM products WHERE product_id=product_key;
      IF business_key IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(
          hashtext(business_key),
          hashtext(to_char(timezone('Asia/Kuala_Lumpur', NOW()), 'YYYY-MM'))
        );
      END IF;
      IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS costsmart_products_calculation_lock ON products;
    CREATE TRIGGER costsmart_products_calculation_lock BEFORE INSERT OR UPDATE OR DELETE ON products
      FOR EACH ROW EXECUTE FUNCTION costsmart_lock_business_calculation();
    DROP TRIGGER IF EXISTS costsmart_costs_calculation_lock ON costs;
    CREATE TRIGGER costsmart_costs_calculation_lock BEFORE INSERT OR UPDATE OR DELETE ON costs
      FOR EACH ROW EXECUTE FUNCTION costsmart_lock_business_calculation();
    DROP TRIGGER IF EXISTS costsmart_productions_calculation_lock ON productions;
    CREATE TRIGGER costsmart_productions_calculation_lock BEFORE INSERT OR UPDATE OR DELETE ON productions
      FOR EACH ROW EXECUTE FUNCTION costsmart_lock_production_calculation();
    DROP TRIGGER IF EXISTS costsmart_shared_groups_calculation_lock ON shared_cost_groups;
    CREATE TRIGGER costsmart_shared_groups_calculation_lock BEFORE INSERT OR UPDATE OR DELETE ON shared_cost_groups
      FOR EACH ROW EXECUTE FUNCTION costsmart_lock_business_calculation();
    DROP TRIGGER IF EXISTS costsmart_shared_members_calculation_lock ON shared_cost_group_products;
    CREATE TRIGGER costsmart_shared_members_calculation_lock BEFORE INSERT OR UPDATE OR DELETE ON shared_cost_group_products
      FOR EACH ROW EXECUTE FUNCTION costsmart_lock_business_calculation();
  `);
}

async function calculateSnapshot(client, businessId, period) {
  const [productsResult, costsResult, productionResult, groupsResult, membersResult] = await Promise.all([
    client.query(
      `SELECT product_id, name, selling_price, batch_size, mode, sale_unit
       FROM products WHERE business_id=$1 ORDER BY name, product_id`, [businessId]),
    client.query(
      `SELECT product_id, name, behavior, type, total_cost
       FROM costs WHERE business_id=$1`, [businessId]),
    client.query(
      `SELECT pr.product_id, pr.total_cost, pr.units_produced
       FROM productions pr JOIN products p ON p.product_id=pr.product_id
       WHERE p.business_id=$1`, [businessId]),
    client.query(
      `SELECT group_id, name, monthly_amount, allocation_method
       FROM shared_cost_groups WHERE business_id=$1 ORDER BY name, group_id`, [businessId]),
    client.query(
      `SELECT m.group_id, m.product_id FROM shared_cost_group_products m
       JOIN shared_cost_groups g ON g.group_id=m.group_id
       WHERE m.business_id=$1 ORDER BY m.group_id, m.product_id`, [businessId]),
  ]);

  const productRows = productsResult.rows;
  const costRows = costsResult.rows;
  const productionRows = productionResult.rows;
  const groups = groupsResult.rows;
  const groupMembers = membersResult.rows;
  const byProductCosts = new Map(productRows.map((p) => [p.product_id, []]));
  const byProductProduction = new Map(productRows.map((p) => [p.product_id, []]));
  for (const row of costRows) byProductCosts.get(row.product_id)?.push(row);
  for (const row of productionRows) byProductProduction.get(row.product_id)?.push(row);

  const products = productRows.map((product) => {
    const batches = byProductProduction.get(product.product_id) || [];
    const batchUnits = batches.map((row) => Number(row.units_produced) || 0).filter((n) => n > 0);
    const unitsPerBatch = batchUnits.length
      ? Math.max(...batchUnits)
      : Math.max(Number(product.batch_size) || 0, 1);
    const monthlyUnits = unitsPerBatch * BATCHES_PER_MONTH;
    const batchMaterials = batches.reduce((sum, row) => sum + Number(row.total_cost || 0), 0);
    const productCosts = byProductCosts.get(product.product_id) || [];
    const variablePerBatch = productCosts
      .filter((row) => row.behavior === "variable")
      .reduce((sum, row) => sum + Number(row.total_cost || 0), 0);
    const monthlyVariable = (batchMaterials + variablePerBatch) * BATCHES_PER_MONTH;
    const baseFixed = productCosts
      .filter((row) => row.behavior === "fixed")
      .reduce((sum, row) => sum + Number(row.total_cost || 0), 0);
    const sellingPrice = Number(product.selling_price || 0);
    return {
      productId: product.product_id,
      name: product.name,
      mode: product.mode || "regular",
      saleUnit: product.sale_unit || "unit",
      sellingPrice,
      unitsPerBatch,
      unitsMonthly: monthlyUnits,
      monthlySales: sellingPrice * monthlyUnits,
      monthlyMaterialCost: batchMaterials * BATCHES_PER_MONTH,
      monthlyLaborCost: productCosts.filter((row) => row.type === "tenaga" && row.behavior === "variable")
        .reduce((sum, row) => sum + Number(row.total_cost || 0), 0) * BATCHES_PER_MONTH,
      monthlyOverheadCost: productCosts.filter((row) => row.type === "indirect" && row.behavior === "variable")
        .reduce((sum, row) => sum + Number(row.total_cost || 0), 0) * BATCHES_PER_MONTH,
      monthlyVariableCost: monthlyVariable,
      baseFixedCost: baseFixed,
      variableCostPerUnit: monthlyUnits > 0 ? monthlyVariable / monthlyUnits : 0,
    };
  });

  const totalSalesCents = products.reduce((sum, product) => sum + cents(product.monthlySales), 0n);
  const totalBaseFixedCents = products.reduce((sum, product) => sum + cents(product.baseFixedCost), 0n);
  const baseAllocationByRow = distribute(totalBaseFixedCents, products, (product) => cents(product.monthlySales));
  const allocatedBase = new Map(products.map((product) => [product.productId, baseAllocationByRow.get(product) || 0n]));

  const memberGroups = new Map();
  for (const member of groupMembers) {
    const list = memberGroups.get(member.group_id) || [];
    list.push(member.product_id);
    memberGroups.set(member.group_id, list);
  }
  const byId = new Map(products.map((product) => [product.productId, product]));
  const groupSnapshots = groups.map((group) => {
    const memberIds = memberGroups.get(group.group_id) || [];
    const eligible = memberIds.map((id) => byId.get(id)).filter(Boolean);
    const totalMemberSalesCents = eligible.reduce((sum, product) => sum + cents(product.monthlySales), 0n);
    const amountCents = cents(group.monthly_amount);
    const allocation = distribute(amountCents, eligible, (product) => cents(product.monthlySales));
    const members = eligible.map((product) => {
      const shareCents = allocation.get(product) || 0n;
      return {
        productId: product.productId,
        name: product.name,
        monthlySales: product.monthlySales,
        allocatedAmount: money(shareCents),
        availability: totalMemberSalesCents > 0n ? "available" : "unavailable",
      };
    });
    return {
      groupId: group.group_id,
      name: group.name,
      monthlyAmount: Number(group.monthly_amount),
      allocationMethod: group.allocation_method,
      members,
      totalMemberSales: money(totalMemberSalesCents),
    };
  });

  const groupFixedCents = new Map(products.map((product) => [product.productId, 0n]));
  for (const group of groupSnapshots) {
    for (const member of group.members) {
      groupFixedCents.set(member.productId, (groupFixedCents.get(member.productId) || 0n) + cents(member.allocatedAmount));
    }
  }
  const enriched = products.map((product) => {
    const allocatedFixedCost = money((allocatedBase.get(product.productId) || 0n) + (groupFixedCents.get(product.productId) || 0n));
    const variableCostPerUnit = product.variableCostPerUnit;
    const contributionPerUnit = product.sellingPrice - variableCostPerUnit;
    const totalCostPerUnit = product.unitsMonthly > 0
      ? variableCostPerUnit + allocatedFixedCost / product.unitsMonthly
      : variableCostPerUnit;
    const contributionMonthly = product.monthlySales - product.monthlyVariableCost;
    return {
      ...product,
      // Fixed allocations are monthly totals. Keep a separate per-unit field so
      // downstream callers and AI prompts cannot mistake the two quantities.
      allocatedFixedCost,
      allocatedFixedCostMonthly: allocatedFixedCost,
      allocatedFixedCostPerUnit: product.unitsMonthly > 0 ? allocatedFixedCost / product.unitsMonthly : 0,
      totalCostPerUnit,
      contributionPerUnit,
      contributionRatioPct: product.sellingPrice > 0 ? contributionPerUnit / product.sellingPrice * 100 : 0,
      netProfitMonthly: contributionMonthly - allocatedFixedCost,
      netProfitMarginPct: product.sellingPrice > 0 ? (product.sellingPrice - totalCostPerUnit) / product.sellingPrice * 100 : 0,
    };
  });
  const totalFixedCost = products.reduce((sum, product) => sum + product.baseFixedCost, 0)
    + groups.reduce((sum, group) => sum + Number(group.monthly_amount), 0);
  const totalMonthlySales = enriched.reduce((sum, product) => sum + product.monthlySales, 0);
  const totalMonthlyVariableCost = enriched.reduce((sum, product) => sum + product.monthlyVariableCost, 0);
  const totalMonthlyContribution = totalMonthlySales - totalMonthlyVariableCost;
  const totalUnits = enriched.reduce((sum, product) => sum + product.unitsMonthly, 0);
  const wacm = totalUnits > 0
    ? enriched.reduce((sum, product) => sum + product.contributionPerUnit * (product.unitsMonthly / totalUnits), 0)
    : 0;
  const breakEvenUnits = wacm > 0 ? totalFixedCost / wacm : null;

  return {
    businessId,
    period,
    calculationModelVersion: "finance-v2",
    batchesPerMonth: BATCHES_PER_MONTH,
    allocationBasis: "estimated monthly sales revenue (selling price × monthly production capacity)",
    products: enriched,
    sharedCostGroups: groupSnapshots,
    totals: {
      sales: totalMonthlySales,
      variableCosts: totalMonthlyVariableCost,
      contribution: totalMonthlyContribution,
      fixedCosts: totalFixedCost,
      operatingProfit: totalMonthlyContribution - totalFixedCost,
      units: totalUnits,
      weightedContributionPerUnit: wacm,
      breakEvenUnits,
    },
  };
}

async function refreshCalculation(pool, businessId, period = currentPeriod()) {
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(hashtext($1), hashtext($2))", [businessId, period]);
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
    const snapshot = await calculateSnapshot(client, businessId, period);
    const contentHash = crypto.createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
    const existing = await client.query(
      `SELECT v.version_id, v.snapshot, v.created_at, v.content_hash
       FROM business_current_calculations c
       JOIN business_calculation_versions v ON v.version_id=c.version_id
       WHERE c.business_id=$1 AND c.period=$2`,
      [businessId, period],
    );
    if (existing.rowCount && existing.rows[0].content_hash === contentHash) {
      await client.query("COMMIT");
      return { ...existing.rows[0], version_id: String(existing.rows[0].version_id) };
    }
    const created = await client.query(
      `INSERT INTO business_calculation_versions (business_id,period,content_hash,snapshot)
       VALUES ($1,$2,$3,$4) RETURNING version_id,snapshot,created_at`,
      [businessId, period, contentHash, snapshot],
    );
    await client.query(
      `INSERT INTO business_current_calculations (business_id,period,version_id) VALUES ($1,$2,$3)
       ON CONFLICT (business_id,period) DO UPDATE SET version_id=EXCLUDED.version_id`,
      [businessId, period, created.rows[0].version_id],
    );
    await client.query("COMMIT");
    return { ...created.rows[0], version_id: String(created.rows[0].version_id) };
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    await client.query("SELECT pg_advisory_unlock(hashtext($1), hashtext($2))", [businessId, period]).catch(() => undefined);
    client.release();
  }
}

async function listGroups(pool, businessId) {
  const result = await pool.query(
    `SELECT g.group_id,g.name,g.monthly_amount,g.allocation_method,g.created_at,g.updated_at,
       COALESCE(json_agg(json_build_object('product_id',p.product_id,'name',p.name))
         FILTER (WHERE p.product_id IS NOT NULL),'[]'::json) AS products
     FROM shared_cost_groups g
     LEFT JOIN shared_cost_group_products m ON m.group_id=g.group_id AND m.business_id=g.business_id
     LEFT JOIN products p ON p.product_id=m.product_id AND p.business_id=g.business_id
     WHERE g.business_id=$1 GROUP BY g.group_id ORDER BY g.created_at DESC`,
    [businessId],
  );
  return result.rows;
}

module.exports = function sharedCostsRouter({ pool, authenticateToken, getBusinessId }) {
  const router = express.Router();
  router.use(authenticateToken);

  router.get("/groups", async (req, res) => {
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      res.json({ groups: await listGroups(pool, businessId) });
    } catch (error) {
      console.error("SHARED COST LIST ERROR:", error);
      res.status(500).json({ message: "Gagal memuatkan kos dikongsi." });
    }
  });

  router.post("/groups", async (req, res) => {
    const client = await pool.connect();
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      const name = String(req.body.name || "").trim();
      const monthlyAmount = Number(req.body.monthlyAmount);
      const productIds = [...new Set(Array.isArray(req.body.productIds) ? req.body.productIds.map(String) : [])];
      if (!name || name.length > 120 || !Number.isFinite(monthlyAmount) || monthlyAmount < 0 || !productIds.length) {
        return res.status(400).json({ message: "Masukkan nama, amaun bulanan yang sah dan sekurang-kurangnya satu produk." });
      }
      const valid = await client.query("SELECT product_id FROM products WHERE business_id=$1 AND product_id=ANY($2::text[])", [businessId, productIds]);
      if (valid.rowCount !== productIds.length) return res.status(400).json({ message: "Satu atau lebih produk tidak dimiliki oleh perniagaan ini." });
      await client.query("BEGIN");
      const groupId = crypto.randomUUID();
      await client.query(
        `INSERT INTO shared_cost_groups(group_id,business_id,name,monthly_amount)
         VALUES($1,$2,$3,$4)`, [groupId,businessId,name,monthlyAmount.toFixed(2)]);
      for (const productId of productIds) {
        await client.query("INSERT INTO shared_cost_group_products(group_id,business_id,product_id) VALUES($1,$2,$3)", [groupId,businessId,productId]);
      }
      await client.query("COMMIT");
      const version = await refreshCalculation(pool, businessId);
      res.status(201).json({ groups: await listGroups(pool, businessId), versionId: version.version_id });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("SHARED COST CREATE ERROR:", error);
      res.status(500).json({ message: "Gagal menyimpan kos dikongsi." });
    } finally { client.release(); }
  });

  router.put("/groups/:groupId", async (req, res) => {
    const client = await pool.connect();
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      const name = String(req.body.name || "").trim();
      const monthlyAmount = Number(req.body.monthlyAmount);
      const productIds = [...new Set(Array.isArray(req.body.productIds) ? req.body.productIds.map(String) : [])];
      if (!name || name.length > 120 || !Number.isFinite(monthlyAmount) || monthlyAmount < 0 || !productIds.length) {
        return res.status(400).json({ message: "Masukkan nama, amaun bulanan yang sah dan sekurang-kurangnya satu produk." });
      }
      const valid = await client.query("SELECT product_id FROM products WHERE business_id=$1 AND product_id=ANY($2::text[])", [businessId, productIds]);
      if (valid.rowCount !== productIds.length) return res.status(400).json({ message: "Satu atau lebih produk tidak dimiliki oleh perniagaan ini." });
      await client.query("BEGIN");
      const updated = await client.query(
        `UPDATE shared_cost_groups SET name=$1,monthly_amount=$2,updated_at=NOW()
         WHERE group_id=$3 AND business_id=$4 RETURNING group_id`,
        [name,monthlyAmount.toFixed(2),req.params.groupId,businessId]);
      if (!updated.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ message: "Kumpulan kos tidak ditemui." }); }
      await client.query("DELETE FROM shared_cost_group_products WHERE group_id=$1 AND business_id=$2", [req.params.groupId,businessId]);
      for (const productId of productIds) {
        await client.query("INSERT INTO shared_cost_group_products(group_id,business_id,product_id) VALUES($1,$2,$3)", [req.params.groupId,businessId,productId]);
      }
      await client.query("COMMIT");
      const version = await refreshCalculation(pool, businessId);
      res.json({ groups: await listGroups(pool, businessId), versionId: version.version_id });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("SHARED COST UPDATE ERROR:", error);
      res.status(500).json({ message: "Gagal mengemas kini kos dikongsi." });
    } finally { client.release(); }
  });

  router.delete("/groups/:groupId", async (req, res) => {
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      const deleted = await pool.query("DELETE FROM shared_cost_groups WHERE group_id=$1 AND business_id=$2 RETURNING group_id", [req.params.groupId,businessId]);
      if (!deleted.rowCount) return res.status(404).json({ message: "Kumpulan kos tidak ditemui." });
      const version = await refreshCalculation(pool, businessId);
      res.json({ groups: await listGroups(pool, businessId), versionId: version.version_id });
    } catch (error) {
      console.error("SHARED COST DELETE ERROR:", error);
      res.status(500).json({ message: "Gagal memadam kos dikongsi." });
    }
  });

  router.get("/current", async (req, res) => {
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      const period = currentPeriod();
      const current = await refreshCalculation(pool, businessId, period);
      res.set("Cache-Control", "no-store").json({ versionId: current.version_id, snapshot: current.snapshot, createdAt: current.created_at });
    } catch (error) {
      console.error("CURRENT CALCULATION ERROR:", error);
      res.status(500).json({ message: "Gagal mengira kos perniagaan." });
    }
  });

  router.post("/ai/start", async (req, res) => {
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      const question = String(req.body.question || "").trim();
      if (!question) return res.status(400).json({ message: "Masukkan soalan." });
      const period = currentPeriod();
      const current = await refreshCalculation(pool, businessId, period);
      if (req.body.versionId && String(req.body.versionId) !== String(current.version_id)) {
        return res.status(409).json({ message: "Dashboard berubah. Muat semula data sebelum bertanya AI.", code: "dashboard_stale", versionId: current.version_id });
      }
      const requestId = crypto.randomUUID();
      const scope = {
        type: "business_calculation_snapshot",
        productIds: current.snapshot.products.map((product) => product.productId),
        promptVersion: "costsmart-finance-v3",
      };
      const reusable = await pool.query(
        `SELECT answer FROM ai_answer_checks
         WHERE business_id=$1 AND period=$2 AND question=$3 AND scope=$4
           AND status='approved' AND approved_version_id=$5 AND answer IS NOT NULL
         ORDER BY checked_at DESC LIMIT 1`,
        [businessId,period,question,scope,current.version_id],
      );
      const cachedAnswer = reusable.rows[0]?.answer || null;
      await pool.query(
        `INSERT INTO ai_answer_checks(request_id,business_id,period,question,scope,context_snapshot,original_version_id,
          checked_version_id,approved_version_id,answer,status,model_calls,checked_at)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,0,CASE WHEN $11='approved' THEN NOW() ELSE NULL END)`,
        [requestId,businessId,period,question,scope,current.snapshot,current.version_id,cachedAnswer ? current.version_id : null,
          cachedAnswer ? current.version_id : null,cachedAnswer,cachedAnswer ? "approved" : "pending"],
      );
      res.json({ requestId, versionId: current.version_id, snapshot: current.snapshot, cached: Boolean(cachedAnswer), answer: cachedAnswer });
    } catch (error) {
      console.error("AI ANSWER START ERROR:", error);
      res.status(500).json({ message: "Gagal menyediakan konteks AI." });
    }
  });

  router.post("/ai/record-call", async (req, res) => {
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      const { requestId } = req.body;
      const result = await pool.query(
        `UPDATE ai_answer_checks SET model_calls=model_calls+1
         WHERE request_id=$1 AND business_id=$2 AND status='pending' RETURNING model_calls`,
        [requestId,businessId],
      );
      if (!result.rowCount) return res.status(409).json({ message: "Permintaan AI tidak lagi menunggu model." });
      res.json({ modelCalls: result.rows[0].model_calls });
    } catch (error) {
      console.error("AI CALL COUNT ERROR:", error);
      res.status(500).json({ message: "Gagal merekod panggilan AI." });
    }
  });

  router.post("/ai/fail", async (req, res) => {
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      const { requestId, reason } = req.body;
      await pool.query(
        `UPDATE ai_answer_checks SET status='held',hold_reason=$1,checked_at=NOW()
         WHERE request_id=$2 AND business_id=$3 AND status='pending'`,
        [String(reason || "AI provider returned no usable answer."),requestId,businessId],
      );
      res.json({ success: true });
    } catch (error) {
      console.error("AI FAILURE RECORD ERROR:", error);
      res.status(500).json({ message: "Gagal merekod kegagalan AI." });
    }
  });

  router.post("/ai/complete", async (req, res) => {
    const client = await pool.connect();
    let lockHeld = false;
    let lockPeriod = null;
    let lockBusinessId = null;
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      lockBusinessId = businessId;
      const { requestId, answer } = req.body;
      if (!requestId || typeof answer !== "string" || !answer.trim()) return res.status(400).json({ message: "Permintaan atau jawapan tidak sah." });
      const requestPeriod = await pool.query("SELECT period FROM ai_answer_checks WHERE request_id=$1 AND business_id=$2", [requestId,businessId]);
      if (!requestPeriod.rowCount) return res.status(404).json({ message: "Permintaan AI tidak ditemui." });
      lockPeriod = requestPeriod.rows[0].period;
      await client.query("SELECT pg_advisory_lock(hashtext($1), hashtext($2))", [businessId,lockPeriod]);
      lockHeld = true;
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const requestResult = await client.query("SELECT * FROM ai_answer_checks WHERE request_id=$1 AND business_id=$2 FOR UPDATE", [requestId,businessId]);
      if (!requestResult.rowCount) { await client.query("ROLLBACK"); return res.status(404).json({ message: "Permintaan AI tidak ditemui." }); }
      const request = requestResult.rows[0];
      if (request.status !== "pending") {
        await client.query("ROLLBACK");
        return res.json({ status: request.status, answer: request.status === "approved" ? request.answer : null, approvedVersionId: request.approved_version_id ? String(request.approved_version_id) : null, holdReason: request.hold_reason });
      }
      const snapshot = await calculateSnapshot(client, businessId, request.period);
      const contentHash = crypto.createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
      const current = await client.query(
        `SELECT v.version_id,v.content_hash FROM business_current_calculations c
         JOIN business_calculation_versions v ON v.version_id=c.version_id
         WHERE c.business_id=$1 AND c.period=$2`,
        [businessId,request.period],
      );
      let checkedVersionId;
      if (current.rowCount && current.rows[0].content_hash === contentHash) {
        checkedVersionId = current.rows[0].version_id;
      } else {
        const created = await client.query(
          `INSERT INTO business_calculation_versions(business_id,period,content_hash,snapshot) VALUES($1,$2,$3,$4) RETURNING version_id`,
          [businessId,request.period,contentHash,snapshot],
        );
        checkedVersionId = created.rows[0].version_id;
        await client.query(
          `INSERT INTO business_current_calculations(business_id,period,version_id) VALUES($1,$2,$3)
           ON CONFLICT (business_id,period) DO UPDATE SET version_id=EXCLUDED.version_id`,
          [businessId,request.period,checkedVersionId],
        );
      }
      const unchanged = canonicalJson(request.scope) === canonicalJson({
        type: "business_calculation_snapshot",
        productIds: snapshot.products.map((product) => product.productId),
        promptVersion: "costsmart-finance-v3",
      }) && canonicalJson(request.context_snapshot) === canonicalJson(snapshot);
      const status = unchanged ? "approved" : "held";
      await client.query(
        `UPDATE ai_answer_checks SET checked_version_id=$1,approved_version_id=$2,status=$3,answer=$4,
         hold_reason=$5,checked_at=NOW() WHERE request_id=$6`,
        [checkedVersionId,unchanged ? checkedVersionId : null,status,unchanged ? answer : null,
          unchanged ? null : "Data pengiraan yang digunakan untuk jawapan berubah semasa AI sedang menjawab.",requestId],
      );
      await client.query("COMMIT");
      res.json({ status, answer: unchanged ? answer : null, checkedVersionId: String(checkedVersionId), approvedVersionId: unchanged ? String(checkedVersionId) : null, holdReason: unchanged ? null : "Data berubah semasa jawapan disediakan." });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("AI ANSWER CHECK ERROR:", error);
      res.status(500).json({ message: "Gagal menyemak jawapan AI." });
    } finally {
      if (lockHeld) await client.query("SELECT pg_advisory_unlock(hashtext($1), hashtext($2))", [lockBusinessId, lockPeriod]).catch(() => undefined);
      client.release();
    }
  });

  router.post("/ai/publish", async (req, res) => {
    let client;
    let lockHeld = false;
    let businessId;
    let period;
    try {
      businessId = await getBusinessId(req, res);
      if (!businessId) return;
      const { requestId, dashboardVersionId } = req.body;
      period = currentPeriod();
      if (!requestId || !/^\d+$/.test(String(dashboardVersionId || ""))) return res.status(400).json({ message: "ID permintaan atau versi dashboard tidak sah." });
      client = await pool.connect();
      await client.query("SELECT pg_advisory_lock(hashtext($1), hashtext($2))", [businessId,period]);
      lockHeld = true;
      await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ");
      const snapshot = await calculateSnapshot(client,businessId,period);
      const contentHash = crypto.createHash("sha256").update(canonicalJson(snapshot)).digest("hex");
      const current = await client.query(
        `SELECT v.version_id,v.content_hash FROM business_current_calculations c
         JOIN business_calculation_versions v ON v.version_id=c.version_id WHERE c.business_id=$1 AND c.period=$2`,
        [businessId,period],
      );
      let currentVersionId;
      if (current.rowCount && current.rows[0].content_hash === contentHash) {
        currentVersionId = current.rows[0].version_id;
      } else {
        const next = await client.query(
          "INSERT INTO business_calculation_versions(business_id,period,content_hash,snapshot) VALUES($1,$2,$3,$4) RETURNING version_id",
          [businessId,period,contentHash,snapshot],
        );
        currentVersionId = next.rows[0].version_id;
        await client.query(
          `INSERT INTO business_current_calculations(business_id,period,version_id) VALUES($1,$2,$3)
           ON CONFLICT (business_id,period) DO UPDATE SET version_id=EXCLUDED.version_id`,
          [businessId,period,currentVersionId],
        );
      }
      const result = await client.query(
        `UPDATE ai_answer_checks SET dashboard_version_id=$1,
         displayed_at=CASE WHEN status='approved' AND approved_version_id=$1 AND $1=$2 THEN NOW() ELSE displayed_at END,
         status=CASE WHEN status='approved' AND (approved_version_id<>$1 OR $1<>$2) THEN 'stale' ELSE status END
         WHERE request_id=$3 AND business_id=$4 AND period=$5
         RETURNING status,approved_version_id,answer`,
        [dashboardVersionId,currentVersionId,requestId,businessId,period],
      );
      await client.query("COMMIT");
      if (!result.rowCount) return res.status(404).json({ message: "Jawapan AI tidak ditemui." });
      const row = result.rows[0];
      const displayed = row.status === "approved" && String(row.approved_version_id) === String(dashboardVersionId) && String(currentVersionId) === String(dashboardVersionId);
      res.json({ displayed, answer: displayed ? row.answer : null, reason: displayed ? null : "Jawapan dan dashboard menggunakan versi pengiraan yang berbeza.", currentVersionId: String(currentVersionId) });
    } catch (error) {
      if (client) await client.query("ROLLBACK").catch(() => undefined);
      console.error("AI ANSWER PUBLISH ERROR:", error);
      res.status(500).json({ message: "Gagal menyemak versi paparan AI." });
    } finally {
      if (client) {
        if (lockHeld) await client.query("SELECT pg_advisory_unlock(hashtext($1), hashtext($2))", [businessId,period]).catch(() => undefined);
        client.release();
      }
    }
  });

  router.get("/ai/events", async (req, res) => {
    try {
      const businessId = await getBusinessId(req, res);
      if (!businessId) return;
      const result = await pool.query(
        `SELECT request_id,question,original_version_id,checked_version_id,approved_version_id,status,hold_reason,model_calls,dashboard_version_id,displayed_at
         FROM ai_answer_checks WHERE business_id=$1 ORDER BY created_at DESC LIMIT 50`,[businessId]);
      res.json({ events: result.rows.map((row) => ({ ...row, original_version_id: String(row.original_version_id), checked_version_id: row.checked_version_id ? String(row.checked_version_id) : null, approved_version_id: row.approved_version_id ? String(row.approved_version_id) : null, dashboard_version_id: row.dashboard_version_id ? String(row.dashboard_version_id) : null })) });
    } catch (error) {
      console.error("AI EVENT LOG ERROR:", error);
      res.status(500).json({ message: "Gagal memuatkan log AI." });
    }
  });

  return router;
};

module.exports.initializeSharedCosts = initializeSharedCosts;
module.exports.refreshCalculation = refreshCalculation;
