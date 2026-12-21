import {
  type ApiFromModules,
  type ArgsAndOptions,
  actionGeneric,
  cronJobs,
  type DefaultFunctionArgs,
  type FilterApi,
  type FunctionArgs,
  type FunctionReference,
  type FunctionReferenceFromExport,
  type FunctionReturnType,
  type FunctionVisibility,
  internalActionGeneric,
  internalMutationGeneric,
  internalQueryGeneric,
  mutationGeneric,
  queryGeneric,
} from 'convex/server';
import type { GenericId } from 'convex/values';
import { expectTypeOf, test } from 'vitest';
import * as z from 'zod';
import {
  type CRPCWireDate,
  type DecodeWireDate,
  decodeWire,
  type EncodeWireDate,
  encodeWire,
} from '../crpc/transformer';
import { createApiLeaf, createGeneratedFunctionReference } from './api-entry';
import { initCRPC } from './builder';
import {
  createGenericCallerFactory,
  typedProcedureResolver,
} from './procedure-caller';

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

const jsonValueSchema: z.ZodType<JsonValue, JsonValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number(),
    z.boolean(),
    z.null(),
    z.array(jsonValueSchema),
    z.record(z.string(), jsonValueSchema),
  ])
);

const createTestBuilder = () =>
  initCRPC.create({
    action: actionGeneric,
    internalAction: internalActionGeneric,
    internalMutation: internalMutationGeneric,
    internalQuery: internalQueryGeneric,
    mutation: mutationGeneric,
    query: queryGeneric,
  } as any);

test('output transforms encode wire Dates on Registered* exports and decode Dates on cRPC API leaves', () => {
  const c = createTestBuilder();
  const output = z.string().transform((value) => new Date(value));

  const queryFn = c.query
    .output(output)
    .query(async () => '2024-01-01T00:00:00.000Z');
  const mutationFn = c.mutation
    .output(output)
    .mutation(async () => '2024-01-01T00:00:00.000Z');
  const actionFn = c.action
    .output(output)
    .action(async () => '2024-01-01T00:00:00.000Z');

  expectTypeOf<
    FunctionReturnType<FunctionReferenceFromExport<typeof queryFn>>
  >().toEqualTypeOf<CRPCWireDate>();
  expectTypeOf<
    FunctionReturnType<FunctionReferenceFromExport<typeof mutationFn>>
  >().toEqualTypeOf<CRPCWireDate>();
  expectTypeOf<
    FunctionReturnType<FunctionReferenceFromExport<typeof actionFn>>
  >().toEqualTypeOf<CRPCWireDate>();

  const queryLeaf = createApiLeaf<'query', typeof queryFn>(
    createGeneratedFunctionReference<'query', 'public', typeof queryFn>(
      'test:queryFn'
    ),
    { type: 'query' }
  );
  const mutationRef = createGeneratedFunctionReference<
    'mutation',
    'public',
    typeof mutationFn
  >('test:mutationFn');
  const actionRef = createGeneratedFunctionReference<
    'action',
    'public',
    typeof actionFn
  >('test:actionFn');

  expectTypeOf<
    FunctionReturnType<typeof queryLeaf.functionRef>
  >().toEqualTypeOf<Date>();
  expectTypeOf<FunctionReturnType<typeof mutationRef>>().toEqualTypeOf<Date>();
  expectTypeOf<FunctionReturnType<typeof actionRef>>().toEqualTypeOf<Date>();
});

test('dynamic ApiFromModules and FilterApi infer exact public and internal cRPC references', () => {
  const c = createTestBuilder();

  const publicQuery = c.query
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => ({ id: input.id }));

  const forDispatch = c.query
    .internal()
    .input(z.object({ jobIds: z.array(z.string()) }))
    .output(z.array(z.string()))
    .query(async ({ input }) => input.jobIds);

  const recursiveJson = c.query
    .internal()
    .input(z.object({ payload: jsonValueSchema }))
    .output(jsonValueSchema)
    .query(async ({ input }) => input.payload);

  const inferredRichReturn = c.query
    .internal()
    .input(z.object({ id: z.string() }))
    .query(async ({ input }) => ({
      id: input.id,
      docId: input.id as GenericId<'jobs'>,
      bytes: new ArrayBuffer(4),
      at: new Date(),
    }));

  const withDefaults = c.mutation
    .internal()
    .input(
      z.object({
        batchSize: z.number().default(100),
        tag: z.string(),
      })
    )
    .mutation(async ({ input }) => input.batchSize);

  const noInputVoid = c.mutation.internal().mutation(async () => {});

  const stackedInput = c.mutation
    .internal()
    .input(z.object({ a: z.string(), b: z.number() }))
    .input(z.object({ b: z.boolean(), c: z.string().optional() }))
    .mutation(async ({ input }) => input);

  const paginatedWithDates = c.query
    .internal()
    .input(z.object({ teamId: z.string() }))
    .paginated({
      limit: 20,
      item: z.object({ id: z.string(), createdAt: z.date() }),
    })
    .query(async () => ({
      continueCursor: null,
      isDone: true,
      page: [],
    }));

  const scheduleReminder = c.mutation
    .internal()
    .input(
      z.object({
        kind: z.enum(['email', 'sms']),
        status: z.literal('pending'),
        tags: z.array(z.enum(['urgent', 'normal'])),
        runAt: z.date(),
      })
    )
    .output(
      z.object({
        kind: z.enum(['email', 'sms']),
        scheduledFor: z.date(),
      })
    )
    .mutation(async ({ input }) => ({
      kind: input.kind,
      scheduledFor: input.runAt,
    }));

  const defaultExport = c.action
    .internal()
    .input(z.object({ force: z.boolean() }))
    .output(z.object({ ok: z.boolean() }))
    .action(async () => ({ ok: true }));

  const queueModule = {
    publicQuery,
    forDispatch,
    recursiveJson,
    inferredRichReturn,
    withDefaults,
    noInputVoid,
    stackedInput,
    paginatedWithDates,
    scheduleReminder,
    default: defaultExport,
  };

  type FullApi = ApiFromModules<{ 'jobs/queue': typeof queueModule }>;
  type PublicApi = FilterApi<FullApi, FunctionReference<any, 'public'>>;
  type InternalApi = FilterApi<FullApi, FunctionReference<any, 'internal'>>;

  expectTypeOf<
    keyof PublicApi['jobs']['queue']
  >().toEqualTypeOf<'publicQuery'>();
  expectTypeOf<keyof InternalApi['jobs']['queue']>().toEqualTypeOf<
    | 'forDispatch'
    | 'recursiveJson'
    | 'inferredRichReturn'
    | 'withDefaults'
    | 'noInputVoid'
    | 'stackedInput'
    | 'paginatedWithDates'
    | 'scheduleReminder'
    | 'default'
  >();

  expectTypeOf<
    FunctionArgs<InternalApi['jobs']['queue']['forDispatch']>
  >().toEqualTypeOf<{ jobIds: string[] }>();
  expectTypeOf<
    FunctionReturnType<InternalApi['jobs']['queue']['forDispatch']>
  >().toEqualTypeOf<string[]>();

  expectTypeOf<
    FunctionArgs<InternalApi['jobs']['queue']['recursiveJson']>
  >().toEqualTypeOf<{ payload: JsonValue }>();
  expectTypeOf<
    FunctionReturnType<InternalApi['jobs']['queue']['recursiveJson']>
  >().toEqualTypeOf<JsonValue>();

  expectTypeOf<
    FunctionReturnType<InternalApi['jobs']['queue']['inferredRichReturn']>
  >().toEqualTypeOf<{
    id: string;
    docId: GenericId<'jobs'>;
    bytes: ArrayBuffer;
    at: CRPCWireDate;
  }>();

  expectTypeOf<
    FunctionArgs<InternalApi['jobs']['queue']['withDefaults']>
  >().toEqualTypeOf<{ batchSize?: number; tag: string }>();

  expectTypeOf<
    FunctionReturnType<InternalApi['jobs']['queue']['noInputVoid']>
  >().toEqualTypeOf<null>();

  expectTypeOf<
    FunctionArgs<InternalApi['jobs']['queue']['stackedInput']>
  >().toEqualTypeOf<{ a: string; b: boolean; c?: string }>();

  expectTypeOf<
    FunctionReturnType<
      InternalApi['jobs']['queue']['paginatedWithDates']
    >['page']
  >().toEqualTypeOf<Array<{ id: string; createdAt: CRPCWireDate }>>();

  expectTypeOf<
    FunctionArgs<InternalApi['jobs']['queue']['default']>
  >().toEqualTypeOf<{ force: boolean }>();

  // Verify cronJobs, Workflow-shaped step.runQuery, Workpool-shaped enqueueMutation,
  // and compile-time wire-Date enforcement with inline encodeWire/decodeWire.
  declare const internal: InternalApi;
  declare const step: {
    runQuery<Q extends FunctionReference<'query', FunctionVisibility>>(
      query: Q,
      ...args: ArgsAndOptions<Q, { name?: string }>
    ): Promise<FunctionReturnType<Q>>;
    runMutation<M extends FunctionReference<'mutation', FunctionVisibility>>(
      mutation: M,
      ...args: ArgsAndOptions<M, { name?: string }>
    ): Promise<FunctionReturnType<M>>;
  };
  declare const pool: {
    enqueueMutation<Args extends DefaultFunctionArgs, ReturnType>(
      fn: FunctionReference<
        'mutation',
        FunctionVisibility,
        Args,
        NoInfer<ReturnType>
      >,
      fnArgs: Args
    ): Promise<string>;
  };

  const checkConsumers = async () => {
    const crons = cronJobs();
    crons.interval(
      'dispatch',
      { minutes: 5 },
      internal.jobs.queue.withDefaults,
      { tag: 'daily' }
    );
    crons.interval(
      'reminder',
      { minutes: 5 },
      internal.jobs.queue.scheduleReminder,
      encodeWire({
        kind: 'email',
        status: 'pending',
        tags: ['urgent'],
        runAt: new Date(),
      })
    );

    const ids = await step.runQuery(internal.jobs.queue.forDispatch, {
      jobIds: ['1'],
    });
    expectTypeOf(ids).toEqualTypeOf<string[]>();

    const payload = await step.runQuery(internal.jobs.queue.recursiveJson, {
      payload: { nested: [1, null, true] },
    });
    expectTypeOf(payload).toEqualTypeOf<JsonValue>();

    await pool.enqueueMutation(internal.jobs.queue.withDefaults, { tag: 'x' });
    await pool.enqueueMutation(internal.jobs.queue.noInputVoid, {});

    await step.runMutation(internal.jobs.queue.scheduleReminder, {
      kind: 'email',
      status: 'pending',
      tags: ['urgent'],
      // @ts-expect-error raw Date is rejected on raw FunctionReference calls
      runAt: new Date(),
    });

    const wireRes = await step.runMutation(
      internal.jobs.queue.scheduleReminder,
      encodeWire({
        kind: 'email',
        status: 'pending',
        tags: ['urgent'],
        runAt: new Date(),
      })
    );
    // @ts-expect-error raw FunctionReference output carries CRPCWireDate, not Date
    wireRes.scheduledFor.toISOString();

    const decoded = decodeWire(wireRes);
    expectTypeOf(decoded).toEqualTypeOf<{
      kind: 'email' | 'sms';
      scheduledFor: Date;
    }>();

    // Direct async Registered* resolvers and typedProcedureResolver both preserve
    // decoded Date args/outputs in createGenericCallerFactory.
    type QCtx = { db: 'q' };
    type MCtx = { db: 'm'; runMutation: () => Promise<void> };
    const reg = {
      'direct.reminder': ['mutation', async () => scheduleReminder],
      'typed.reminder': [
        'mutation',
        typedProcedureResolver(
          internal.jobs.queue.scheduleReminder,
          async () => scheduleReminder
        ),
      ],
    } as const;
    const caller = createGenericCallerFactory<QCtx, MCtx, typeof reg>(reg)(
      {} as MCtx
    );
    expectTypeOf<Parameters<typeof caller.direct.reminder>[0]>().toEqualTypeOf<{
      kind: 'email' | 'sms';
      status: 'pending';
      tags: ('urgent' | 'normal')[];
      runAt: Date;
    }>();
    expectTypeOf<
      Awaited<ReturnType<typeof caller.direct.reminder>>
    >().toEqualTypeOf<{
      kind: 'email' | 'sms';
      scheduledFor: Date;
    }>();
    expectTypeOf<Parameters<typeof caller.typed.reminder>[0]>().toEqualTypeOf<{
      kind: 'email' | 'sms';
      status: 'pending';
      tags: ('urgent' | 'normal')[];
      runAt: Date;
    }>();
    expectTypeOf<
      Awaited<ReturnType<typeof caller.typed.reminder>>
    >().toEqualTypeOf<{
      kind: 'email' | 'sms';
      scheduledFor: Date;
    }>();

    // Variadic tuples and extra-key objects stay honest under EncodeWireDate/DecodeWireDate.
    expectTypeOf<EncodeWireDate<[Date, ...string[]]>>().toEqualTypeOf<
      [CRPCWireDate, ...string[]]
    >();
    expectTypeOf<DecodeWireDate<[CRPCWireDate, ...string[]]>>().toEqualTypeOf<
      [Date, ...string[]]
    >();
    expectTypeOf<
      DecodeWireDate<{ __crpc: 1; t: '$date'; v: number; extra: string }>
    >().toEqualTypeOf<{ __crpc: 1; t: '$date'; v: number; extra: string }>();
  };
  void checkConsumers;
});
