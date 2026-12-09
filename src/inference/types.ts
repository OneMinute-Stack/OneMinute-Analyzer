export interface InferenceMessage {
  role: "system" | "user" | "assistant";
  content: string;
}
export interface InferenceControl {
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface StructuredRequest extends InferenceControl {
  /** Optional stricter per-request limits; never enlarge provider limits. */
  maxInputTokens?: number;
  maxOutputTokens?: number;
  model: string;
  messages: InferenceMessage[];
  /** JSON Schema draft-07. External $refs and asynchronous validators are rejected. */
  schema: Record<string, unknown>;
}
export interface LocalModel {
  name: string;
  digest: string;
  size: number;
}
export interface StructuredResult<T = unknown> {
  model: string;
  data: T;
  usage: { inputTokens?: number; outputTokens?: number };
}
export interface LocalInferenceProvider {
  /** Providers implementing this method must also enforce StructuredRequest limits. */
  getModelLimits?(
    model: string,
    control?: InferenceControl,
  ): Promise<{
    contextTokens: number;
    inputOverheadTokens: number;
    maxOutputTokens: number;
  }>;
  listModels(control?: InferenceControl): Promise<LocalModel[]>;
  generate<T = unknown>(
    request: StructuredRequest,
  ): Promise<StructuredResult<T>>;
}
export type InferenceErrorCode =
  | "INVALID_CONFIG"
  | "INVALID_REQUEST"
  | "INVALID_SCHEMA"
  | "CONTEXT_LIMIT"
  | "UNAVAILABLE"
  | "CLOUD_NOT_DISABLED"
  | "REMOTE_MODEL"
  | "MODEL_NOT_FOUND"
  | "UNSUPPORTED_MODEL"
  | "CANCELLED"
  | "TIMEOUT"
  | "REDIRECT_BLOCKED"
  | "RESPONSE_LIMIT"
  | "INVALID_RESPONSE"
  | "INVALID_OUTPUT"
  | "OUTPUT_LIMIT"
  | "INFERENCE_FAILED";
export class InferenceError extends Error {
  constructor(
    public readonly code: InferenceErrorCode,
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "InferenceError";
  }
}
