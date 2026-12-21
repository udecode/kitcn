import type {
  DefaultFunctionArgs,
  FunctionReference,
  RegisteredAction,
  RegisteredMutation,
  RegisteredQuery,
} from 'convex/server';
import { getFunctionName, makeFunctionReference } from 'convex/server';
import type { DecodeWireDate } from '../crpc/transformer';

type ApiFunctionType = 'query' | 'mutation' | 'action';
type GeneratedFunctionVisibility = 'public' | 'internal';

type RawArgsFromExport<TExport> =
  TExport extends FunctionReference<any, any, infer TArgs, any>
    ? TArgs
    : TExport extends RegisteredQuery<any, infer TArgs, any>
      ? TArgs
      : TExport extends RegisteredMutation<any, infer TArgs, any>
        ? TArgs
        : TExport extends RegisteredAction<any, infer TArgs, any>
          ? TArgs
          : never;

type RawReturnFromExport<TExport> =
  TExport extends FunctionReference<any, any, any, infer TReturn>
    ? Awaited<TReturn>
    : TExport extends RegisteredQuery<any, any, infer TReturn>
      ? Awaited<TReturn>
      : TExport extends RegisteredMutation<any, any, infer TReturn>
        ? Awaited<TReturn>
        : TExport extends RegisteredAction<any, any, infer TReturn>
          ? Awaited<TReturn>
          : never;

type InferArgsFromExport<TExport> = DecodeWireDate<RawArgsFromExport<TExport>>;

type InferReturnFromExport<TExport> = DecodeWireDate<
  RawReturnFromExport<TExport>
>;

type CoerceArgs<TArgs> = TArgs extends DefaultFunctionArgs
  ? TArgs
  : TArgs extends Record<string, any>
    ? TArgs
    : Record<string, never>;

type ApiFunctionRefFromExport<
  TType extends ApiFunctionType,
  TExport,
> = FunctionReference<
  TType,
  'public',
  CoerceArgs<InferArgsFromExport<TExport>>,
  InferReturnFromExport<TExport>
>;

type GeneratedFunctionRefFromExport<
  TType extends ApiFunctionType,
  TVisibility extends GeneratedFunctionVisibility,
  TExport,
> = FunctionReference<
  TType,
  TVisibility,
  CoerceArgs<InferArgsFromExport<TExport>>,
  InferReturnFromExport<TExport>
>;

type ApiFunctionLeafMeta = {
  type: ApiFunctionType;
  auth?: 'required' | 'optional';
  [key: string]: unknown;
};

type CreateApiLeafArgs<TMeta extends ApiFunctionLeafMeta> =
  | [fn: unknown, meta: TMeta]
  | [root: unknown, path: readonly string[], meta: TMeta];

export function getGeneratedValue<TValue = unknown>(
  root: unknown,
  path: readonly string[]
): TValue {
  let current: any = root;

  for (let index = 0; index < path.length; index += 1) {
    const segment = path[index]!;
    if (typeof current !== 'object' || current === null) {
      throw new Error(`[kitcn] Invalid generated path: ${path.join('.')}`);
    }

    const directValue = current[segment];
    if (directValue !== undefined) {
      current = directValue;
      continue;
    }

    let matched = false;
    for (let end = path.length - 1; end > index; end -= 1) {
      const collapsedSegment = path.slice(index, end + 1).join('/');
      const collapsedValue = current[collapsedSegment];
      if (collapsedValue === undefined) {
        continue;
      }
      current = collapsedValue;
      index = end;
      matched = true;
      break;
    }

    if (!matched) {
      throw new Error(`[kitcn] Invalid generated path: ${path.join('.')}`);
    }
  }

  return current as TValue;
}

/**
 * Build a generated API leaf from a Convex FunctionReference name.
 * Returns a plain FunctionReference-compatible object with attached cRPC metadata.
 */
export function createApiLeaf<
  TType extends ApiFunctionType,
  TExport,
  TMeta extends ApiFunctionLeafMeta = ApiFunctionLeafMeta,
>(
  ...args: CreateApiLeafArgs<TMeta>
): ApiFunctionRefFromExport<TType, TExport> &
  TMeta & {
    functionRef: ApiFunctionRefFromExport<TType, TExport>;
  } {
  const [fnOrRoot, pathOrMeta, maybeMeta] = args as [
    unknown,
    readonly string[] | TMeta,
    TMeta?,
  ];
  const meta = (maybeMeta ?? pathOrMeta) as TMeta;
  const fn = Array.isArray(pathOrMeta)
    ? getGeneratedValue(fnOrRoot, pathOrMeta)
    : fnOrRoot;
  const functionRef = makeFunctionReference<
    TType,
    CoerceArgs<InferArgsFromExport<TExport>>,
    InferReturnFromExport<TExport>
  >(
    getFunctionName(
      fn as unknown as FunctionReference<'query' | 'mutation' | 'action'>
    )
  ) as ApiFunctionRefFromExport<TType, TExport>;

  return Object.assign(functionRef, meta, {
    functionRef,
  });
}

export function createGeneratedFunctionReference<
  TType extends ApiFunctionType,
  TVisibility extends GeneratedFunctionVisibility,
  TExport,
>(name: string): GeneratedFunctionRefFromExport<TType, TVisibility, TExport> {
  return makeFunctionReference<
    TType,
    CoerceArgs<InferArgsFromExport<TExport>>,
    InferReturnFromExport<TExport>
  >(name) as GeneratedFunctionRefFromExport<TType, TVisibility, TExport>;
}
