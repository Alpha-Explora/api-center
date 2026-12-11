/**
 * A value read before it is validated: a PayMongo answer or webhook body, a caller's request body, or a pg
 * query row. The payment code reads these with optional chaining and checks each field where it uses it
 * (`typeof x?.id === 'string'`), so the value itself stays untyped. Naming it keeps that boundary visible
 * and searchable; new code should parse into a declared type instead of widening this.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the one sanctioned untyped boundary type, see above
export type Unchecked = any;
