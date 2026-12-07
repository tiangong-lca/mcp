import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { glad_api_base_url, glad_api_key } from '../_shared/config.js';
import { createRequestSignal, readBoundedText } from '../_shared/remote_fetch.js';

const GLAD_RESPONSE_MAX_BYTES = 2 * 1024 * 1024;
const RESERVED_GLAD_EXTRA_FILTER = /^pagesize(?:\[\])?$/iu;

const sectorSchema = z.enum([
  'Agriculture',
  'Chemicals',
  'Construction',
  'Electronics',
  'Energy',
  'Food',
  'Metals',
  'Mining',
  'Textiles',
  'Transport',
  'Other',
]);

const formatSchema = z.enum(['ECOSPOLD1', 'ECOSPOLD2', 'ILCD', 'JSON-LD', 'OTHER', 'UNKNOWN']);
const processTypeSchema = z.enum([
  'UNIT',
  'PARTIALLY_AGGREGATED',
  'FULLY_AGGREGATED',
  'BRIDGE',
  'UNKNOWN',
]);
const modelingTypeSchema = z.enum(['ATTRIBUTIONAL', 'CONSEQUENTIAL', 'BEFORE_MODELING', 'UNKNOWN']);
const reviewTypeSchema = z.enum(['INTERNAL', 'EXTERNAL', 'PANEL', 'UNKNOWN', 'NONE']);
const reviewSystemSchema = z.enum([
  'ILCD',
  'PEF',
  'GHG',
  'LCA_UN',
  'OTHER',
  'UNKNOWN',
  'NOT_APPLICABLE',
]);

const extraFilterValueSchema = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.array(z.union([z.string(), z.number(), z.boolean()])),
]);

const gladSearchInputSchema = z.object({
  query: z
    .string()
    .min(1)
    .optional()
    .describe(
      'Full-text search query. GLAD searches name, description, category, and technology; multiple words are combined with AND.',
    ),
  page: z.number().int().min(0).default(0).describe('Zero-based GLAD result page. Default: 0.'),
  pageSize: z
    .number()
    .int()
    .min(1)
    .max(100)
    .default(10)
    .describe('Number of datasets to return. Capped at 100 to keep MCP responses usable.'),
  sortBy: z.string().min(1).optional().describe('Field name to sort by, for example name.'),
  sortOrder: z.enum(['ASC', 'DESC']).default('ASC').describe('Sort order used when sortBy is set.'),
  sectors: z.array(sectorSchema).optional().describe('Filter by one or more GLAD sectors.'),
  format: z.array(formatSchema).optional().describe('Filter by one or more dataset formats.'),
  location: z
    .array(z.string().min(1))
    .optional()
    .describe('Filter by one or more location codes, for example DE or ZA.'),
  dataprovider: z
    .array(z.string().min(1))
    .optional()
    .describe('Filter by one or more data provider names.'),
  supportedNomenclatures: z
    .array(z.string().min(1))
    .optional()
    .describe('Filter by supported nomenclature names, for example ecoinvent 3.5.'),
  lciaMethods: z.array(z.string().min(1)).optional().describe('Filter by LCIA method names.'),
  category: z
    .array(z.string().min(1))
    .optional()
    .describe('Filter by category name or ISIC4 category code.'),
  categoryPaths: z.array(z.string().min(1)).optional().describe('Filter by GLAD category paths.'),
  unspscPaths: z.array(z.string().min(1)).optional().describe('Filter by UNSPSC path values.'),
  co2pePaths: z.array(z.string().min(1)).optional().describe('Filter by CO2PE path values.'),
  processType: z.array(processTypeSchema).optional().describe('Filter by GLAD process type.'),
  modelingType: z.array(modelingTypeSchema).optional().describe('Filter by GLAD modeling type.'),
  reviewType: z.array(reviewTypeSchema).optional().describe('Filter by GLAD review type.'),
  reviewSystem: z.array(reviewSystemSchema).optional().describe('Filter by GLAD review system.'),
  copyrightHolder: z.array(z.string().min(1)).optional().describe('Filter by copyright holder.'),
  contact: z.string().min(1).optional().describe('Filter by contact value.'),
  validFromYear: z.number().int().optional().describe('Filter by validity start year.'),
  validUntilYear: z.number().int().optional().describe('Filter by validity end year.'),
  copyrightProtected: z.boolean().optional().describe('Filter by copyright-protected status.'),
  free: z.boolean().optional().describe('Filter by whether the dataset is available for free.'),
  publiclyAccessible: z
    .boolean()
    .optional()
    .describe('Filter by whether the dataset URL is publicly accessible without further login.'),
  extraFilters: z
    .record(z.string(), extraFilterValueSchema)
    .optional()
    .describe(
      'Advanced GLAD query parameters not modeled explicitly. Use official parameter names; arrays are sent as repeated query parameters.',
    ),
});

const gladGetDatasetInputSchema = z.object({
  refId: z.string().min(1).describe('GLAD dataset refId.'),
  dataProvider: z.string().min(1).describe('GLAD data provider name for the dataset.'),
});

const resultInfoSchema = z
  .object({
    currentPage: z.number().optional(),
    pageSize: z.number().optional(),
    pageCount: z.number().optional(),
    count: z.number().optional(),
    totalCount: z.number().optional(),
  })
  .passthrough();

const passthroughObjectSchema = z.object({}).passthrough();

const gladSearchOutputSchema = z
  .object({
    request: z
      .object({
        endpoint: z.string(),
        page: z.number(),
        pageSize: z.number(),
      })
      .passthrough(),
    resultInfo: resultInfoSchema.optional(),
    data: z.array(passthroughObjectSchema),
    aggregations: z.array(passthroughObjectSchema),
  })
  .passthrough();

const gladGetDatasetOutputSchema = z
  .object({
    request: z
      .object({
        endpoint: z.string(),
        refId: z.string(),
        dataProvider: z.string(),
      })
      .passthrough(),
    dataSet: passthroughObjectSchema,
  })
  .passthrough();

type GladSearchInput = z.infer<typeof gladSearchInputSchema>;
type GladGetDatasetInput = z.infer<typeof gladGetDatasetInputSchema>;
type GladSearchOutput = z.infer<typeof gladSearchOutputSchema>;
type GladGetDatasetOutput = z.infer<typeof gladGetDatasetOutputSchema>;
type GladSearchApiResult = {
  resultInfo?: GladSearchOutput['resultInfo'];
  data?: Record<string, unknown>[];
  aggregations?: Record<string, unknown>[];
};

const ARRAY_PARAM_MAP: Record<string, keyof GladSearchInput> = {
  'sectors[]': 'sectors',
  'format[]': 'format',
  'location[]': 'location',
  'dataprovider[]': 'dataprovider',
  'supportedNomenclatures[]': 'supportedNomenclatures',
  'lciaMethods[]': 'lciaMethods',
  'category[]': 'category',
  'categoryPaths[]': 'categoryPaths',
  'unspscPaths[]': 'unspscPaths',
  'co2pePaths[]': 'co2pePaths',
  'processType[]': 'processType',
  'modelingType[]': 'modelingType',
  'reviewType[]': 'reviewType',
  'reviewSystem[]': 'reviewSystem',
  'copyrightHolder[]': 'copyrightHolder',
};

const SCALAR_PARAM_NAMES: (keyof GladSearchInput)[] = [
  'query',
  'sortBy',
  'sortOrder',
  'page',
  'pageSize',
  'contact',
  'validFromYear',
  'validUntilYear',
  'copyrightProtected',
  'free',
  'publiclyAccessible',
];

function createGladUrl(pathname: string): URL {
  const baseUrl = glad_api_base_url.replace(/\/+$/, '');
  return new URL(`${baseUrl}${pathname}`);
}

function appendParam(params: URLSearchParams, key: string, value: unknown): void {
  if (value === undefined || value === null || value === '') {
    return;
  }

  if (Array.isArray(value)) {
    for (const item of value) {
      appendParam(params, key, item);
    }
    return;
  }

  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    params.append(key, String(value));
    return;
  }

  throw new TypeError(`Unsupported GLAD query parameter value for ${key}.`);
}

function appendSearchParams(url: URL, input: GladSearchInput): void {
  for (const key of SCALAR_PARAM_NAMES) {
    appendParam(url.searchParams, key, input[key]);
  }

  for (const [wireName, inputKey] of Object.entries(ARRAY_PARAM_MAP)) {
    appendParam(url.searchParams, wireName, input[inputKey]);
  }

  if (input.extraFilters) {
    for (const [key, value] of Object.entries(input.extraFilters)) {
      if (RESERVED_GLAD_EXTRA_FILTER.test(key.trim())) {
        throw new Error(
          'extraFilters cannot override pageSize; use the pageSize parameter (max 100).',
        );
      }
      appendParam(url.searchParams, key, value);
    }
  }
}

function assertGladApiKey(): string {
  if (!glad_api_key) {
    throw new Error(
      'Missing GLAD_API_KEY. Add it to the MCP server environment before using GLAD tools.',
    );
  }

  return glad_api_key;
}

function assertSafeGladPathSegment(value: string, fieldName: 'refId' | 'dataProvider'): string {
  const trimmed = value.trim();
  if (
    trimmed.length === 0 ||
    trimmed === '.' ||
    trimmed === '..' ||
    value.includes('..') ||
    value.includes('/') ||
    value.includes('\\') ||
    value.includes('\0')
  ) {
    throw new Error(
      `Invalid GLAD ${fieldName}: path traversal segments ("..", ".", "/", "\\") are not allowed.`,
    );
  }
  return value;
}

function redactGladSecrets(message: string): string {
  return glad_api_key ? message.replaceAll(glad_api_key, '[REDACTED]') : message;
}

function isHtmlResponse(response: Response, bodyPrefix: string): boolean {
  const contentType = response.headers.get('content-type')?.toLowerCase() ?? '';
  if (contentType.includes('text/html')) {
    return true;
  }
  return /^<(?:!doctype\s+html|html)\b/iu.test(bodyPrefix.trim());
}

async function readErrorPrefix(response: Response, signal: AbortSignal): Promise<string> {
  const body = response.body;
  if (!body) {
    return '';
  }
  const reader = body.getReader();
  const abort = () => void reader.cancel().catch(() => undefined);
  signal.addEventListener('abort', abort, { once: true });
  try {
    signal.throwIfAborted();
    const chunk = await reader.read();
    if (chunk.done || !chunk.value) {
      return '';
    }
    return Buffer.from(chunk.value.subarray(0, 256)).toString('utf8');
  } finally {
    signal.removeEventListener('abort', abort);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function buildGladErrorMessage(status: number, statusText: string, isHtml: boolean): string {
  const statusLabel = statusText ? `${status} ${statusText}` : String(status);
  if (isHtml) {
    return `GLAD API returned an HTML page instead of JSON (HTTP ${statusLabel}). This usually means Cloudflare or browser verification blocked this Node.js runtime before the GLAD API processed the api-key. Verify this runtime can reach GLAD directly, or point GLAD_API_BASE_URL at an accessible GLAD-compatible API endpoint.`;
  }

  return `GLAD API request failed (HTTP ${statusLabel}).`;
}

async function requestGladJson<T>(url: URL, signal?: AbortSignal): Promise<T> {
  const requestSignal = createRequestSignal(signal);
  const response = await fetch(url, {
    method: 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'TianGong-LCA-MCP/1.0',
      'api-key': assertGladApiKey(),
    },
    redirect: 'error',
    signal: requestSignal,
  });
  if (response.redirected || (response.status >= 300 && response.status < 400)) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`GLAD API redirect rejected (HTTP ${response.status}).`);
  }
  if (!response.ok) {
    const prefix = await readErrorPrefix(response, requestSignal);
    throw new Error(
      buildGladErrorMessage(response.status, response.statusText, isHtmlResponse(response, prefix)),
    );
  }

  const text = await readBoundedText(
    response,
    GLAD_RESPONSE_MAX_BYTES,
    requestSignal,
    'GLAD API response exceeded the byte limit.',
  );

  try {
    return JSON.parse(text) as T;
  } catch {
    throw new Error(`GLAD API returned a non-JSON success response from ${url.pathname}.`);
  }
}

async function searchGladDatasets(
  input: GladSearchInput,
  signal?: AbortSignal,
): Promise<GladSearchOutput> {
  const url = createGladUrl('/search');
  appendSearchParams(url, input);
  const result = await requestGladJson<GladSearchApiResult>(url, signal);

  return {
    request: {
      endpoint: `${url.origin}${url.pathname}`,
      page: input.page,
      pageSize: input.pageSize,
    },
    resultInfo: result.resultInfo,
    data: result.data ?? [],
    aggregations: result.aggregations ?? [],
  };
}

async function getGladDataset(
  input: GladGetDatasetInput,
  signal?: AbortSignal,
): Promise<GladGetDatasetOutput> {
  const refId = assertSafeGladPathSegment(input.refId, 'refId');
  const dataProvider = assertSafeGladPathSegment(input.dataProvider, 'dataProvider');
  const encodedRefId = encodeURIComponent(refId);
  const encodedDataProvider = encodeURIComponent(dataProvider);
  const baseUrl = new URL(glad_api_base_url.replace(/\/+$/u, ''));
  const expectedPath = `${baseUrl.pathname.replace(/\/+$/u, '')}/search/index/${encodedRefId}/${encodedDataProvider}`;
  const url = createGladUrl(`/search/index/${encodedRefId}/${encodedDataProvider}`);
  if (url.origin !== baseUrl.origin || url.pathname !== expectedPath) {
    throw new Error('Invalid GLAD dataset path.');
  }
  const dataSet = await requestGladJson<Record<string, unknown>>(url, signal);

  return {
    request: {
      endpoint: `${url.origin}${url.pathname}`,
      refId: input.refId,
      dataProvider: input.dataProvider,
    },
    dataSet,
  };
}

function toSuccessResult(output: GladSearchOutput | GladGetDatasetOutput) {
  return {
    content: [
      {
        type: 'text' as const,
        text: JSON.stringify(output, null, 2),
      },
    ],
    structuredContent: output,
  };
}

function toErrorResult(error: unknown) {
  const message = redactGladSecrets(error instanceof Error ? error.message : String(error));

  return {
    isError: true,
    content: [
      {
        type: 'text' as const,
        text: message,
      },
    ],
  };
}

export function regGladDatasetTools(server: McpServer): void {
  server.registerTool(
    'Search_GLAD_Datasets_Tool',
    {
      title: 'Search GLAD Datasets',
      description:
        'Search Global LCA Data Access (GLAD) dataset descriptors through the official GLAD /search API. Requires GLAD_API_KEY in the MCP server environment.',
      inputSchema: gladSearchInputSchema,
      outputSchema: gladSearchOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (rawInput, extra) => {
      try {
        const input = gladSearchInputSchema.parse(rawInput);
        const output = await searchGladDatasets(input, extra.signal);
        return toSuccessResult(output);
      } catch (error) {
        return toErrorResult(error);
      }
    },
  );

  server.registerTool(
    'Get_GLAD_Dataset_Tool',
    {
      title: 'Get GLAD Dataset',
      description:
        'Fetch one GLAD dataset descriptor by refId and dataProvider through the official GLAD /search/index/{refId}/{dataProvider} API. Requires GLAD_API_KEY in the MCP server environment.',
      inputSchema: gladGetDatasetInputSchema,
      outputSchema: gladGetDatasetOutputSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (rawInput, extra) => {
      try {
        const input = gladGetDatasetInputSchema.parse(rawInput);
        const output = await getGladDataset(input, extra.signal);
        return toSuccessResult(output);
      } catch (error) {
        return toErrorResult(error);
      }
    },
  );
}
