import type {
  Allocation, QuoteInput, PaymentQuote, FinanceReport,
  CashOutPayout,
  Checkout,
  CreatePayeeInput,
  ListPayeesOptions,
  ListPayoutsOptions,
  Payee,
  PayeeDetail,
  PayeeOnboarding,
  PayeeOnboardingInput,
  PayeePage,
  RecordPayeeVerificationInput,
  Payout,
  PayoutDestination,
  PayoutPage,
  ConfirmPaymentIntentInput,
  CreateCheckoutInput,
  CreateCustomerInput,
  CreatePaymentIntentInput,
  CreatePaymentLinkInput,
  CreatePlanInput,
  CreateQrPhPaymentIntentInput,
  CreateWalletPaymentIntentInput,
  CreateRefundInput,
  CreateSubscriptionInput,
  Customer,
  Invoice,
  ListPaymentRecordsOptions,
  PaymentCapabilities,
  PaymentIntent,
  PaymentLink,
  PaymentRecord,
  PaymentRecordPage,
  PaymentResource,
  PendingResource,
  Plan,
  QrPhPaymentIntent,
  Refund,
  Subscription,
} from '@alpha-explora/apicenter-contracts';
import { ApiCenterError } from '../internal/errors.js';
import type { ApiCenterTransport } from '../internal/transport.js';
import type { RequestOptions, WriteOptions } from '../types.js';

/** Items per page when the SDK reads a whole list: the most the API returns at once. */
const LIST_PAGE_SIZE = 200;
/** Pages list() reads before giving up; a longer list is read lazily with listAll(). */
const MAX_LIST_PAGES = 50;

/**
 * True when APICenter accepted a payment write but the provider has not finished it yet. Read the
 * resource again with its `resourceId`, or wait for its webhook event.
 */
export function isPending<T extends object>(result: PaymentResource<T>): result is PendingResource {
  const candidate = result as Partial<PendingResource>;
  return candidate.status === 'pending' && typeof candidate.resourceId === 'string' && Object.keys(result).length === 2;
}

/** Request helpers shared by the payment resource clients. */
abstract class PaymentsResource {
  constructor(protected readonly transport: ApiCenterTransport) {}

  protected read<T>(path: string, options?: RequestOptions, query?: Record<string, string | number | undefined>): Promise<T> {
    return this.transport.request({ path: `/api/v1/payments${path}`, method: 'GET', query, options });
  }

  protected write<T>(path: string, body: unknown, options?: WriteOptions, method: 'POST' | 'PUT' | 'PATCH' = 'POST'): Promise<PaymentResource<T>> {
    return this.transport.request({ path: `/api/v1/payments${path}`, method, body, write: true, idempotencyKey: options?.idempotencyKey, options });
  }

  /**
   * Every page of a list whose body is a plain array and whose next page's cursor is in the
   * X-Next-Cursor response header. The next page is requested only when the caller asks for it.
   */
  protected async *pages<T>(path: string, options?: RequestOptions): AsyncGenerator<{ items: T[]; nextCursor?: string }, void, undefined> {
    let cursor: string | undefined;
    do {
      const { data, headers } = await this.transport.requestWithHeaders<T[]>({
        path: `/api/v1/payments${path}`, method: 'GET', query: { limit: LIST_PAGE_SIZE, cursor }, options,
      });
      if (!Array.isArray(data)) {
        throw new ApiCenterError(`GET /api/v1/payments${path} did not return a list`, { status: 0, code: 'INVALID_RESPONSE' });
      }
      cursor = headers.get('x-next-cursor') ?? undefined;
      yield { items: data, nextCursor: cursor };
    } while (cursor);
  }

  /** The whole list, at most MAX_LIST_PAGES pages; a longer list throws instead of returning part of it. */
  protected async readEveryPage<T>(path: string, options?: RequestOptions): Promise<T[]> {
    const items: T[] = [];
    let pages = 0;
    for await (const page of this.pages<T>(path, options)) {
      items.push(...page.items);
      pages += 1;
      if (page.nextCursor && pages === MAX_LIST_PAGES) {
        throw new ApiCenterError(`GET /api/v1/payments${path} has more than ${MAX_LIST_PAGES} pages of ${LIST_PAGE_SIZE}; read it with listAll()`, {
          status: 0, code: 'LIST_TOO_LONG',
        });
      }
    }
    return items;
  }
}

const id = encodeURIComponent;

class CheckoutClient extends PaymentsResource {
  /** @sdk-operation createCheckout POST /api/v1/payments/checkouts */
  create(input: CreateCheckoutInput, options?: WriteOptions): Promise<PaymentResource<Checkout>> {
    return this.write('/checkouts', input, options);
  }

  /** @sdk-operation getCheckout GET /api/v1/payments/checkouts/{checkoutId} */
  get(checkoutId: string, options?: RequestOptions): Promise<Checkout> {
    return this.read(`/checkouts/${id(checkoutId)}`, options);
  }

  /** @sdk-operation getCheckoutByReference GET /api/v1/payments/checkouts/by-reference/{referenceId} */
  getByReference(referenceId: string, options?: RequestOptions): Promise<Checkout> {
    return this.read(`/checkouts/by-reference/${id(referenceId)}`, options);
  }

  /** @sdk-operation cancelCheckout POST /api/v1/payments/checkouts/{checkoutId}/cancel */
  cancel(checkoutId: string, input?: { reason?: string }, options?: WriteOptions): Promise<PaymentResource<Checkout>> {
    return this.write(`/checkouts/${id(checkoutId)}/cancel`, input ?? {}, options);
  }
}

class IntentClient extends PaymentsResource {
  /**
   * With `paymentMethod` and `returnUrl`, opens that wallet directly: send the customer to
   * `nextAction.redirectUrl`, then confirm the result with `get` or a `payment.intent.*` event.
   * @sdk-operation createPaymentIntent POST /api/v1/payments/intents
   */
  create(input: CreatePaymentIntentInput | CreateWalletPaymentIntentInput, options?: WriteOptions): Promise<PaymentResource<PaymentIntent>> {
    return this.write('/intents', input, options);
  }

  /** @sdk-operation createQrPhPaymentIntent POST /api/v1/payments/intents/qrph */
  createQrPh(input: CreateQrPhPaymentIntentInput, options?: WriteOptions): Promise<PaymentResource<QrPhPaymentIntent>> {
    return this.write('/intents/qrph', input, options);
  }

  /** @sdk-operation getPaymentIntent GET /api/v1/payments/intents/{paymentIntentId} */
  get(paymentIntentId: string, options?: RequestOptions): Promise<PaymentIntent> {
    return this.read(`/intents/${id(paymentIntentId)}`, options);
  }

  /** @sdk-operation confirmPaymentIntent POST /api/v1/payments/intents/{paymentIntentId}/confirm */
  confirm(paymentIntentId: string, input: ConfirmPaymentIntentInput, options?: WriteOptions): Promise<PaymentResource<PaymentIntent>> {
    return this.write(`/intents/${id(paymentIntentId)}/confirm`, input, options);
  }

  /** @sdk-operation cancelPaymentIntent POST /api/v1/payments/intents/{paymentIntentId}/cancel */
  cancel(paymentIntentId: string, options?: WriteOptions): Promise<PaymentResource<PaymentIntent>> {
    return this.write(`/intents/${id(paymentIntentId)}/cancel`, {}, options);
  }
}

class CustomerClient extends PaymentsResource {
  /** @sdk-operation createCustomer POST /api/v1/payments/customers */
  create(input: CreateCustomerInput, options?: WriteOptions): Promise<PaymentResource<Customer>> {
    return this.write('/customers', input, options);
  }

  /** @sdk-operation getCustomer GET /api/v1/payments/customers/{customerId} */
  get(customerId: string, options?: RequestOptions): Promise<Customer> {
    return this.read(`/customers/${id(customerId)}`, options);
  }
}

class PlanClient extends PaymentsResource {
  /** @sdk-operation createPlan POST /api/v1/payments/plans */
  create(input: CreatePlanInput, options?: WriteOptions): Promise<PaymentResource<Plan>> {
    return this.write('/plans', input, options);
  }

  /** @sdk-operation getPlan GET /api/v1/payments/plans/{planId} */
  get(planId: string, options?: RequestOptions): Promise<Plan> {
    return this.read(`/plans/${id(planId)}`, options);
  }

  /**
   * Every plan, reading all pages first. Throws an ApiCenterError with code LIST_TOO_LONG past 10,000 plans;
   * use listAll() for a list that long.
   * @sdk-operation listPlans GET /api/v1/payments/plans
   */
  list(options?: RequestOptions): Promise<Plan[]> {
    return this.readEveryPage('/plans', options);
  }

  /** Every plan, fetching pages as you iterate: `for await (const plan of plans.listAll())`. */
  async *listAll(options?: RequestOptions): AsyncGenerator<Plan, void, undefined> {
    for await (const page of this.pages<Plan>('/plans', options)) yield* page.items;
  }
}

class PaymentLinkClient extends PaymentsResource {
  /** @sdk-operation createPaymentLink POST /api/v1/payments/payment-links */
  create(input: CreatePaymentLinkInput, options?: WriteOptions): Promise<PaymentResource<PaymentLink>> {
    return this.write('/payment-links', input, options);
  }

  /**
   * Every payment link, reading all pages first. Throws an ApiCenterError with code LIST_TOO_LONG past
   * 10,000 links; use listAll() for a list that long.
   * @sdk-operation listPaymentLinks GET /api/v1/payments/payment-links
   */
  list(options?: RequestOptions): Promise<PaymentLink[]> {
    return this.readEveryPage('/payment-links', options);
  }

  /** Every payment link, fetching pages as you iterate: `for await (const link of paymentLinks.listAll())`. */
  async *listAll(options?: RequestOptions): AsyncGenerator<PaymentLink, void, undefined> {
    for await (const page of this.pages<PaymentLink>('/payment-links', options)) yield* page.items;
  }

  /** @sdk-operation getPaymentLink GET /api/v1/payments/payment-links/{paymentLinkId} */
  get(paymentLinkId: string, options?: RequestOptions): Promise<PaymentLink> {
    return this.read(`/payment-links/${id(paymentLinkId)}`, options);
  }

  /** @sdk-operation setPaymentLinkArchived PATCH /api/v1/payments/payment-links/{paymentLinkId} */
  archive(paymentLinkId: string, options?: WriteOptions): Promise<PaymentResource<PaymentLink>> {
    return this.write(`/payment-links/${id(paymentLinkId)}`, { archive: true }, options, 'PATCH');
  }

  /** Restores an archived link; the same operation as archive, with archive set to false. */
  unarchive(paymentLinkId: string, options?: WriteOptions): Promise<PaymentResource<PaymentLink>> {
    return this.write(`/payment-links/${id(paymentLinkId)}`, { archive: false }, options, 'PATCH');
  }
}

class RefundClient extends PaymentsResource {
  /** @sdk-operation createRefund POST /api/v1/payments/refunds */
  create(input: CreateRefundInput, options?: WriteOptions): Promise<PaymentResource<Refund>> {
    return this.write('/refunds', input, options);
  }

  /** @sdk-operation getRefund GET /api/v1/payments/refunds/{refundId} */
  get(refundId: string, options?: RequestOptions): Promise<Refund> {
    return this.read(`/refunds/${id(refundId)}`, options);
  }
}

class SubscriptionClient extends PaymentsResource {
  /** @sdk-operation createSubscription POST /api/v1/payments/subscriptions */
  create(input: CreateSubscriptionInput, options?: WriteOptions): Promise<PaymentResource<Subscription>> {
    return this.write('/subscriptions', input, options);
  }

  /** @sdk-operation getSubscription GET /api/v1/payments/subscriptions/{subscriptionId} */
  get(subscriptionId: string, options?: RequestOptions): Promise<Subscription> {
    return this.read(`/subscriptions/${id(subscriptionId)}`, options);
  }

  /** @sdk-operation cancelSubscription POST /api/v1/payments/subscriptions/{subscriptionId}/cancel */
  cancel(subscriptionId: string, input?: { reason?: string }, options?: WriteOptions): Promise<PaymentResource<Subscription>> {
    return this.write(`/subscriptions/${id(subscriptionId)}/cancel`, input ?? {}, options);
  }

  /** @sdk-operation listSubscriptionInvoices GET /api/v1/payments/subscriptions/{subscriptionId}/invoices */
  listInvoices(subscriptionId: string, options?: RequestOptions): Promise<Invoice[]> {
    return this.read(`/subscriptions/${id(subscriptionId)}/invoices`, options);
  }
}

class InvoiceClient extends PaymentsResource {
  /** @sdk-operation getInvoice GET /api/v1/payments/invoices/{invoiceId} */
  get(invoiceId: string, options?: RequestOptions): Promise<Invoice> {
    return this.read(`/invoices/${id(invoiceId)}`, options);
  }
}

class PaymentRecordsClient extends PaymentsResource {
  /**
   * One page of records, newest first; pass the returned nextCursor for the next page.
   * @sdk-operation listPaymentRecords GET /api/v1/payments/records
   */
  list(filters: ListPaymentRecordsOptions = {}, options?: RequestOptions): Promise<PaymentRecordPage> {
    return this.read('/records', options, { ...filters });
  }

  /** Every matching record, fetching pages as you iterate: `for await (const record of records.listAll())`. */
  async *listAll(filters: Omit<ListPaymentRecordsOptions, 'cursor'> = {}, options?: RequestOptions): AsyncGenerator<PaymentRecord, void, undefined> {
    let cursor: string | undefined;
    do {
      const page = await this.list({ ...filters, ...(cursor ? { cursor } : {}) }, options);
      yield* page.records;
      cursor = page.nextCursor;
    } while (cursor);
  }
}

class PricingClient extends PaymentsResource {
  /** @sdk-operation quotePayment POST /api/v1/payments/quote */
  quote(input:QuoteInput,options?:WriteOptions):Promise<PaymentQuote>{
    return this.transport.request({path:'/api/v1/payments/quote',method:'POST',body:input,write:true,idempotencyKey:options?.idempotencyKey,options});
  }
  compareMethods(input:Omit<QuoteInput,'paymentMethod'>,options?:WriteOptions){return this.quote(input,options);}
  async getAvailableMethods(input:QuoteInput,options?:WriteOptions){
    return (await this.quote(input,options)).quotes.filter(q=>q.viable).map(q=>q.method);
  }
  async getPolicy(options?:WriteOptions){return (await this.quote({amount:{amountMinor:10000,currency:'PHP'}},options)).policy;}
}
type EarningsSummary = { model:'legacy'|'marketplace'|'direct'|'split'; beneficiary:{payeeId:string;valid:boolean}|null; currency:'PHP'; marketplace:boolean; pending:string; earned:string; available:string; reserved:string; withdrawn:string; nextAvailability:string|null };
type SettlementRecord = {model:string;platformFee:string;payeeTotal:string;projectCommission:string;refunded:string;disputed:string;reserved:string;paymentId:string;gross:string;earnings:string;status:'pending'|'review'|'settled';availableAt:string|null;expectedDepositAt:string|null;settledAt:string|null;createdAt:string;processing:string|null};
type WithdrawalRecord = {reviewStatus:'requested'|'approved'|'rejected';requestId:string;payeeId:string;allocationId:string;amount:string;status:string;payoutId:string|null;createdAt:string};
type FinancePage<T> = {records:T[];nextCursor?:string};
class FinanceClient extends PaymentsResource {
  withdrawalEligibility(payeeId:string,options?:RequestOptions) {
    return this.read<{
      payeeId:string;kind:'merchant'|'project';currency:'PHP';minimumGross:number;minimumNet:number;
      transferFee:number;recipientFee:number;remainingDailyCap:number;available:string;reason:string|null;
      weekly:{weekday:number;hour:number;minimumGross:number}|null;
    }>('/withdrawal-eligibility/'+encodeURIComponent(payeeId),options);
  }
  payeeWithdrawals(cursor?:string,options?:RequestOptions) {
    return this.read<FinancePage<Omit<WithdrawalRecord,'allocationId'|'createdAt'|'reviewStatus'|'status'> & {expiresAt:string;sponsored:boolean;status:'requested'|'approved'|'rejected'|'expired'|'draft'|'submitting'|'pending'|'unknown'|'needs_review'|'paid'|'failed'}>>('/payee-withdrawals',options,{cursor});
  }
  requestPayeeWithdrawal(input:{requestId:string;payeeId:string;amount:number},options?:WriteOptions):Promise<{requestId:string}> {
    return this.transport.request({path:'/api/v1/payments/payee-withdrawals',method:'POST',body:input,write:true,
      idempotencyKey:options?.idempotencyKey ?? input.requestId,options});
  }
  getEarnings(options?:RequestOptions) {return this.read<EarningsSummary>('/earnings',options);}
  listEarnings(cursor?:string,options?:RequestOptions) {return this.read<FinancePage<SettlementRecord>>('/earnings/transactions',options,{cursor});}
  settlementStatus(cursor?:string,options?:RequestOptions) {return this.read<FinancePage<SettlementRecord>>('/settlements',options,{cursor});}
  withdrawals(cursor?:string,options?:RequestOptions) {return this.read<FinancePage<WithdrawalRecord>>('/earnings/withdrawals',options,{cursor});}
  requestWithdrawal(input:{requestId:string;payeeId:string;amount:number},options?:WriteOptions):Promise<{requestId:string;allocationId:string}> {
    return this.transport.request({path:'/api/v1/payments/earnings/withdrawals',method:'POST',body:input,write:true,
      idempotencyKey:options?.idempotencyKey ?? input.requestId,options});
  }
  /** @sdk-operation getFinanceReport POST /api/v1/payments/finance/report */
  getStatement(month:string,paymentId?:string,options?:WriteOptions):Promise<FinanceReport>{
    return this.transport.request({path:'/api/v1/payments/finance/report',method:'POST',body:{month,paymentId},write:true,idempotencyKey:options?.idempotencyKey,options});
  }
  async getBalance(){return (await this.getStatement(new Date().toISOString().slice(0,7))).balance;}
  async getTransactionBreakdown(month:string,paymentId:string){return (await this.getStatement(month,paymentId)).entries;}
  async listSettlements(month:string){return (await this.getStatement(month)).entries.filter(e=>e.kind==='settlement');}
}

class PaymentCapabilitiesClient extends PaymentsResource {
  /** @sdk-operation getPaymentCapabilities GET /api/v1/payments/capabilities */
  get(options?: RequestOptions): Promise<PaymentCapabilities> {
    return this.read('/capabilities', options);
  }
}

class PayeeClient extends PaymentsResource {
  /**
   * Starts or resumes payee wallet onboarding.
   * A test pilot, not available in live yet; turn it on for the test project in the console. While it is off, this throws an
   * ApiCenterError with status 503 and code PAYEE_ONBOARDING_DISABLED.
   * @sdk-operation startPayeeOnboarding POST /api/v1/payments/payees/{payeeId}/onboarding
   */
  startOnboarding(payeeId: string, details: PayeeOnboardingInput, options?: WriteOptions): Promise<PaymentResource<PayeeOnboarding>> {
    return this.write(`/payees/${id(payeeId)}/onboarding`, details, options);
  }

  /** @sdk-operation getPayeeOnboarding GET /api/v1/payments/payees/{payeeId}/onboarding */
  getOnboarding(payeeId: string, options?: RequestOptions): Promise<PayeeOnboarding> {
    return this.read(`/payees/${id(payeeId)}/onboarding`, options);
  }

  /**
   * Issues a fresh hosted verification link.
   * A test pilot, not available in live yet; turn it on for the test project in the console. While it is off, this throws an
   * ApiCenterError with status 503 and code PAYEE_ONBOARDING_DISABLED.
   * @sdk-operation reissuePayeeOnboardingLink POST /api/v1/payments/payees/{payeeId}/onboarding/verification-link
   */
  reissueOnboardingLink(payeeId: string, options?: WriteOptions): Promise<PaymentResource<PayeeOnboarding>> {
    return this.write(`/payees/${id(payeeId)}/onboarding/verification-link`, {}, options);
  }

  /**
   * Requests wallet activation after identity verification.
   * A test pilot, not available in live yet; turn it on for the test project in the console. While it is off, this throws an
   * ApiCenterError with status 503 and code PAYEE_ONBOARDING_DISABLED.
   * @sdk-operation activatePayeeOnboarding POST /api/v1/payments/payees/{payeeId}/onboarding/activate
   */
  activateOnboarding(payeeId: string, options?: WriteOptions): Promise<PaymentResource<PayeeOnboarding>> {
    return this.write(`/payees/${id(payeeId)}/onboarding/activate`, {}, options);
  }

  /**
   * Registers a payee. Creating the same externalRef again returns the existing payee.
   * @sdk-operation createPayee POST /api/v1/payments/payees
   */
  create(input: CreatePayeeInput, options?: WriteOptions): Promise<PaymentResource<Payee>> {
    return this.write('/payees', input, options);
  }

  /** @sdk-operation listPayees GET /api/v1/payments/payees */
  list(filters: ListPayeesOptions = {}, options?: RequestOptions): Promise<PayeePage> {
    return this.read('/payees', options, { ...filters });
  }

  /** @sdk-operation getPayee GET /api/v1/payments/payees/{payeeId} */
  get(payeeId: string, options?: RequestOptions): Promise<PayeeDetail> {
    return this.read(`/payees/${id(payeeId)}`, options);
  }

  /**
   * Sets where the payee is paid. A new destination holds payouts to the payee for 24 hours;
   * sending the same destination again does not restart the hold.
   * @sdk-operation setPayeeDestination PUT /api/v1/payments/payees/{payeeId}/destination
   */
  setDestination(payeeId: string, destination: PayoutDestination, options?: WriteOptions): Promise<PaymentResource<Payee>> {
    return this.write(`/payees/${id(payeeId)}/destination`, destination, options, 'PUT');
  }

  /** @sdk-operation recordPayeeVerification PUT /api/v1/payments/payees/{payeeId}/verification */
  recordVerification(payeeId: string, verification: RecordPayeeVerificationInput, options?: WriteOptions): Promise<PaymentResource<Payee>> {
    return this.write(`/payees/${id(payeeId)}/verification`, verification, options, 'PUT');
  }

  /**
   * Pays the payee's released earnings now, within the daily cash-out cap. A refusal is an
   * ApiCenterError with status 409 and a code such as DAILY_CAP_REACHED, IN_SETTLEMENT, DESTINATION_HOLD or PAYOUTS_PAUSED.
   * Works in test; not available in live yet, where it is refused with PAYOUTS_LIVE_DISABLED. Without a payout wallet
   * it is refused with WALLET_NOT_CONFIGURED. Allocations and earnings are recorded meanwhile.
   * @sdk-operation cashOutPayee POST /api/v1/payments/payees/{payeeId}/cash-out
   */
  cashOut(payeeId: string, options?: WriteOptions): Promise<PaymentResource<CashOutPayout>> {
    return this.write(`/payees/${id(payeeId)}/cash-out`, {}, options);
  }
}

class AllocationClient extends PaymentsResource {
  /**
   * Releases a held share so it is paid in the payee's next payout. Call it when your own completion rule is met.
   * @sdk-operation releaseAllocation POST /api/v1/payments/allocations/{allocationId}/release
   */
  release(allocationId: string, options?: WriteOptions): Promise<PaymentResource<Allocation>> {
    return this.write(`/allocations/${id(allocationId)}/release`, {}, options);
  }

  /** @sdk-operation cancelAllocation POST /api/v1/payments/allocations/{allocationId}/cancel */
  cancel(allocationId: string, options?: WriteOptions): Promise<PaymentResource<Allocation>> {
    return this.write(`/allocations/${id(allocationId)}/cancel`, {}, options);
  }
}

class PayoutClient extends PaymentsResource {
  /** @sdk-operation listPayouts GET /api/v1/payments/payouts */
  list(filters: ListPayoutsOptions = {}, options?: RequestOptions): Promise<PayoutPage> {
    return this.read('/payouts', options, { ...filters });
  }

  /** @sdk-operation getPayout GET /api/v1/payments/payouts/{payoutId} */
  get(payoutId: string, options?: RequestOptions): Promise<Payout> {
    return this.read(`/payouts/${id(payoutId)}`, options);
  }
}

export class PaymentsNamespace {
  readonly checkouts: CheckoutClient;
  readonly intents: IntentClient;
  readonly customers: CustomerClient;
  readonly plans: PlanClient;
  readonly paymentLinks: PaymentLinkClient;
  readonly refunds: RefundClient;
  readonly subscriptions: SubscriptionClient;
  readonly invoices: InvoiceClient;
  readonly pricing: PricingClient;
  readonly finance: FinanceClient;
  readonly records: PaymentRecordsClient;
  readonly capabilities: PaymentCapabilitiesClient;
  readonly payees: PayeeClient;
  readonly allocations: AllocationClient;
  readonly payouts: PayoutClient;

  constructor(transport: ApiCenterTransport) {
    this.checkouts = new CheckoutClient(transport);
    this.intents = new IntentClient(transport);
    this.customers = new CustomerClient(transport);
    this.plans = new PlanClient(transport);
    this.paymentLinks = new PaymentLinkClient(transport);
    this.refunds = new RefundClient(transport);
    this.subscriptions = new SubscriptionClient(transport);
    this.invoices = new InvoiceClient(transport);
    this.pricing=new PricingClient(transport);
    this.finance=new FinanceClient(transport);
    this.records = new PaymentRecordsClient(transport);
    this.capabilities = new PaymentCapabilitiesClient(transport);
    this.payees = new PayeeClient(transport);
    this.allocations = new AllocationClient(transport);
    this.payouts = new PayoutClient(transport);
  }
}
