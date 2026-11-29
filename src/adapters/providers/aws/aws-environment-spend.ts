import { DescribeOrganizationCommand, OrganizationsClient } from '@aws-sdk/client-organizations';
import { BudgetsClient, DescribeBudgetCommand, type Budget } from '@aws-sdk/client-budgets';
import { environmentBudgetName } from '../../../domain/services/spend-warning.js';
import { unknownSpend, type BillingReport } from '../../../domain/services/billing-report.js';

type Session = { accessKeyId: string; secretAccessKey: string; sessionToken: string };
type AccountScope = 'payer' | 'member' | 'standalone' | 'unknown';

export async function awsBudgetAccountScope(accountId: string, credentials: Session, signal = AbortSignal.timeout(10_000)): Promise<AccountScope> {
  const client = new OrganizationsClient({ region: 'us-east-1', credentials, maxAttempts: 1 });
  try {
    const { Organization } = await client.send(new DescribeOrganizationCommand({}), { abortSignal: signal });
    const payer = Organization?.MasterAccountId;
    return payer && /^\d{12}$/.test(payer) ? payer === accountId ? 'payer' : 'member' : 'unknown';
  } catch (error) {
    return error instanceof Error && error.name === 'AWSOrganizationsNotInUseException' ? 'standalone' : 'unknown';
  } finally { client.destroy(); }
}

export function awsBudgetSpend(budget: Budget | undefined, prefix: string, environmentId: string, accountId: string, scope: AccountScope, now = new Date()): BillingReport {
  const id = environmentId.toLowerCase();
  const filters = budget?.CostFilters;
  const actual = budget?.CalculatedSpend?.ActualSpend, forecast = budget?.CalculatedSpend?.ForecastedSpend;
  const linked = filters?.LinkedAccount;
  const exactAccount = linked ? linked.length === 1 && linked[0] === accountId : scope === 'member' || scope === 'standalone';
  if (!budget || !exactAccount || budget.BillingViewArn && budget.BillingViewArn !== `arn:aws:billing::${accountId}:billingview/primary` || budget.BudgetName !== environmentBudgetName(prefix, id) || budget.TimeUnit !== 'MONTHLY' || budget.BudgetType !== 'COST'
      || !filters || Object.keys(filters).some(filter => !['TagKeyValue','LinkedAccount'].includes(filter)) || filters.TagKeyValue?.length !== 1
      || filters.TagKeyValue[0] !== 'user:hv-environment$' + id || budget.FilterExpression
      || !budget.TimePeriod?.Start || budget.TimePeriod.Start > now || (budget.TimePeriod.End && budget.TimePeriod.End <= now)) {
    return unknownSpend('AWS could not verify the account, primary billing view and environment tag on this budget. Review a scoped Cost Explorer report for dated charges.');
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
  credentials: Session, signal = AbortSignal.timeout(10_000)): Promise<BillingReport> {
  const client = new BudgetsClient({ region: 'us-east-1', credentials, maxAttempts: 1 });
  try {
    const { Budget } = await client.send(new DescribeBudgetCommand({ AccountId: accountId, BudgetName: environmentBudgetName(prefix, environmentId) }),
      { abortSignal: signal });
    const scope = Budget && !Budget.CostFilters?.LinkedAccount ? await awsBudgetAccountScope(accountId, credentials, signal) : 'unknown';
    return awsBudgetSpend(Budget, prefix, environmentId, accountId, scope);
  } finally { client.destroy(); }
}
