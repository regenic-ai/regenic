import { extensionProxyTarget } from "./extension-protocol.ts";

export interface KernelPageTarget {
  origin: string;
  pageProxy: string;
  id: string;
  key: string | null;
}

/** The page never sends kernel credentials; its scheme origin would also fail the kernel CORS check. */
const DROP_REQUEST = new Set([
  "content-length",
  "host",
  "origin",
  "x-regenic-live-key",
  "x-regenic-page-secret",
  "x-regenic-personal-key",
  "x-regenic-plugin-token",
]);

/** fetch already decoded the body and owns the framing. */
const DROP_RESPONSE = new Set(["connection", "content-encoding", "content-length", "keep-alive", "set-cookie", "transfer-encoding"]);

const NO_BODY = new Set([101, 204, 205, 304]);

/** Answer one `regenic-plugin://` request from the kernel page proxy. */
export async function forwardKernelPage(
  request: Request,
  target: KernelPageTarget,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const url = extensionProxyTarget(target.origin, target.pageProxy, target.id, request.url);
  if (!url) return new Response(null, { status: 404 });
  const headers = new Headers();
  request.headers.forEach((value, name) => {
    if (!DROP_REQUEST.has(name.toLowerCase())) headers.set(name, value);
  });
  if (target.key) headers.set("x-regenic-personal-key", target.key);
  const method = request.method.toUpperCase();
  const body = method === "GET" || method === "HEAD" ? null : request.body;
  let answer: Response;
  try {
    answer = await fetchImpl(url, {
      method,
      headers,
      redirect: "manual",
      signal: request.signal,
      ...(body ? { body, duplex: "half" } : {}),
    } as RequestInit);
  } catch {
    return new Response(null, { status: 502 });
  }
  const out = new Headers();
  answer.headers.forEach((value, name) => {
    if (!DROP_RESPONSE.has(name.toLowerCase())) out.set(name, value);
  });
  for (const cookie of answer.headers.getSetCookie?.() ?? []) out.append("set-cookie", cookie);
  return new Response(NO_BODY.has(answer.status) ? null : answer.body, {
    status: answer.status,
    statusText: answer.statusText,
    headers: out,
  });
}

/** Main-process read of a kernel-hosted page, such as a recipe summary. */
export async function fetchKernelPage(
  target: KernelPageTarget,
  path: string,
  options: { signal?: AbortSignal; fetchImpl?: typeof fetch } = {},
): Promise<{ status: number; body: string }> {
  const base = target.origin.replace(/\/+$/, "");
  const url = `${base}${target.pageProxy.replace(/\/+$/, "")}/${encodeURIComponent(target.id)}/page${path}`;
  const response = await (options.fetchImpl ?? fetch)(url, {
    headers: target.key ? { "x-regenic-personal-key": target.key } : {},
    signal: options.signal,
  });
  return { status: response.status, body: await response.text() };
}
