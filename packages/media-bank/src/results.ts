/** Result objects for public media-bank APIs. Callers must not receive throws on bad input. */

export type MediaErrorCode =
  | 'invalid_input'
  | 'invalid_id'
  | 'invalid_filename'
  | 'path_traversal'
  | 'invalid_metadata'
  | 'oversized_metadata'
  | 'unsupported_format'
  | 'invalid_resolution'
  | 'invalid_fps'
  | 'invalid_data'
  | 'oversized_payload'
  | 'unknown_id'
  | 'unknown_partition'
  | 'invalid_partition'
  | 'digest_mismatch'
  | 'missing_bytes'
  | 'policy_reject'
  | 'sample_rate_mismatch'
  | 'internal';

export type MediaError = {
  code: MediaErrorCode;
  message: string;
};

export type MediaOk<T> = {
  ok: true;
  status: 'ok';
  value: T;
};

export type MediaReject = {
  ok: false;
  status: 'reject';
  error: MediaError;
};

export type MediaFailClosed = {
  ok: false;
  status: 'fail_closed';
  error: MediaError;
};

export type MediaResult<T> = MediaOk<T> | MediaReject | MediaFailClosed;

export function ok<T>(value: T): MediaOk<T> {
  return { ok: true, status: 'ok', value };
}

export function reject(code: MediaErrorCode, message: string): MediaReject {
  return { ok: false, status: 'reject', error: { code, message } };
}

export function failClosed(code: MediaErrorCode, message: string): MediaFailClosed {
  return { ok: false, status: 'fail_closed', error: { code, message } };
}

export function isOk<T>(result: MediaResult<T>): result is MediaOk<T> {
  return result.ok === true && result.status === 'ok';
}

/** Catch unexpected exceptions and convert them to a fail-closed result. */
export function guard<T>(fn: () => MediaResult<T>): MediaResult<T> {
  try {
    return fn();
  } catch (err) {
    const message = err instanceof Error ? err.message : 'unexpected error';
    return failClosed('internal', message);
  }
}
