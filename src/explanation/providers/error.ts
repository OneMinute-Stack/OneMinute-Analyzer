export interface ProviderFailure {
  httpStatus: number | null;
  code: string | null;
  message: string;
  requestId: string | null;
}

/** Only this explicitly sanitized error may cross the executor's persistence boundary. */
export class SanitizedProviderError extends Error {
  constructor(readonly details: ProviderFailure) {
    super(details.message);
    this.name = 'SanitizedProviderError';
  }
}

export function sanitizeProviderFailure(status: number | null, body: unknown, requestId: string | null, key: string): ProviderFailure {
  const error = body && typeof body === 'object' ? (body as any).error : undefined;
  const raw = typeof error?.message === 'string' ? error.message : '';
  // Preserve only known diagnostic grammar, never arbitrary server-echoed request text.
  const parameter = '(?:[a-z_][a-z0-9_.]*)';
  const safeMessage = [
    new RegExp(`^Unsupported parameter: '${parameter}'\\.$`),
    new RegExp(`^Unknown parameter: '${parameter}'\\.$`),
    new RegExp(`^Missing required parameter: '${parameter}'\\.$`),
    /^Unsupported value: '[a-z_][a-z0-9_.]*' does not support '[a-z_][a-z0-9_.]*' with this model\.(?: Supported values are: '[a-z_][a-z0-9_.]*'(?:, '[a-z_][a-z0-9_.]*')*\.)?$/,
  ].some(pattern => pattern.test(raw));
  const cleanId = (value: unknown, pattern: RegExp) => typeof value === 'string' && value.length <= 128 && pattern.test(value) && !value.includes(key) && !/sk-|bearer/i.test(value) ? value : null;
  return {
    httpStatus: status,
    code: cleanId(error?.code, /^[a-z][a-z0-9_]*$/),
    message: safeMessage && !raw.includes(key) && !/sk-|bearer/i.test(raw)
      ? raw : 'Provider message withheld because it may contain sensitive request data.',
    requestId: cleanId(requestId, /^(?:req_[a-zA-Z0-9_-]+|[a-fA-F0-9-]{16,})$/),
  };
}
