// supabase/functions/ai-chat/index.ts
// Production NEXORA AI Chat Gateway
// Supports Groq (primary), NVIDIA Nemotron, and Google Gemini (explicit fallback).
// Runs securely inside Supabase Edge Runtime at zero personal cost.
// API keys are backend secrets only — never exposed to the frontend.

import { createClient } from "https://esm.sh/@supabase/supabase-js@2.48.1";

const NVIDIA_BASE_URL = "https://integrate.api.nvidia.com/v1";
const DEFAULT_NVIDIA_MODEL = "nvidia/nemotron-3.5-super-vl-120b-a12b";

const GROQ_BASE_URL = "https://api.groq.com/openai/v1";
const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";

// MCP tool-calling configuration (backend secret only — never exposed to frontend)
const MCP_SERVER_URL_ENV = "MCP_SERVER_URL";
const MAX_TOOL_ROUNDS = 5;

// Resource protection limits
const MAX_TOOL_ARG_SIZE = 4096;        // max bytes per tool arguments string
const MAX_TOOL_RESULT_SIZE = 8192;     // max bytes per tool result string
const MAX_TOOL_CALLS_PER_ROUND = 5;    // max tool calls per Groq round
const MAX_TOTAL_TOOL_CALLS = 15;       // max total tool calls across all rounds
const MCP_REQUEST_TIMEOUT_MS = 15000;  // timeout for individual MCP requests
const GROQ_TOTAL_DEADLINE_MS = 60000;  // overall deadline for Groq+MCP tool loop

// Trusted MCP server hostnames — JWTs are only forwarded to these hosts
function loadTrustedMcpHostnames(getEnv: (key: string) => string | undefined): string[] {
  const raw = getEnv("TRUSTED_MCP_HOSTNAMES");
  const hostnames: string[] = [];
  if (raw && raw.trim()) {
    hostnames.push(...raw.split(",").map((h) => h.trim()).filter(Boolean));
  }
  // Always allow localhost for local development
  if (!hostnames.includes("localhost")) hostnames.push("localhost");
  if (!hostnames.includes("127.0.0.1")) hostnames.push("127.0.0.1");
  return hostnames;
}

function validateMcpServerUrl(url: string | undefined, getEnv: (key: string) => string | undefined): { valid: boolean; cleanUrl?: string; error?: string } {
  if (!url || url.trim() === "") {
    return { valid: false, error: "MCP_SERVER_URL is not configured on the server." };
  }
  const trimmed = url.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { valid: false, error: "MCP_SERVER_URL is not a valid URL." };
  }

  // HTTPS only (localhost allowed for development)
  if (parsed.protocol !== "https:" && parsed.hostname !== "localhost" && parsed.hostname !== "127.0.0.1") {
    return { valid: false, error: "MCP_SERVER_URL must use HTTPS (localhost allowed for development)." };
  }

  // Hostname allowlist — prevents JWT exfiltration to untrusted hosts
  const trustedHostnames = loadTrustedMcpHostnames(getEnv);
  if (!trustedHostnames.includes(parsed.hostname)) {
    return { valid: false, error: `MCP_SERVER_URL hostname "${parsed.hostname}" is not in the trusted allowlist.` };
  }

  return { valid: true, cleanUrl: trimmed.replace(/\/$/, "") };
}

interface NVIDIAMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

// Groq-compatible message with optional tool-calling fields
interface GroqMessage extends NVIDIAMessage {
  tool_calls?: Array<{
    id: string;
    type: string;
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
}

interface NVIDIAChatRequest {
  model: string;
  messages: NVIDIAMessage[];
  temperature?: number;
  max_tokens?: number;
  top_p?: number;
  stream?: boolean;
}

interface NVIDIAChatChoice {
  index: number;
  message: NVIDIAMessage;
  finish_reason: string;
}

interface NVIDIAChatResponse {
  id: string;
  object: string;
  created: number;
  model: string;
  choices: NVIDIAChatChoice[];
  usage?: { prompt_tokens: number; completion_tokens: number; total_tokens: number };
}

interface AIProviderResult {
  success: boolean;
  text?: string;
  model?: string;
  error?: string;
}

// Groq call result that can include requested tool_calls
interface GroqCallResult extends AIProviderResult {
  toolCalls?: Array<{
    id: string;
    name: string;
    arguments: string;
  }>;
}

const corsHeaders: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

interface MessageContext {
  recentMessages?: Array<{ role: string; content: string }>;
  inferredContext?: string;
  language?: string;
  systemPrompt?: string;
}

interface ChatRequestBody {
  userId: string;
  conversationId: string;
  message: string;
  context?: MessageContext;
}

function jsonResponse(body: Record<string, unknown>, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json",
    },
  });
}

export interface AiChatDeps {
  getEnv: (key: string) => string | undefined;
  createSupabaseClient: (url: string, anonKey: string, authHeader: string) => {
    auth: {
      getUser: () => Promise<{ data: { user: { id: string } | null }; error: unknown }>;
    };
  };
  fetchFn: typeof fetch;
}

const defaultDeps: AiChatDeps = {
  getEnv: (key: string) => Deno.env.get(key),
  createSupabaseClient: (url: string, anonKey: string, authHeader: string) =>
    createClient(url, anonKey, {
      global: { headers: { Authorization: authHeader } },
    }),
  fetchFn: fetch,
};

// --------------------------------------------------------------------------
// NVIDIA Nemotron caller (OpenAI-compatible Chat Completions API)
// --------------------------------------------------------------------------
async function callNVIDIA(
  fetchFn: typeof fetch,
  apiKey: string,
  model: string,
  messages: NVIDIAMessage[],
  systemPrompt?: string
): Promise<AIProviderResult> {
  if (!apiKey || apiKey.trim().length === 0) {
    return { success: false, error: "NVIDIA_API_KEY is not configured on the server." };
  }

  const nvidiaMessages: NVIDIAMessage[] = [];

  if (systemPrompt && systemPrompt.trim()) {
    nvidiaMessages.push({ role: "system", content: systemPrompt.trim() });
  }

  for (const msg of messages) {
    let role: NVIDIAMessage["role"] = "user";
    if (msg.role === "assistant" || msg.role === "model") {
      role = "assistant";
    } else if (msg.role === "system") {
      role = "system";
    }
    nvidiaMessages.push({ role, content: msg.content.trim() });
  }

  const payload: NVIDIAChatRequest = {
    model,
    messages: nvidiaMessages,
    temperature: 0.7,
    max_tokens: 800,
    top_p: 0.95,
    stream: false,
  };

  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 15000);

    const response = await fetchFn(`${NVIDIA_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey.trim()}`,
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      console.warn(`[ai-chat] NVIDIA API error status ${response.status}:`, errorBody.slice(0, 200));
      return {
        success: false,
        error: `NVIDIA API error (${response.status}): ${errorBody.slice(0, 150)}`,
      };
    }

    const data: NVIDIAChatResponse = await response.json();
    const choice = data.choices?.[0];

    if (!choice?.message?.content) {
      return { success: false, error: "NVIDIA returned empty response." };
    }

    return {
      success: true,
      text: choice.message.content.trim(),
      model: data.model || model,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[ai-chat] Exception calling NVIDIA:", msg);
    return { success: false, error: msg };
  }
}

// --------------------------------------------------------------------------
// Groq caller (OpenAI-compatible Chat Completions API)
// Model: openai/gpt-oss-120b
// Endpoint: https://api.groq.com/openai/v1/chat/completions
// --------------------------------------------------------------------------
async function callGroq(
  fetchFn: typeof fetch,
  apiKey: string,
  model: string,
  messages: GroqMessage[],
  systemPrompt?: string,
  tools?: Array<{ type: string; function: { name: string; description: string; parameters: any } }>,
  abortSignal?: AbortSignal
): Promise<GroqCallResult> {
  if (!apiKey || apiKey.trim().length === 0) {
    return { success: false, error: "GROQ_API_KEY is not configured on the server." };
  }

  const groqMessages: GroqMessage[] = [];

  if (systemPrompt && systemPrompt.trim()) {
    groqMessages.push({ role: "system", content: systemPrompt.trim() });
  }

  for (const msg of messages) {
    let role: NVIDIAMessage["role"] = "user";
    if (msg.role === "assistant" || msg.role === "model") {
      role = "assistant";
    } else if (msg.role === "system") {
      role = "system";
    }
    const groqMsg: GroqMessage = { role, content: msg.content.trim() };
    if (msg.tool_calls) {
      groqMsg.tool_calls = msg.tool_calls;
    }
    if (msg.tool_call_id) {
      groqMsg.tool_call_id = msg.tool_call_id;
    }
    groqMessages.push(groqMsg);
  }

  const payload: any = {
    model,
    messages: groqMessages,
    temperature: 0.7,
    max_tokens: 800,
    top_p: 0.95,
    stream: false,
  };

  if (tools && tools.length > 0) {
    payload.tools = tools;
    payload.tool_choice = "auto";
  }

  try {
    // Use the provided abort signal or create a per-request one
    const localController = abortSignal ? null : new AbortController();
    const effectiveSignal = abortSignal ?? (localController?.signal as AbortSignal);
    const timeoutId = setTimeout(() => localController?.abort(), 15000);

    const response = await fetchFn(`${GROQ_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${apiKey.trim()}`,
      },
      body: JSON.stringify(payload),
      signal: effectiveSignal,
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      console.warn(`[ai-chat] Groq API error status ${response.status}:`, errorBody.slice(0, 200));
      return {
        success: false,
        error: `Groq API error (${response.status}): ${errorBody.slice(0, 150)}`,
      };
    }

    const data: NVIDIAChatResponse = await response.json();
    const choice = data.choices?.[0];

    if (!choice?.message) {
      return { success: false, error: "Groq returned empty response." };
    }

    // Extract tool calls if Groq requested them
    const toolCalls: Array<{ id: string; name: string; arguments: string }> = [];
    if (choice.message.tool_calls && Array.isArray(choice.message.tool_calls)) {
      for (const tc of choice.message.tool_calls) {
        if (tc.function && tc.function.name) {
          toolCalls.push({
            id: tc.id,
            name: tc.function.name,
            arguments: tc.function.arguments ?? "{}",
          });
        }
      }
    }

    // If no tool calls and no text content, the response is empty
    if (toolCalls.length === 0 && (!choice.message.content || choice.message.content.trim() === "")) {
      return { success: false, error: "Groq returned empty response." };
    }

    const text = choice.message.content ? choice.message.content.trim() : "";

    return {
      success: true,
      text,
      model: data.model || model,
      toolCalls: toolCalls.length > 0 ? toolCalls : undefined,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[ai-chat] Exception calling Groq:", msg);
    return { success: false, error: msg };
  }
}

// --------------------------------------------------------------------------
// MCP tool fetch and execution via the existing Express MCP server
// Reuses server/src/index.ts /api/mcp/tools and /api/mcp/execute endpoints.
// No tool implementations are duplicated here.
// Resource protection limits for the overall deadline
const SCHEMA_FETCH_TIMEOUT_MS = 10000;  // timeout for schema retrieval

// --------------------------------------------------------------------------
async function fetchMcpTools(
  fetchFn: typeof fetch,
  mcpServerUrl: string,
  getEnv: (key: string) => string | undefined,
  authHeader: string | null | undefined,
  abortSignal?: AbortSignal
): Promise<Array<{ type: string; function: { name: string; description: string; parameters: any } }>> {
  const validation = validateMcpServerUrl(mcpServerUrl, getEnv);
  if (!validation.valid) {
    console.warn(`[ai-chat] MCP_SERVER_URL invalid: ${validation.error}`);
    return [];
  }
  const cleanUrl = validation.cleanUrl!;

  try {
    // Use the provided abort signal or create a new one
    const controller = abortSignal ? new AbortController() : null;
    const effectiveSignal = abortSignal ?? (controller?.signal as AbortSignal);
    const timeoutId = setTimeout(() => controller?.abort(), SCHEMA_FETCH_TIMEOUT_MS);

    // Forward Authorization to the authenticated internal schema endpoint
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (authHeader) {
      headers["Authorization"] = authHeader;
    }

    const response = await fetchFn(`${cleanUrl}/api/mcp/schemas/internal`, {
      method: "GET",
      headers,
      signal: effectiveSignal,
      redirect: "manual",
    });

    clearTimeout(timeoutId);

    if (!response.ok) {
      // Reject all 3xx redirect responses — never follow redirects with JWT
      if (response.status >= 300 && response.status < 400) {
        console.warn(`[ai-chat] MCP schema discovery redirect (${response.status}) blocked`);
        return [];
      }
      console.warn(`[ai-chat] MCP schema fetch failed with status ${response.status}`);
      return [];
    }
    const data = await response.json();
    const schemas = Array.isArray(data?.schemas) ? data.schemas : [];
    return schemas.map((t: any) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description ?? "",
        parameters: t.inputSchema ?? { type: "object", properties: {} },
      },
    }));
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[ai-chat] Exception fetching MCP schemas:", msg);
    return [];
  }
}

async function executeMcpTool(
  fetchFn: typeof fetch,
  mcpServerUrl: string,
  toolName: string,
  params: any,
  getEnv: (key: string) => string | undefined,
  authHeader: string | null | undefined,
  abortSignal?: AbortSignal
): Promise<{ success: boolean; result?: any; error?: string }> {
  const validation = validateMcpServerUrl(mcpServerUrl, getEnv);
  if (!validation.valid) {
    return { success: false, error: "MCP server is not configured." };
  }
  const cleanUrl = validation.cleanUrl!;

  try {
    // Use the provided abort signal or create a per-request one
    const localController = abortSignal ? null : new AbortController();
    const effectiveSignal = abortSignal ?? (localController?.signal as AbortSignal);
    const timeoutId = setTimeout(() => localController?.abort(), MCP_REQUEST_TIMEOUT_MS);

    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (authHeader) {
      headers["Authorization"] = authHeader;
    }

    const response = await fetchFn(`${cleanUrl}/api/mcp/execute`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolName, params }),
      signal: effectiveSignal,
      redirect: "manual",
    });

    clearTimeout(timeoutId);

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      // Reject all 3xx redirect responses — never follow redirects with JWT
      if (response.status >= 300 && response.status < 400) {
        console.warn(`[ai-chat] MCP execution redirect (${response.status}) blocked`);
        return { success: false, error: "MCP server redirect blocked" };
      }
      return { success: false, error: data?.error || `MCP server error (${response.status})` };
    }
    if (data.success === false) {
      return { success: false, error: data?.error || "MCP tool execution failed" };
    }
    return { success: true, result: data.result };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    return { success: false, error: msg };
  }
}

// --------------------------------------------------------------------------
// JSON Schema validation for MCP tool arguments
// Validates Groq-provided tool arguments against the registered inputSchema.
// Rejects invalid JSON, missing required fields, unexpected fields,
// wrong types, invalid enums, and oversized arguments. Never silently
// converts malformed arguments to {}.
// Unsupported security-relevant schema constraints are rejected, not silently
// skipped. Missing `type` is inferred from presence of `properties`/`required`.
// --------------------------------------------------------------------------
function validateJsonType(value: any, schemaType: string): boolean {
  switch (schemaType) {
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && !isNaN(value);
    case "integer": return Number.isInteger(value);
    case "boolean": return typeof value === "boolean";
    case "array": return Array.isArray(value);
    case "object": return typeof value === "object" && value !== null && !Array.isArray(value);
    case "null": return value === null;
    default: return true;
  }
}

// Schema keywords that are security-relevant but NOT supported by this validator.
// If any registered tool schema uses these, validation fails closed.
const UNSUPPORTED_SCHEMA_KEYWORDS = [
  'oneOf', 'anyOf', 'allOf', 'not',
  'pattern', 'format',
  'minItems', 'minProperties', 'maxProperties',
  'propertyNames', 'contains',
];

function inferSchemaType(schema: any): string | undefined {
  if (schema.type) return schema.type;
  // Infer object type from presence of properties or required
  if (schema.properties || schema.required) return "object";
  if (schema.items) return "array";
  if (schema.enum) return undefined; // enum alone doesn't imply a type
  return undefined;
}

function validateAgainstSchema(
  params: any,
  schema: any,
  path: string = "",
  errors: string[] = []
): string[] {
  if (!schema || typeof schema !== "object") return errors;

  // Reject unsupported security-relevant schema keywords — fail closed
  for (const kw of UNSUPPORTED_SCHEMA_KEYWORDS) {
    if (kw in schema) {
      errors.push(`${path || "root"}: unsupported schema constraint "${kw}"`);
    }
  }

  // additionalProperties as an object schema is unsupported; boolean false is handled below
  if (schema.additionalProperties !== undefined && typeof schema.additionalProperties === "object") {
    errors.push(`${path || "root"}: additionalProperties as object schema is unsupported`);
  }

  const schemaType = inferSchemaType(schema);
  if (schemaType && !validateJsonType(params, schemaType)) {
    errors.push(`${path || "root"}: expected type ${schemaType}, got ${typeof params}`);
    return errors;
  }

  // Enum validation (type-agnostic)
  if (schema.enum && Array.isArray(schema.enum) && !schema.enum.includes(params)) {
    errors.push(`${path || "root"}: value "${params}" not in enum ${JSON.stringify(schema.enum)}`);
  }

  // String constraints
  if (schemaType === "string" && typeof params === "string") {
    if (schema.minLength !== undefined && params.length < schema.minLength) {
      errors.push(`${path || "root"}: string too short (min ${schema.minLength})`);
    }
    if (schema.maxLength !== undefined && params.length > schema.maxLength) {
      errors.push(`${path || "root"}: string too long (max ${schema.maxLength})`);
    }
  }

  // Number constraints
  if ((schemaType === "number" || schemaType === "integer") && typeof params === "number") {
    if (schema.minimum !== undefined && params < schema.minimum) {
      errors.push(`${path || "root"}: value below minimum ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && params > schema.maximum) {
      errors.push(`${path || "root"}: value above maximum ${schema.maximum}`);
    }
  }

  // Object validation — runs whenever inferred/declared type is object
  if (schemaType === "object" && typeof params === "object" && params !== null && !Array.isArray(params)) {
    const properties = schema.properties || {};
    const required = schema.required || [];

    // Required fields
    for (const req of required) {
      if (!(req in params)) {
        errors.push(`${path || "root"}: missing required field "${req}"`);
      }
    }

    // No unexpected fields when additionalProperties is explicitly false
    if (schema.additionalProperties === false) {
      for (const key of Object.keys(params)) {
        if (!(key in properties)) {
          errors.push(`${path || "root"}: unexpected field "${key}"`);
        }
      }
    }

    // Validate each known property recursively
    for (const [key, propSchema] of Object.entries(properties)) {
      if (key in params) {
        validateAgainstSchema(params[key], propSchema, `${path || "root"}.${key}`, errors);
      }
    }
  }

  // Array validation
  if (schemaType === "array" && Array.isArray(params)) {
    const itemSchema = schema.items;
    if (itemSchema) {
      for (let i = 0; i < params.length; i++) {
        validateAgainstSchema(params[i], itemSchema, `${path || "root"}[${i}]`, errors);
      }
    }
    if (schema.maxItems !== undefined && params.length > schema.maxItems) {
      errors.push(`${path || "root"}: too many items (max ${schema.maxItems})`);
    }
  }

  return errors;
}

function validateToolArguments(
  toolName: string,
  rawArguments: string,
  toolSchema: { name: string; parameters: any } | undefined
): { valid: boolean; params: any; error?: string } {
  // Must be valid JSON
  let parsed: any;
  try {
    parsed = JSON.parse(rawArguments);
  } catch {
    return { valid: false, params: {}, error: `Tool "${toolName}": invalid JSON arguments` };
  }

  // Must be an object
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { valid: false, params: {}, error: `Tool "${toolName}": arguments must be a JSON object` };
  }

  // Argument size bound
  const argSize = new TextEncoder().encode(rawArguments).length;
  if (argSize > MAX_TOOL_ARG_SIZE) {
    return { valid: false, params: {}, error: `Tool "${toolName}": arguments exceed ${MAX_TOOL_ARG_SIZE} bytes` };
  }

  // Schema validation (if we have the schema)
  if (toolSchema && toolSchema.parameters) {
    const errors: string[] = [];
    validateAgainstSchema(parsed, toolSchema.parameters, "", errors);
    if (errors.length > 0) {
      return { valid: false, params: {}, error: `Tool "${toolName}": ${errors.join("; ")}` };
    }
  }

  return { valid: true, params: parsed };
}

function boundToolResult(result: any): string {
  const serialized = JSON.stringify(result ?? {});
  const size = new TextEncoder().encode(serialized).length;
  if (size > MAX_TOOL_RESULT_SIZE) {
    // Truncate rather than leak oversized results
    return JSON.stringify({ truncated: true, reason: `result exceeds ${MAX_TOOL_RESULT_SIZE} bytes` });
  }
  return serialized;
}

// --------------------------------------------------------------------------
// Groq multi-round MCP tool-calling loop
// Sends MCP tool definitions to Groq, validates and executes requested tools
// via the MCP server, returns results to Groq, repeats up to MAX_TOOL_ROUNDS.
// Enforces a hard overall deadline via AbortController — all in-flight
// Groq and MCP requests are cancelled when the deadline expires.
// --------------------------------------------------------------------------
async function runGroqWithTools(
  fetchFn: typeof fetch,
  apiKey: string,
  model: string,
  messages: GroqMessage[],
  systemPrompt?: string,
  mcpServerUrl: string = "",
  getEnv: (key: string) => string | undefined,
  authHeader: string | null | undefined = null
): Promise<AIProviderResult> {
  // Overall execution deadline — hard cap on total Groq+MCP tool-calling time
  const deadlineController = new AbortController();
  const deadlineTimeoutId = setTimeout(() => deadlineController.abort(), GROQ_TOTAL_DEADLINE_MS);
  const deadlineSignal = deadlineController.signal;

  try {
    // Fetch MCP tool definitions from the existing MCP server
    // If MCP_SERVER_URL is explicitly set but invalid, fail fast (misconfiguration).
    // If not set, proceed in text-only mode.
    const mcpUrlValidation = validateMcpServerUrl(mcpServerUrl, getEnv);
    if (mcpServerUrl && mcpServerUrl.trim() !== "" && !mcpUrlValidation.valid) {
      return {
        success: false,
        error: mcpUrlValidation.error ?? "MCP server configuration is invalid.",
      };
    }
    const mcpTools = await fetchMcpTools(fetchFn, mcpServerUrl, getEnv, authHeader, deadlineSignal);

    // Build a name -> schema lookup for validation
    const toolSchemaMap = new Map<string, { name: string; parameters: any }>();
    for (const t of mcpTools) {
      toolSchemaMap.set(t.function.name, {
        name: t.function.name,
        parameters: t.function.parameters,
      });
    }

    let currentMessages: GroqMessage[] = [...messages];
    let rounds = 0;
    let totalToolCalls = 0;

    while (rounds < MAX_TOOL_ROUNDS) {
      // Stop starting new rounds when the deadline expires
      if (deadlineSignal.aborted) {
        return {
          success: true,
          text: "",
          model,
          error: `Overall tool-calling deadline (${GROQ_TOTAL_DEADLINE_MS}ms) reached before completing round ${rounds + 1}.`,
        };
      }
      rounds++;

      const result = await callGroq(
        fetchFn,
        apiKey,
        model,
        currentMessages,
        systemPrompt,
        mcpTools.length > 0 ? mcpTools : undefined,
        deadlineSignal
      );

      if (!result.success) {
        // Distinguish timeout errors from provider errors
        if (deadlineSignal.aborted) {
          return {
            success: true,
            text: "",
            model,
            error: `Overall tool-calling deadline (${GROQ_TOTAL_DEADLINE_MS}ms) reached during Groq call.`,
          };
        }
        return { success: false, error: result.error ?? "Groq generation failed." };
      }

      // No tool calls — return the final text response
      if (!result.toolCalls || result.toolCalls.length === 0) {
        return {
          success: true,
          text: result.text ?? "",
          model: result.model ?? model,
        };
      }

      // Bound tool calls per round
      const callsThisRound = result.toolCalls.slice(0, MAX_TOOL_CALLS_PER_ROUND);
      if (result.toolCalls.length > MAX_TOOL_CALLS_PER_ROUND) {
        console.warn(`[ai-chat] Truncated ${result.toolCalls.length} tool calls to ${MAX_TOOL_CALLS_PER_ROUND} per round`);
      }

      // Execute each requested tool via the MCP server
      const toolResults: GroqMessage[] = [];
      for (const tc of callsThisRound) {
        // Stop starting new tool calls when the deadline expires
        if (deadlineSignal.aborted) {
          return {
            success: true,
            text: "",
            model,
            error: `Overall tool-calling deadline (${GROQ_TOTAL_DEADLINE_MS}ms) reached before executing tool "${tc.name}".`,
          };
        }

        // Total tool call bound
        totalToolCalls++;
        if (totalToolCalls > MAX_TOTAL_TOOL_CALLS) {
          return {
            success: true,
            text: "",
            model,
            error: `Maximum total tool calls (${MAX_TOTAL_TOOL_CALLS}) reached.`,
          };
        }

        // Validate tool name against allowlist
        const toolSchema = toolSchemaMap.get(tc.name);
        if (!toolSchema) {
          return {
            success: false,
            error: `Tool "${tc.name}" is not registered or not authorized.`,
          };
        }

        // Validate tool arguments against schema — never silently convert to {}
        const argValidation = validateToolArguments(tc.name, tc.arguments, toolSchema);
        if (!argValidation.valid) {
          return {
            success: false,
            error: argValidation.error,
          };
        }

        const execResult = await executeMcpTool(
          fetchFn,
          mcpServerUrl,
          tc.name,
          argValidation.params,
          getEnv,
          authHeader,
          deadlineSignal
        );

        if (!execResult.success) {
          if (deadlineSignal.aborted) {
            return {
              success: true,
              text: "",
              model,
              error: `Overall tool-calling deadline (${GROQ_TOTAL_DEADLINE_MS}ms) reached during tool execution.`,
            };
          }
          return {
            success: false,
            error: execResult.error ?? "MCP tool execution failed",
          };
        }

        toolResults.push({
          role: "tool",
          content: boundToolResult(execResult.result),
          tool_call_id: tc.id,
        });
      }

      // Append the assistant's tool-call request and all tool results to history
      const assistantToolCallMsg: GroqMessage = {
        role: "assistant",
        content: result.text ?? "",
        tool_calls: callsThisRound.map((tc) => ({
          id: tc.id,
          type: "function",
          function: { name: tc.name, arguments: tc.arguments },
        })),
      };
      currentMessages.push(assistantToolCallMsg);
      currentMessages.push(...toolResults);
    }

    // Max rounds reached — return best-effort text from last call
    return {
      success: true,
      text: "",
      model,
      error: `Maximum tool-calling rounds (${MAX_TOOL_ROUNDS}) reached without a final response.`,
    };
  } finally {
    // Always clean up the deadline timer
    clearTimeout(deadlineTimeoutId);
  }
}

export async function handleAiChatRequest(
  req: Request,
  deps: AiChatDeps = defaultDeps
): Promise<Response> {
  // Handle CORS preflight
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return jsonResponse(
      { success: false, error: "Method not allowed. Use POST." },
      405
    );
  }

  // --------------------------------------------------------------------------
  // Strict Server-Side Authentication Validation (Fail-Closed)
  // --------------------------------------------------------------------------
  const authHeader = req.headers.get("Authorization");
  if (!authHeader || !authHeader.startsWith("Bearer ") || authHeader.slice(7).trim() === "") {
    return jsonResponse(
      { success: false, error: "Unauthorized: Missing or invalid Authorization header." },
      401
    );
  }

  const supabaseUrl = deps.getEnv("SUPABASE_URL");
  const supabaseAnonKey = deps.getEnv("SUPABASE_ANON_KEY");

  if (!supabaseUrl || !supabaseAnonKey) {
    console.error("[ai-chat] Missing SUPABASE_URL or SUPABASE_ANON_KEY in environment.");
    return jsonResponse(
      { success: false, error: "Authentication service is not configured on the server." },
      500
    );
  }

  let authenticatedUserId: string;
  try {
    const supabase = deps.createSupabaseClient(supabaseUrl, supabaseAnonKey, authHeader);
    const { data: userData, error: authError } = await supabase.auth.getUser();

    if (authError || !userData?.user?.id) {
      return jsonResponse(
        { success: false, error: "Invalid or expired Supabase authentication session." },
        401
      );
    }

    authenticatedUserId = userData.user.id;
  } catch (_authErr) {
    console.error("[ai-chat] Authentication verification failed with exception.");
    return jsonResponse(
      { success: false, error: "Authentication verification failed." },
      500
    );
  }

  // --------------------------------------------------------------------------
  // AI Provider Selection (explicit — never silently switches)
  // --------------------------------------------------------------------------
  const aiProvider = (deps.getEnv("AI_PROVIDER") || "nvidia").toLowerCase();

  if (aiProvider !== "nvidia" && aiProvider !== "gemini" && aiProvider !== "groq") {
    console.error(`[ai-chat] Invalid AI_PROVIDER "${aiProvider}". Use "nvidia", "gemini", or "groq".`);
    return jsonResponse(
      {
        success: false,
        error: "AI backend configuration error: invalid AI provider.",
      },
      500
    );
  }

  let geminiApiKey: string | undefined;
  let nvidiaApiKey: string | undefined;
  let groqApiKey: string | undefined;
  let nvidiaModel: string;
  let groqModel: string;

  if (aiProvider === "nvidia") {
    nvidiaApiKey =
      deps.getEnv("NVIDIA_API_KEY") ||
      deps.getEnv("NVIDIA_KEY");

    if (!nvidiaApiKey || nvidiaApiKey.trim() === "") {
      console.error("[ai-chat] Missing NVIDIA_API_KEY secret in Supabase environment.");
      return jsonResponse(
        {
          success: false,
          error: "AI backend configuration error: NVIDIA_API_KEY secret is not set.",
        },
        500
      );
    }

    nvidiaModel = deps.getEnv("NVIDIA_MODEL") || DEFAULT_NVIDIA_MODEL;
  } else if (aiProvider === "groq") {
    // Groq — explicit primary provider
    groqApiKey = deps.getEnv("GROQ_API_KEY");

    if (!groqApiKey || groqApiKey.trim() === "") {
      console.error("[ai-chat] Missing GROQ_API_KEY secret in Supabase environment.");
      return jsonResponse(
        {
          success: false,
          error: "AI backend configuration error: GROQ_API_KEY secret is not set.",
        },
        500
      );
    }

    groqModel = deps.getEnv("GROQ_MODEL") || DEFAULT_GROQ_MODEL;
  } else {
    // aiProvider === "gemini" — explicit Gemini fallback
    geminiApiKey =
      deps.getEnv("GEMINI_API_KEY") ||
      deps.getEnv("GEMINI_KEY") ||
      deps.getEnv("GOOGLE_API_KEY") ||
      deps.getEnv("GOOGLE_GEMINI_API_KEY") ||
      deps.getEnv("GEMINI_APIKEY");

    if (!geminiApiKey || geminiApiKey.trim() === "") {
      console.error("[ai-chat] Missing GEMINI_API_KEY secret in Supabase environment.");
      return jsonResponse(
        {
          success: false,
          error: "AI backend configuration error: GEMINI_API_KEY secret is not set.",
        },
        500
      );
    }
  }

  let body: ChatRequestBody;
  try {
    body = await req.json();
  } catch (_e) {
    return jsonResponse(
      { success: false, error: "Invalid JSON request body." },
      400
    );
  }

  const { userId, message, context } = body;

  // Reject if client supplies a userId that does not match the verified session
  if (userId !== undefined && userId !== null && userId !== authenticatedUserId) {
    return jsonResponse(
      { success: false, error: "Forbidden: user ID does not match authenticated session." },
      403
    );
  }

  if (!message || typeof message !== "string" || message.trim() === "") {
    return jsonResponse(
      { success: false, error: "Missing required field: message." },
      400
    );
  }

  // --------------------------------------------------------------------------
  // Prompt Construction for Gemini API
  // --------------------------------------------------------------------------
  const systemInstructionText =
    context?.systemPrompt ??
    `You are NEXORA, an intelligent, sovereign personal AI companion.
You respond concisely, accurately, and naturally.
Tone: Warm, highly capable, focused, direct.
Language: Adapt naturally to the user's language (${context?.language || "English"}), including Tanglish, Tamil, or Hindi if addressed in them.
Length: Keep chat responses clear and conversational, optimized for both screen reading and native mobile speech synthesis (TTS). Do not use excessive asterisks or markdown formatting that sounds awkward when read aloud.`;

  // Build Gemini contents array
  const contents: Array<{ role: "user" | "model"; parts: Array<{ text: string }> }> = [];

  // Recent history turns (up to 6 previous messages)
  if (Array.isArray(context?.recentMessages)) {
    for (const msg of context.recentMessages.slice(-6)) {
      if (!msg.content || typeof msg.content !== "string") continue;
      const role = msg.role === "assistant" || msg.role === "model" ? "model" : "user";
      contents.push({
        role,
        parts: [{ text: msg.content.trim() }],
      });
    }
  }

  // Current user turn
  contents.push({
    role: "user",
    parts: [{ text: message.trim() }],
  });

  const geminiPayload = {
    systemInstruction: {
      parts: [{ text: systemInstructionText }],
    },
    contents,
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: 800,
      topP: 0.95,
    },
  };

  // --------------------------------------------------------------------------
  // AI Generation — provider selected explicitly via AI_PROVIDER env var
  // Never silently switches between NVIDIA and Gemini.
  // --------------------------------------------------------------------------
  if (aiProvider === "nvidia") {
    // Convert Gemini-style contents to OpenAI-compatible NVIDIA messages
    const nvidiaMessages: NVIDIAMessage[] = [];

    // Recent history turns (up to 6 previous messages)
    if (Array.isArray(context?.recentMessages)) {
      for (const msg of context.recentMessages.slice(-6)) {
        if (!msg.content || typeof msg.content !== "string") continue;
        let role: NVIDIAMessage["role"] = "user";
        if (msg.role === "assistant" || msg.role === "model") {
          role = "assistant";
        }
        nvidiaMessages.push({ role, content: msg.content.trim() });
      }
    }

    // Current user turn
    nvidiaMessages.push({ role: "user", content: message.trim() });

    const result = await callNVIDIA(
      deps.fetchFn,
      nvidiaApiKey!,
      nvidiaModel,
      nvidiaMessages,
      systemInstructionText
    );

    if (!result.success) {
      return jsonResponse(
        {
          success: false,
          error: result.error ?? "NVIDIA generation failed.",
        },
        502
      );
    }

    return jsonResponse({
      success: true,
      text: result.text!,
      model: result.model ?? nvidiaModel,
    });
  }

  if (aiProvider === "groq") {
    // Read MCP server URL from backend secret (never exposed to frontend)
    const mcpServerUrl = deps.getEnv(MCP_SERVER_URL_ENV);

    // Build Groq-compatible messages from conversation history
    const groqMessages: GroqMessage[] = [];

    // Recent history turns (up to 6 previous messages)
    if (Array.isArray(context?.recentMessages)) {
      for (const msg of context.recentMessages.slice(-6)) {
        if (!msg.content || typeof msg.content !== "string") continue;
        let role: NVIDIAMessage["role"] = "user";
        if (msg.role === "assistant" || msg.role === "model") {
          role = "assistant";
        }
        groqMessages.push({ role, content: msg.content.trim() });
      }
    }

    // Current user turn
    groqMessages.push({ role: "user", content: message.trim() });

    // Run Groq with MCP tool-calling loop (multi-round, up to MAX_TOOL_ROUNDS)
    // The Authorization header is forwarded to the MCP server for private tool access
    const result = await runGroqWithTools(
      deps.fetchFn,
      groqApiKey!,
      groqModel,
      groqMessages,
      systemInstructionText,
      mcpServerUrl,
      deps.getEnv,
      authHeader
    );

    if (!result.success) {
      return jsonResponse(
        {
          success: false,
          error: result.error ?? "Groq generation failed.",
        },
        502
      );
    }

    return jsonResponse({
      success: true,
      text: result.text!,
      model: result.model ?? groqModel,
    });
  }

  // --------------------------------------------------------------------------
  // Model Discovery and Generation (Gemini — explicit fallback provider)
  // Uses verified high-speed models in Google AI Studio free tier:
  // Primary: gemini-3.5-flash-lite
  // Fallback: gemini-3.1-flash-lite (strictly on 429 quota exhaustion or transient 503/504)
  // --------------------------------------------------------------------------
  const modelsToTry = [
    "gemini-3.5-flash-lite",
    "gemini-3.1-flash-lite",
  ];

  const attemptedErrors: string[] = [];

  for (let i = 0; i < modelsToTry.length; i++) {
    const model = modelsToTry[i];
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${geminiApiKey}`;

      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 10000);

      const response = await deps.fetchFn(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(geminiPayload),
        signal: controller.signal,
      });

      clearTimeout(timeoutId);

      if (!response.ok) {
        const errorBody = await response.text();
        console.warn(`[ai-chat] Gemini API error (${model}) status ${response.status}:`, errorBody);

        attemptedErrors.push(`${model} (${response.status}): ${errorBody.slice(0, 100)}`);
        
        // Only retry on quota/rate-limit (429) or transient errors (503, 504)
        const isRetryable = response.status === 429 || response.status === 503 || response.status === 504;
        if (!isRetryable) {
          // Do not retry 400, 401, 403
          break;
        }
        continue;
      }

      const data = await response.json();
      const candidate = data?.candidates?.[0];

      if (!candidate?.content?.parts?.length) {
        attemptedErrors.push(`${model}: empty candidate parts`);
        continue;
      }

      const replyText = candidate.content.parts
        .map((p: { text?: string }) => p.text ?? "")
        .join("")
        .trim();

      if (!replyText) {
        attemptedErrors.push(`${model}: empty text generated`);
        continue;
      }

      // Return exactly the schema expected by the mobile client:
      // { success: true, text: "...", model: "..." }
      return jsonResponse({
        success: true,
        text: replyText,
        model,
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      attemptedErrors.push(`${model}: ${msg}`);
      console.warn(`[ai-chat] Exception calling (${model}):`, msg);
    }
  }

  // If all models failed with 429 (quota exhausted on all tiers), return 429
  const allRateLimited = attemptedErrors.length > 0 && attemptedErrors.every(e => e.includes("(429)"));
  if (allRateLimited) {
    return jsonResponse(
      {
        success: false,
        error: "Gemini free-tier rate limit reached. Please wait a few moments and try again.",
      },
      429
    );
  }

  return jsonResponse(
    {
      success: false,
      error: `AI generation failed across attempted models: ${attemptedErrors.slice(0, 3).join("; ")}`,
    },
    502
  );
}

if (typeof Deno !== "undefined" && typeof Deno.serve === "function") {
  Deno.serve((req: Request) => handleAiChatRequest(req));
}
