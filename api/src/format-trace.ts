/* ============================================================
   Jaeger → Product Trace Transformer (Highlights as a Tree)
   ============================================================ */

/* -------------------- Jaeger Types -------------------- */

type JaegerTag = { key: string; type: string; value: any };

type JaegerRef = {
  refType: 'CHILD_OF' | 'FOLLOWS_FROM' | string;
  traceID: string;
  spanID: string;
};

type JaegerSpan = {
  traceID: string;
  spanID: string;
  operationName: string;
  references: JaegerRef[];
  startTime: number; // unix micros
  duration: number;  // micros
  tags: JaegerTag[];
  processID: string;
};

type JaegerProcess = {
  serviceName: string;
  tags: JaegerTag[];
};

type JaegerTrace = {
  traceID: string;
  spans: JaegerSpan[];
  processes: Record<string, JaegerProcess>;
};

export type JaegerTracesResponse = {
  data: JaegerTrace[];
};

/* -------------------- Product Types -------------------- */

export type ProductSpan = {
  id: string;
  parentId: string | null;

  name: string;
  displayName: string;
  opKey: string;
  kind?: string;

  startOffsetMs: number;
  durationMs: number;

  attrs: Record<string, any>;

  http?: {
    method?: string;
    route?: string;
    target?: string;
    url?: string;
    statusCode?: number;
    host?: string;
  };

  children: ProductSpan[];
};

export type ProductHighlightNode = {
  spanId: string;
  summary: string;
  durationMs: number;
  shareOfTrace: number;
  children: ProductHighlightNode[];
};

export type ProductTrace = {
  traceId: string;
  service: string;

  method?: string;
  route?: string;
  statusCode?: number;
  url?: string;

  startTimeUnixMicros: number;
  durationMs: number;

  rootSpanId: string;
  spans: ProductSpan[]; // [root]
  highlights: ProductHighlightNode[]; // top-level highlight nodes
};

/* -------------------- Helpers -------------------- */

const microsToMs = (us: number) => us / 1000;
const round3 = (n: number) => Math.round(n * 1000) / 1000;

function tagsToAttrs(tags?: JaegerTag[]): Record<string, any> {
  const out: Record<string, any> = {};
  for (const t of tags ?? []) out[t.key] = t.value;
  return out;
}

function getParentId(span: JaegerSpan): string | null {
  const ref = span.references?.find(r => r.refType === 'CHILD_OF');
  return ref?.spanID ?? null;
}

function safeParseUrl(raw?: string): URL | null {
  if (!raw) return null;
  try {
    return new URL(raw);
  } catch {
    try {
      return new URL(`https://${raw}`);
    } catch {
      return null;
    }
  }
}

function buildDisplayName(span: ProductSpan): string {
  const a = span.attrs;

  const method = span.http?.method ?? a['http.method'];
  const urlStr = span.http?.url ?? a['http.url'];
  const target = span.http?.target ?? a['http.target'];
  const host = span.http?.host ?? a['http.host'] ?? a['net.peer.name'];
  const status = span.http?.statusCode ?? a['http.status_code'];

  if (method && (urlStr || target || host)) {
    const url = safeParseUrl(urlStr);
    const h = (url?.host || host || '').replace(/:443$|:80$/g, '');
    const path = url?.pathname || target || '';
    const base = `${method.toUpperCase()} ${h}${path ? ` ${path}` : ''}`.trim();
    return status ? `${base} → ${status}` : base;
  }

  return span.name;
}

function buildOpKey(span: ProductSpan): string {
  const a = span.attrs;

  const method = (span.http?.method ?? a['http.method'] ?? '').toUpperCase();
  const urlStr = span.http?.url ?? a['http.url'];
  const target = span.http?.target ?? a['http.target'] ?? '';
  const host = (span.http?.host ?? a['http.host'] ?? a['net.peer.name'] ?? '').toLowerCase();

  const url = safeParseUrl(urlStr);
  const h = (url?.host || host).replace(/:443$|:80$/g, '');
  const path = url?.pathname || target;

  if (method && (h || path)) return `http:${method}:${h}:${path}`;
  return `op:${span.name}`;
}

/**
 * Build highlight nodes from a span subtree.
 * Ordering rule: siblings sorted by duration desc.
 * This function NEVER produces a node outside its parent subtree.
 */
function buildHighlightNode(span: ProductSpan, traceDurationMs: number): ProductHighlightNode {
  const sortedChildren = [...span.children].sort((a, b) => b.durationMs - a.durationMs);

  return {
    spanId: span.id,
    summary: `${span.displayName} (${Math.round(span.durationMs)}ms)`,
    durationMs: round3(span.durationMs),
    shareOfTrace: round3(span.durationMs / traceDurationMs),
    children: sortedChildren.map(child => buildHighlightNode(child, traceDurationMs)),
  };
}

/**
 * Highlights = the root's direct children, sorted by duration desc,
 * where each child includes its own children (also sorted by duration desc), recursively.
 *
 * No duplicate anchors, no repeated subtrees, no “child outside parent”.
 */
function buildHighlightsFromRoot(root: ProductSpan): ProductHighlightNode[] {
  const traceDurationMs = root.durationMs;
  const topLevel = [...root.children].sort((a, b) => b.durationMs - a.durationMs);
  return topLevel.map(child => buildHighlightNode(child, traceDurationMs));
}

/* -------------------- Core Transform -------------------- */

export function transformSingleJaegerTrace(trace: JaegerTrace): ProductTrace | null {
  if (!trace.spans.length) return null;

  const nodes = new Map<string, ProductSpan>();
  const startTimes = new Map<string, number>();

  // Normalize spans
  for (const s of trace.spans) {
    const attrs = tagsToAttrs(s.tags);
    const parentId = getParentId(s);

    startTimes.set(s.spanID, s.startTime);

    const http =
      attrs['http.method'] || attrs['http.url'] || attrs['http.route']
        ? {
            method: attrs['http.method'],
            route: attrs['http.route'],
            target: attrs['http.target'],
            url: attrs['http.url'],
            statusCode: attrs['http.status_code'],
            host: attrs['http.host'],
          }
        : undefined;

    const span: ProductSpan = {
      id: s.spanID,
      parentId,
      name: s.operationName,
      displayName: '',
      opKey: '',
      kind: attrs['span.kind'],
      startOffsetMs: 0,
      durationMs: microsToMs(s.duration),
      attrs,
      http,
      children: [],
    };

    span.displayName = buildDisplayName(span);
    span.opKey = buildOpKey(span);

    nodes.set(span.id, span);
  }

  // Find root
  const roots = [...nodes.values()].filter(s => !s.parentId || !nodes.has(s.parentId));

  const root =
    roots.find(r => String(r.kind).toLowerCase() === 'server') ??
    roots.sort((a, b) => (startTimes.get(a.id) ?? 0) - (startTimes.get(b.id) ?? 0))[0];

  if (!root) return null;

  // Build tree
  for (const s of nodes.values()) {
    if (s.parentId) nodes.get(s.parentId)?.children.push(s);
  }

  // Compute start offsets & sort children chronologically for the tree view
  const rootStart = startTimes.get(root.id)!;

  const walk = (s: ProductSpan) => {
    s.startOffsetMs = microsToMs(startTimes.get(s.id)! - rootStart);

    s.children.sort(
      (a, b) =>
        a.startOffsetMs - b.startOffsetMs ||
        b.durationMs - a.durationMs
    );

    s.children.forEach(walk);
  };
  walk(root);

  // Service name
  const service =
    trace.processes?.[
      trace.spans.find(s => s.spanID === root.id)?.processID ?? ''
    ]?.serviceName ??
    trace.processes?.[trace.spans[0].processID]?.serviceName ??
    'unknown';

  // ✅ Highlights as a latency-sorted tree
  const highlights = buildHighlightsFromRoot(root);

  return {
    traceId: trace.traceID,
    service,

    method: root.http?.method,
    route: root.http?.route,
    statusCode: root.http?.statusCode,
    url: root.http?.url,

    startTimeUnixMicros: rootStart,
    durationMs: round3(root.durationMs),

    rootSpanId: root.id,
    spans: [root],
    highlights,
  };
}

/* -------------------- Multi Trace Entry -------------------- */

export function transformJaegerTracesForProduct(
  jaeger: JaegerTracesResponse
): ProductTrace[] {
  return jaeger.data
    .map(t => transformSingleJaegerTrace(t))
    .filter((t): t is ProductTrace => t !== null);
}