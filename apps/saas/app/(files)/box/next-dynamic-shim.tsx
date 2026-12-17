/**
 * `next/dynamic` for the box bundle (scripts/build-box-files.mjs aliases the import here). The
 * explorer loads its two editors lazily; outside Next the same thing is `React.lazy` + Suspense,
 * and esbuild splits each into its own chunk.
 */
import { lazy, Suspense, type ComponentType, type ReactNode } from "react";

export default function dynamic<P extends object>(
  load: () => Promise<ComponentType<P>>,
  opts: { loading?: () => ReactNode; ssr?: boolean } = {},
): ComponentType<P> {
  const Lazy = lazy(async () => ({ default: await load() }));
  const Fallback = opts.loading;
  return function Dynamic(props: P) {
    return (
      <Suspense fallback={Fallback ? <Fallback /> : null}>
        <Lazy {...props} />
      </Suspense>
    );
  };
}
