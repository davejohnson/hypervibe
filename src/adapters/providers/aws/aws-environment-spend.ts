import { BudgetsClient, DescribeBudgetCommand, type Budget } from '@aws-sdk/client-budgets';
import { environmentBudgetName } from '../../../domain/services/spend-warning.js';
import { unknownSpend, type BillingReport } from '../../../domain/services/billing-report.js';

export function awsBudgetSpend(budget: Budget | undefined, prefix: string, environmentId: string, now = new Date()): BillingReport {
  const id = environmentId.toLowerCase();
  const filters = budget?.CostFilters;
  const actual = budget?.CalculatedSpend?.ActualSpend, forecast = budget?.CalculatedSpend?.ForecastedSpend;
  if (!budget || budget.BudgetName !== environmentBudgetName(prefix, id) || budget.TimeUnit !== 'MONTHLY' || budget.BudgetType !== 'COST'
      || !filters || Object.keys(filters).length !== 1 || filters.TagKeyValue?.length !== 1
      || filters.TagKeyValue[0] !== 'user:hv-environment$' + id || budget.FilterExpression
      || !budget.TimePeriod?.Start || budget.TimePeriod.Start > now || (budget.TimePeriod.End && budget.TimePeriod.End <= now)) {
    return unknownSpend('AWS did not return the monthly budget for this environment and its exact cost allocation tag.');
  }
  if (!actual?.Amount?.trim() || !Number.isFinite(Number(actual.Amount)) || !actual.Unit || !/^[A-Z]{3}$/.test(actual.Unit)) {
    return unknownSpend('AWS Budgets has not reported actual spend for this environment.');
  }
  if (Number(actual.Amount) === 0) return unknownSpend('AWS reports zero tagged spend. The budget does not confirm tag activation or complete usage reporting.');
  return { state: 'reported', currency: actual.Unit, monthToDate: Number(actual.Amount), through: 'unknown',
    projectedTotal: forecast?.Unit === actual.Unit && forecast.Amount?.trim() && Number.isFinite(Number(forecast.Amount)) ? Number(forecast.Amount) : 'unknown',
    projectionBasis: 'AWS Budgets supplies the forecast. Its summary omits the usage cutoff and per-service changes.', biggestChange: 'unknown' };
}

export async function readAwsBudget(accountId: string, prefix: string, environmentId: string,
  credentials: { accessKeyId: string; secretAccessKey: string; sessionToken: string }): Promise<BillingReport> {
  const client = new BudgetsClient({ region: 'us-east-1', credentials, maxAttempts: 1 });
  try {
    const { Budget } = await client.send(new DescribeBudgetCommand({ AccountId: accountId, BudgetName: environmentBudgetName(prefix, environmentId) }),
      { abortSignal: AbortSignal.timeout(10_000) });
    return awsBudgetSpend(Budget, prefix, environmentId);
  } finally { client.destroy(); }
}
