import { expect, test } from "bun:test";
import { setupDom } from "@agenteschat/ui/testing/dom";

setupDom();

import { type ApiClient, ApiProvider, keys, useAnalyticsPerson } from "@agenteschat/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";

test("the device's snapshot of me decides nothing about analytics: only the server's answer does", async () => {
  const { promise, resolve } = Promise.withResolvers<unknown>();
  const api = { account: { me: () => promise } } as unknown as ApiClient;
  const qc = new QueryClient();
  // Saved yesterday, where nobody is asked first.
  qc.setQueryData(keys.me, { user: { id: "u1", productAnalytics: true } } as never, {
    updatedAt: Date.now() - 86_400_000,
  });
  const { result, unmount } = renderHook(() => useAnalyticsPerson(), {
    wrapper: ({ children }) => (
      <QueryClientProvider client={qc}>
        <ApiProvider client={api}>{children}</ApiProvider>
      </QueryClientProvider>
    ),
  });
  await waitFor(() => expect(qc.isFetching({ queryKey: keys.me })).toBe(1));
  expect(result.current.personId).toBeUndefined();
  resolve({ user: { id: "u1", productAnalytics: false, productAnalyticsAsk: true } });
  await waitFor(() => expect(result.current).toEqual({ personId: "u1", allows: false, unasked: true }));
  qc.setQueryData(keys.me, null);
  await waitFor(() => expect(result.current.personId).toBeNull());
  unmount();
  qc.clear();
});
