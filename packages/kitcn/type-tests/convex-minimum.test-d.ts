import {
  type ApiFromModules,
  cronJobs,
  type FilterApi,
  type FunctionArgs,
  type FunctionReference,
  type FunctionReturnType,
} from 'convex/server';
import { v } from 'convex/values';
import * as z from 'zod';
import { custom } from '../dist/orm/index.js';
import {
  type CRPCWireDate,
  decodeWire,
  encodeWire,
  initCRPC,
} from '../dist/server/index.js';

custom(v.string());

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;
type Expect<T extends true> = T;

const c = initCRPC.create();

const forDispatch = c.query
  .internal()
  .input(z.object({ jobIds: z.array(z.string()) }))
  .output(z.array(z.string()))
  .query(async ({ input }) => input.jobIds);

const withDates = c.mutation
  .internal()
  .input(z.object({ at: z.date(), kind: z.enum(['email', 'sms']) }))
  .output(z.object({ at: z.date(), kind: z.enum(['email', 'sms']) }))
  .mutation(async ({ input }) => ({ at: input.at, kind: input.kind }));

const mod = { forDispatch, withDates };

declare const fullApi: ApiFromModules<{ 'jobs/queue': typeof mod }>;
declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, 'internal'>
>;

type _dispatchArgs = Expect<
  Equal<
    FunctionArgs<typeof internal.jobs.queue.forDispatch>,
    { jobIds: string[] }
  >
>;
type _dispatchOut = Expect<
  Equal<FunctionReturnType<typeof internal.jobs.queue.forDispatch>, string[]>
>;
type _dateArgs = Expect<
  Equal<
    FunctionArgs<typeof internal.jobs.queue.withDates>,
    { at: CRPCWireDate; kind: 'email' | 'sms' }
  >
>;
type _dateOut = Expect<
  Equal<
    FunctionReturnType<typeof internal.jobs.queue.withDates>,
    { at: CRPCWireDate; kind: 'email' | 'sms' }
  >
>;

const crons = cronJobs();
crons.interval(
  'wire-date',
  { minutes: 5 },
  internal.jobs.queue.withDates,
  encodeWire({ at: new Date(), kind: 'email' })
);
crons.interval('bad-date', { minutes: 5 }, internal.jobs.queue.withDates, {
  // @ts-expect-error raw Date rejected on convex@1.42.3 and 1.51.0
  at: new Date(),
  kind: 'email',
});

const decoded = decodeWire({
  at: { __crpc: 1 as const, t: '$date' as const, v: 0 },
  kind: 'email' as const,
});
type _decoded = Expect<Equal<typeof decoded, { at: Date; kind: 'email' }>>;

const _proof: [_dispatchArgs, _dispatchOut, _dateArgs, _dateOut, _decoded] = [
  true,
  true,
  true,
  true,
  true,
];
void _proof;
