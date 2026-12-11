import { merchantBindingSchema } from "../model/payments-merchant";
import { call, org } from "./http";

export const paymentsMerchant = {
  binding: (organizationId: string) => call(merchantBindingSchema, `${org(organizationId)}/payments/merchant-binding`),
};

export const paymentsMerchantKey = (organizationId: string) => ["cp", organizationId, "payments-merchant"] as const;
