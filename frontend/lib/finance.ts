export interface FinanceProduct {
  productId: string;
  name: string;
  mode: string;
  saleUnit: string;
  sellingPrice: number;
  unitsPerBatch: number;
  unitsMonthly: number;
  monthlySales: number;
  monthlyMaterialCost: number;
  monthlyLaborCost: number;
  monthlyOverheadCost: number;
  monthlyVariableCost: number;
  baseFixedCost: number;
  variableCostPerUnit: number;
  allocatedFixedCost: number;
  allocatedFixedCostMonthly: number;
  allocatedFixedCostPerUnit: number;
  totalCostPerUnit: number;
  contributionPerUnit: number;
  contributionRatioPct: number;
  netProfitMonthly: number;
  netProfitMarginPct: number;
}

export interface FinanceSnapshot {
  businessId: string;
  period: string;
  batchesPerMonth: number;
  calculationModelVersion: string;
  allocationBasis: string;
  products: FinanceProduct[];
  sharedCostGroups: {
    groupId: string;
    name: string;
    monthlyAmount: number;
    allocationMethod: string;
    totalMemberSales: number;
    members: { productId: string; name: string; monthlySales: number; allocatedAmount: number; availability: string }[];
  }[];
  totals: {
    sales: number;
    variableCosts: number;
    contribution: number;
    fixedCosts: number;
    operatingProfit: number;
    units: number;
    weightedContributionPerUnit: number;
    breakEvenUnits: number | null;
  };
}

export function deriveFinanceSummary(snapshot: FinanceSnapshot) {
  return {
    totalKos: Number(snapshot.totals.variableCosts || 0) + Number(snapshot.totals.fixedCosts || 0),
    marginPurata: snapshot.products.length
      ? snapshot.products.reduce((sum, product) => sum + Number(product.netProfitMarginPct || 0), 0) / snapshot.products.length
      : 0,
    totalProducts: snapshot.products.length,
    latestProducts: snapshot.products.slice(-3).map((product) => ({
      name: product.name,
      selling_price: product.sellingPrice,
      margin_percentage: product.netProfitMarginPct,
    })),
  };
}
