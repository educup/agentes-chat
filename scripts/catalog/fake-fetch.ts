/** For the reports' tests: answers like the picture site, and keeps every call. */
type Call = { method: string; url: string; body: unknown };
export function fakeFetch(routes: Record<string, (body: unknown) => unknown>) {
  const calls: Call[] = [];
  const fetch = async (url: string, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const raw = init?.body;
    const body = typeof raw === "string" ? JSON.parse(raw) : raw;
    calls.push({ method, url, body });
    const path = new URL(url).pathname;
    const route = Object.entries(routes).find(([k]) => {
      const [m, p] = k.split(" ");
      return m === method && new RegExp(`^${p}$`).test(path);
    });
    if (!route) return new Response(`no route ${method} ${path}`, { status: 404 });
    const answer = route[1](body);
    if (answer instanceof Response) return answer;
    return new Response(answer === undefined ? "" : JSON.stringify(answer), { status: 200 });
  };
  return { fetch, calls };
}
